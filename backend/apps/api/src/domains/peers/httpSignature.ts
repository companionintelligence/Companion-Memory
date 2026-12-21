import { createHash, createPublicKey, type KeyObject } from 'node:crypto';

import { ED25519_ALG, ML_DSA_65_ALG, isKeySetId } from './keySet';

/**
 * RFC 9421 HTTP Message Signatures, profiled for the peer-ask surface — plus
 * the RFC 9530 `Content-Digest` that binds a signature to a body.
 *
 * ═══ WHY THE BEARER TOKEN IS NOT ENOUGH ═══
 *
 * `/agent/v1/ask` authenticates a peer with a CI-Portal OIDC bearer token whose
 * audience is this box, and `peer_links` is keyed on the `(issuer, subject)`
 * that token asserts. Three things follow, and all three are properties of
 * bearer tokens rather than of our implementation:
 *
 *   1. A LEAKED TOKEN IS A COMPLETE IMPERSONATION for its whole lifetime.
 *      Nothing binds the token to the request it arrived on, so anyone holding
 *      the bytes can ask anything the peer could ask.
 *   2. NOTHING BINDS THE TOKEN TO THE BODY. A proxy, a log shipper, or anything
 *      else on the path can rewrite the question between the peer and this box
 *      and the token still verifies.
 *   3. REPLAY IS UNDETECTABLE. The same request can be delivered a thousand
 *      times; only the `askId` idempotency key limits the damage, and it limits
 *      it per-key, not per-request.
 *
 * UMA-for-agents makes retiring bearer RPTs its recommendation #4 for exactly
 * this, and its answer is the one here: the request is SIGNED by the key that
 * is the peer's identity, over a base that covers the method, the target and a
 * digest of the body, with a nonce and a validity window.
 *
 * That answer applies only to a request that carries a signature, or to every
 * request once `peers.requireHttpSignature` is on. The flag ships on (since
 * 2026-11-19); a box that turns it off accepts an unsigned Portal-token ask
 * from a peer whose link records no key, and all three problems above hold for
 * it (see `PeerAskController.assertSignature`, which refuses one from a keyed
 * link whatever the flag says).
 *
 * ═══ WHAT IS DELIBERATELY NOT HERE ═══
 *
 * A general structured-fields (RFC 8941) parser. This module accepts exactly
 * the profile below and rejects everything else, which is the safe direction at
 * a boundary that a peer controls: an unrecognized parameter is a refusal, not
 * something to skip past. A permissive parser at this position is how a
 * signature that covers less than it appears to gets accepted.
 *
 * Every function here is PURE — no clock, no config, no database, no cache. The
 * clock-dependent and replay-dependent half lives in `PeerSignatureService`,
 * which is what makes the arithmetic below unit-testable without one.
 *
 * ═══ TWO SIGNATURES, BOTH REQUIRED (ADR 005) ═══
 *
 * A request is signed by a person's KEY SET (`keySet.ts`): one signature from
 * each key, over the same covered components, as two members of the one
 * `Signature-Input` / `Signature` dictionary, labelled `sig-ed`
 * (`alg="ed25519"`) and `sig-pq` (`alg="ml-dsa-65"`). RFC 9421 allows several
 * signatures on a message; it has no registered ML-DSA algorithm, but its `alg`
 * parameter is free-form. Both members must be present, with the same
 * parameters except `alg`, and both must verify. A request with one signature,
 * the single `ci` label this profile used before key sets, or a third member is
 * refused.
 *
 * CI-Server #1711 -> epic #1712.
 */

/** The label of the Ed25519 signature. */
export const ED25519_SIGNATURE_LABEL = 'sig-ed';

/** The label of the ML-DSA-65 signature. */
export const ML_DSA_SIGNATURE_LABEL = 'sig-pq';

/**
 * The components a peer-ask signature MUST cover.
 *
 * `@method` and `@target-uri` stop a signature captured on one route from being
 * replayed onto another — the collect route (`GET /ask/:correlation`) and the
 * ask route (`POST /ask`) are different authorizations and must not share one.
 * `content-digest` is what binds the signature to the QUESTION; without it a
 * signature is a token again, just a more expensive one.
 */
export const REQUIRED_COMPONENTS = ['@method', '@target-uri'] as const;

/** Additionally required whenever the request carries a body. */
export const BODY_COMPONENT = 'content-digest';

/** Parsed `Signature-Input` parameters for one label. */
export interface SignatureParams {
  /** Covered component identifiers, in the order they were signed. */
  components: string[];
  /** Unix seconds. */
  created: number;
  /** Unix seconds. */
  expires: number;
  /** The `ck1:` id of the key set that signed (see `keySet.ts`). */
  keyid: string;
  alg: string;
  nonce: string;
}

/** One parsed signature: the params, the raw bytes, and the label they arrived under. */
export interface ParsedSignature {
  label: string;
  params: SignatureParams;
  signature: Buffer;
  /** The exact `Signature-Input` value for this label, needed to rebuild the base. */
  rawParams: string;
}

/**
 * The two signatures of one request. `params` are the ones they share; each
 * member keeps its own `rawParams`, which differ in `alg`, because each base
 * ends with its own `@signature-params` line.
 */
export interface ParsedKeySetSignature {
  params: Omit<SignatureParams, 'alg'>;
  ed25519: ParsedSignature;
  mlDsa65: ParsedSignature;
}

export class SignatureFormatError extends Error {
  constructor(readonly reason: string) {
    super(`malformed signature: ${reason}`);
    this.name = 'SignatureFormatError';
  }
}

/**
 * RFC 9530 `Content-Digest` for a body: `sha-256=:<base64>:`.
 *
 * SHA-256 only, and the algorithm is not negotiable by the sender — letting a
 * peer choose it means letting a peer choose a weak one.
 */
export function contentDigest(body: string): string {
  const hash = createHash('sha256').update(body, 'utf8').digest('base64');

  return `sha-256=:${hash}:`;
}

/**
 * Whether `header` is a Content-Digest matching `body`.
 *
 * Compares the whole formatted value rather than picking the base64 out, so a
 * header naming a DIFFERENT algorithm can never match: `sha-512=:...:` fails
 * against a `sha-256=:...:` expectation instead of being silently accepted on
 * the strength of some other digest the sender preferred.
 */
export function verifyContentDigest(header: string | undefined, body: string): boolean {
  if (!header) {
    return false;
  }

  return timingSafeStringEqual(header.trim(), contentDigest(body));
}

/**
 * The RFC 9421 signature base: one `"name": value` line per covered component,
 * then `"@signature-params"` carrying the inner list and its parameters, with
 * NO trailing newline.
 *
 * `rawParams` is passed through byte-for-byte rather than re-serialized from
 * the parsed struct. That is load-bearing: the verifier must sign over exactly
 * what the sender signed over, and any normalization here (reordering
 * parameters, re-quoting, dropping an unknown one) would produce a base that
 * differs from the sender's and fail every honest signature while a hostile
 * sender simply matches whatever we produce.
 */
export function buildSignatureBase(params: {
  components: readonly string[];
  method: string;
  targetUri: string;
  contentDigestHeader?: string;
  rawParams: string;
}): string {
  const lines = params.components.map((component) => {
    switch (component) {
      case '@method':
        return `"@method": ${params.method.toUpperCase()}`;
      case '@target-uri':
        return `"@target-uri": ${params.targetUri}`;
      case BODY_COMPONENT:
        if (!params.contentDigestHeader) {
          throw new SignatureFormatError('content-digest is covered but absent');
        }

        return `"content-digest": ${params.contentDigestHeader.trim()}`;
      default:
        // An unknown covered component cannot be reconstructed, so it cannot be
        // verified. Refusing is the only safe answer: skipping it would verify
        // a signature over a base the sender never produced.
        throw new SignatureFormatError(`unsupported covered component: ${component}`);
    }
  });

  lines.push(`"@signature-params": ${params.rawParams}`);

  return lines.join('\n');
}

/** Serialize the `Signature-Input` value this box emits. */
export function formatSignatureParams(params: SignatureParams): string {
  const inner = params.components.map((c) => `"${c}"`).join(' ');

  return (
    `(${inner});created=${params.created};expires=${params.expires};` +
    `keyid="${params.keyid}";alg="${params.alg}";nonce="${params.nonce}"`
  );
}

/** Exactly the parameters this profile understands. Anything else is a refusal. */
const KNOWN_PARAMS: ReadonlySet<string> = new Set(['created', 'expires', 'keyid', 'alg', 'nonce']);

const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** The `alg` each label must carry. */
const ALG_OF_LABEL: ReadonlyMap<string, string> = new Map([
  [ED25519_SIGNATURE_LABEL, ED25519_ALG],
  [ML_DSA_SIGNATURE_LABEL, ML_DSA_65_ALG],
]);

/**
 * Parse the `Signature-Input` and `Signature` headers of a key-set request.
 *
 * EXACTLY the two labels `sig-ed` and `sig-pq` are accepted, on both headers,
 * and nothing else. Two signatures are not a choice between two authorities
 * here: they are one authority (one key set) that must sign twice, so the
 * parser demands both and requires that they say the same thing. Any other
 * member is refused rather than skipped, for the reason a single-signature
 * profile refused a second one: a member nobody checks is a member an attacker
 * can use.
 *
 * Neither header's grammar here allows a comma inside a member (the quoted
 * values are a `ck1:` id, a base64url nonce and two fixed `alg` names, and a
 * signature is base64), so splitting on commas is exact for every value this
 * profile accepts; anything a split breaks is refused by the member parser.
 */
export function parseKeySetSignature(
  signatureInput: string | undefined,
  signature: string | undefined,
): ParsedKeySetSignature {
  if (!signatureInput || !signature) {
    throw new SignatureFormatError('missing Signature or Signature-Input');
  }

  const inputs = dictionaryMembers(signatureInput, /^([A-Za-z0-9_-]+)=(\(.*)$/, 'Signature-Input');
  const signatures = dictionaryMembers(signature, /^([A-Za-z0-9_-]+)=:([A-Za-z0-9+/=]+):$/, 'Signature');

  const parsed = new Map<string, ParsedSignature>();
  for (const [label, rawParams] of inputs) {
    const alg = ALG_OF_LABEL.get(label);
    const bytes = signatures.get(label);
    if (alg == null || bytes == null) {
      throw new SignatureFormatError(`unexpected signature label: ${label}`);
    }

    const params = parseParams(rawParams);
    if (params.alg !== alg) {
      throw new SignatureFormatError(`label ${label} must carry alg "${alg}"`);
    }

    parsed.set(label, { label, params, signature: Buffer.from(bytes, 'base64'), rawParams });
  }

  const ed25519 = parsed.get(ED25519_SIGNATURE_LABEL);
  const mlDsa65 = parsed.get(ML_DSA_SIGNATURE_LABEL);
  if (ed25519 == null || mlDsa65 == null || signatures.size !== parsed.size) {
    throw new SignatureFormatError('both sig-ed and sig-pq are required, and nothing else');
  }

  // The two must sign the same request: same components in the same order,
  // same window, same key set, same nonce. Otherwise one key could vouch for a
  // window or a component list the other never saw.
  const a = ed25519.params;
  const b = mlDsa65.params;
  if (
    a.components.join(' ') !== b.components.join(' ') ||
    a.created !== b.created ||
    a.expires !== b.expires ||
    a.keyid !== b.keyid ||
    a.nonce !== b.nonce
  ) {
    throw new SignatureFormatError('sig-ed and sig-pq parameters differ');
  }

  return {
    params: {
      components: a.components,
      created: a.created,
      expires: a.expires,
      keyid: a.keyid,
      nonce: a.nonce,
    },
    ed25519,
    mlDsa65,
  };
}

/** The members of a header dictionary, by label. A repeated label is refused. */
function dictionaryMembers(value: string, member: RegExp, name: string): Map<string, string> {
  const members = new Map<string, string>();
  for (const part of value.split(',')) {
    const match = member.exec(part.trim());
    if (!match) {
      throw new SignatureFormatError(`unparseable ${name}`);
    }

    if (members.has(match[1])) {
      throw new SignatureFormatError(`duplicate label in ${name}: ${match[1]}`);
    }

    members.set(match[1], match[2]);
  }

  return members;
}

function parseParams(raw: string): SignatureParams {
  const listMatch = /^\(([^)]*)\)(.*)$/.exec(raw);
  if (!listMatch) {
    throw new SignatureFormatError('unparseable covered component list');
  }

  const [, innerList, tail] = listMatch;

  const components =
    innerList.length === 0
      ? []
      : innerList.split(' ').map((item) => {
          const quoted = /^"([^"]+)"$/.exec(item);
          if (!quoted) {
            throw new SignatureFormatError('covered components must be quoted');
          }

          return quoted[1];
        });

  if (new Set(components).size !== components.length) {
    // A repeated component means two lines in the base for one value, which a
    // sender can use to make the base ambiguous.
    throw new SignatureFormatError('duplicate covered component');
  }

  const params = new Map<string, string>();
  // Deliberately anchored and exhaustive: the tail must be entirely made of
  // recognized `;key=value` pairs, so an unknown parameter is a refusal rather
  // than something skipped over.
  const PARAM = /;([a-z]+)=("[^"]*"|\d+)/g;
  let consumed = 0;
  let match: RegExpExecArray | null;
  while ((match = PARAM.exec(tail)) != null) {
    if (match.index !== consumed) {
      throw new SignatureFormatError('unparseable signature parameters');
    }

    consumed = PARAM.lastIndex;

    const [, key, value] = match;
    if (!KNOWN_PARAMS.has(key)) {
      // An unknown parameter is REFUSED, not stored and ignored. RFC 9421
      // parameters change what a signature means (`tag`, for one, scopes it to
      // an application), so silently dropping one accepts a signature the
      // sender scoped to something else entirely.
      throw new SignatureFormatError(`unsupported signature parameter: ${key}`);
    }

    if (params.has(key)) {
      throw new SignatureFormatError(`duplicate parameter: ${key}`);
    }

    params.set(key, value.startsWith('"') ? value.slice(1, -1) : value);
  }

  if (consumed !== tail.length) {
    throw new SignatureFormatError('trailing junk in signature parameters');
  }

  const created = integerParam(params, 'created');
  const expires = integerParam(params, 'expires');
  const keyid = params.get('keyid') ?? '';
  const alg = params.get('alg') ?? '';
  const nonce = params.get('nonce') ?? '';

  // Only a key set's `ck1:` id. A `did:key`, a `did:keri:D<x>` or a JWK thumbprint names an Ed25519
  // key alone, which this profile no longer accepts (ADR 005, decision 4).
  if (!isKeySetId(keyid)) {
    throw new SignatureFormatError('bad keyid');
  }

  if (!NONCE_PATTERN.test(nonce)) {
    // A nonce is REQUIRED, not optional: it is the whole of the replay
    // defence that the validity window alone cannot provide.
    throw new SignatureFormatError('missing or bad nonce');
  }

  if (expires <= created) {
    throw new SignatureFormatError('expires must be after created');
  }

  return { components, created, expires, keyid, alg, nonce };
}

function integerParam(params: Map<string, string>, key: string): number {
  const raw = params.get(key);
  if (raw == null || !/^\d+$/.test(raw)) {
    throw new SignatureFormatError(`missing or non-integer ${key}`);
  }

  return Number(raw);
}

/**
 * Whether the covered set is sufficient for this request.
 *
 * `hasBody` decides whether `content-digest` is required, and it is derived
 * from the REQUEST rather than from the signature: a sender must not be able to
 * drop the body binding by declining to cover it.
 */
export function coversRequiredComponents(components: readonly string[], hasBody: boolean): boolean {
  const covered = new Set(components);

  return (
    REQUIRED_COMPONENTS.every((component) => covered.has(component)) &&
    (!hasBody || covered.has(BODY_COMPONENT))
  );
}

/**
 * RFC 7638 JWK thumbprint of an OKP/Ed25519 public key, base64url SHA-256.
 *
 * Hand-rolled rather than pulled from `jose` because the required-members set
 * for OKP is exactly `crv`, `kty`, `x`, in lexicographic order, with no
 * whitespace — three keys, and the correctness of the ordering is the whole
 * algorithm. Rejecting any other key type here is deliberate: this profile is
 * Ed25519-only, and a thumbprint computed over a key we would never verify with
 * is an identifier for a key that cannot be used.
 */
export function jwkThumbprint(jwk: {
  kty?: unknown;
  crv?: unknown;
  x?: unknown;
  [key: string]: unknown;
}): string {
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || jwk.x.length === 0) {
    throw new SignatureFormatError('not an Ed25519 public JWK');
  }

  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });

  return createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

/** Build a verifying KeyObject from a public JWK, or null when it is unusable. */
export function publicKeyFromJwk(jwk: unknown): KeyObject | null {
  try {
    const candidate = jwk as { kty?: unknown; crv?: unknown; x?: unknown; d?: unknown };

    // A JWK carrying `d` is a PRIVATE key. Accepting one here would mean a peer
    // link could store a private key and this box would happily "verify" with
    // it — never a thing we want to have persisted, so it is refused at the
    // door rather than stripped.
    if (candidate.d != null) {
      return null;
    }

    jwkThumbprint(candidate);

    return createPublicKey({ key: candidate as never, format: 'jwk' });
  } catch {
    return null;
  }
}

/** Constant-time-ish string compare, so a digest check cannot be walked byte by byte. */
function timingSafeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return diff === 0;
}
