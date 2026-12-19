import { errors, type JSONWebKeySet, type JWTPayload, type JWTVerifyOptions, UnsecuredJWT } from 'jose';

import { verifyMlDsa } from '@ci/domains/identikey/crypto/mlDsa';

/**
 * Verifying a Portal token signed with ML-DSA-65 (RFC 9964), the post-quantum signature Portal adds
 * beside Ed25519 (Companion Hub's docs/adr/004-post-quantum-login-tokens.md).
 *
 * ═══ WHY NOT jose's OWN VERIFY ═══
 *
 * jose 6 verifies ML-DSA through WebCrypto, which Node has only from 24.7. The API image runs Node 26,
 * but `.nvmrc`, CI and `make dev` run Node 22, where jose fails with "Unrecognized algorithm name". So
 * a token would verify in production and not in development or in the tests. The signature is checked
 * with `@noble/post-quantum` instead, as identikey's `mlDsa.ts` does for the same reason: it behaves
 * the same on every Node.
 *
 * jose still does the rest. Its remote key set fetches and caches the JWKS, with the same timeout and
 * cooldown as the Ed25519 path, and `UnsecuredJWT.decode` runs the claim checks `jwtVerify` runs
 * (`exp`, `nbf`, `iss`, `aud`), on the payload this function has already authenticated.
 */

/** The JWS `alg` (RFC 9964) and FIPS 204 parameter set Portal's post-quantum tokens use. */
export const PORTAL_ML_DSA_ALG = 'ML-DSA-65';

/**
 * The signatures Portal signs with that this Memory checks: Ed25519, and ML-DSA-65. Listed in
 * `GET /api/health` (`portalTokenAlgs`), which a Hub reads and reports at its check-in for the Memory
 * it runs, and sent with "Add to my Companion account", so Portal may sign the tokens addressed to
 * this Memory with ML-DSA-65.
 */
export const PORTAL_ACCEPTED_TOKEN_ALGS: readonly string[] = ['EdDSA', PORTAL_ML_DSA_ALG];

/** The part of jose's remote key set this reads: the cached key set, and a way to refresh it. */
export interface PortalKeySource {
  jwks(): JSONWebKeySet | undefined;
  reload(): Promise<void>;
  readonly fresh: boolean;
  readonly coolingDown: boolean;
}

interface MlDsaJwk {
  kty: 'AKP';
  alg: typeof PORTAL_ML_DSA_ALG;
  kid?: string;
  pub: string;
  use?: string;
  key_ops?: string[];
}

const UNSECURED_HEADER = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');

/** Strict base64url, as RFC 7515 requires: no padding, no other alphabet. */
const BASE64URL = /^[A-Za-z0-9_-]*$/;

function decodeSegment(segment: string, what: string): Buffer {
  if (!BASE64URL.test(segment)) {
    throw new errors.JWSInvalid(`${what} is not base64url`);
  }

  return Buffer.from(segment, 'base64url');
}

/** The keys that may check a token with this `kid`: ML-DSA-65 verification keys, as jose selects them. */
function candidates(keySet: JSONWebKeySet | undefined, kid: string | undefined): MlDsaJwk[] {
  return (keySet?.keys ?? []).filter((key): key is MlDsaJwk & typeof key => {
    const k = key as Partial<MlDsaJwk>;

    return (
      k.kty === 'AKP' &&
      k.alg === PORTAL_ML_DSA_ALG &&
      typeof k.pub === 'string' &&
      (kid === undefined || k.kid === kid) &&
      (k.use === undefined || k.use === 'sig') &&
      (k.key_ops === undefined || (Array.isArray(k.key_ops) && k.key_ops.includes('verify')))
    );
  });
}

/**
 * The one key that verifies this token. Like jose's remote key set, it refreshes a stale cache first,
 * and refreshes again for an unknown `kid` unless it is cooling down. More than one match is refused,
 * as jose refuses it.
 */
async function selectKey(source: PortalKeySource, kid: string | undefined): Promise<MlDsaJwk> {
  if (!source.fresh || source.jwks() === undefined) {
    await source.reload();
  }

  let found = candidates(source.jwks(), kid);

  if (found.length === 0 && !source.coolingDown) {
    await source.reload();
    found = candidates(source.jwks(), kid);
  }

  if (found.length === 0) {
    throw new errors.JWKSNoMatchingKey();
  }

  if (found.length > 1) {
    throw new errors.JWKSMultipleMatchingKeys();
  }

  return found[0];
}

/**
 * Verify an ML-DSA-65 Portal token and return its claims. Throws a jose error (with jose's `code`)
 * when the token is malformed, no key matches, the signature fails, or a claim check fails, so that
 * the caller logs and handles it exactly as it does a refused Ed25519 token.
 */
export async function verifyPortalMlDsaJwt(
  token: string,
  source: PortalKeySource,
  options: Pick<JWTVerifyOptions, 'issuer' | 'audience'>,
): Promise<JWTPayload> {
  const parts = token.split('.');

  if (parts.length !== 3) {
    throw new errors.JWSInvalid('Compact JWS must have three parts');
  }

  const [headerSegment, payloadSegment, signatureSegment] = parts;
  let header: Record<string, unknown>;

  try {
    header = JSON.parse(decodeSegment(headerSegment, 'Protected header').toString('utf8'));
  } catch (error) {
    throw error instanceof errors.JOSEError ? error : new errors.JWSInvalid('Protected header is not JSON');
  }

  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    throw new errors.JWSInvalid('Protected header must be an object');
  }

  if (header.alg !== PORTAL_ML_DSA_ALG) {
    throw new errors.JOSEAlgNotAllowed('"alg" (Algorithm) Header Parameter value not allowed');
  }

  // Portal never sets either. jose refuses a `crit` it does not understand and verifies `b64: false`
  // differently; refusing both keeps this no more permissive than jose.
  if ('crit' in header || 'b64' in header) {
    throw new errors.JWSInvalid('Unsupported JWS header parameter');
  }

  if (header.kid !== undefined && typeof header.kid !== 'string') {
    throw new errors.JWSInvalid('"kid" must be a string');
  }

  const key = await selectKey(source, header.kid);
  const signature = decodeSegment(signatureSegment, 'Signature');
  const signingInput = Buffer.from(`${headerSegment}.${payloadSegment}`, 'ascii');

  if (!verifyMlDsa('ml-dsa-65', decodeSegment(key.pub, 'JWK "pub"'), signingInput, signature)) {
    throw new errors.JWSSignatureVerificationFailed();
  }

  // The signature is good, so the payload is Portal's. Hand it to jose's claim checks as an unsecured
  // JWT: the same validation `jwtVerify` applies, without a second signature check it cannot do here.
  const { payload } = UnsecuredJWT.decode(`${UNSECURED_HEADER}.${payloadSegment}.`, options);

  return payload;
}
