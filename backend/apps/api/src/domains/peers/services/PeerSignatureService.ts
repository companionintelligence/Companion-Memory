import { randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';
import { CONSUMPTION_STORE, type ConsumptionStore } from '@ci/domains/consumption';

import {
  BODY_COMPONENT,
  ED25519_SIGNATURE_LABEL,
  ML_DSA_SIGNATURE_LABEL,
  REQUIRED_COMPONENTS,
  SignatureFormatError,
  buildSignatureBase,
  contentDigest,
  coversRequiredComponents,
  formatSignatureParams,
  parseKeySetSignature,
  verifyContentDigest,
} from '../httpSignature';
import {
  ED25519_ALG,
  ML_DSA_65_ALG,
  type PeerKeySetSigner,
  type PeerPublicKeySet,
  keySetHash,
  keySetId,
  signWithKeySet,
  verifyWithKeySet,
} from '../keySet';

/**
 * How far a peer's clock may be ahead of ours before a signature is refused.
 *
 * Small, but not zero: a `created` in the future is normally skew, and refusing
 * every skewed peer outright would make federation depend on NTP. Large enough
 * to be useful and small enough that it does not meaningfully widen the replay
 * window {@link MAX_SIGNATURE_LIFETIME_MS} bounds.
 */
export const MAX_CLOCK_SKEW_MS = 30_000;

/**
 * The longest validity window this box will honour, whatever the signature says.
 *
 * `expires` is chosen by the SENDER, so without a ceiling here a peer signs one
 * request with a year-long window and has a year-long bearer token again --
 * which is the exact property this module exists to remove. The nonce cache
 * only has to remember a nonce for this long, so the bound is also what keeps
 * that cache finite.
 */
export const MAX_SIGNATURE_LIFETIME_MS = 300_000;

/** The window this box asks for on its own outbound requests. */
const OUTBOUND_LIFETIME_MS = 60_000;

export type SignatureFailure =
  | 'missing'
  | 'malformed'
  | 'unsupported-components'
  | 'bad-digest'
  | 'body-not-captured'
  | 'expired'
  | 'window-too-long'
  | 'clock-skew'
  | 'replayed'
  | 'unknown-key'
  | 'bad-signature';

export type VerificationResult =
  { ok: true; keyThumbprint: string } | { ok: false; reason: SignatureFailure };

/**
 * Verifies and produces RFC 9421 signatures on the peer-ask surface.
 *
 * The pure arithmetic is in `httpSignature.ts`; what lives here is everything
 * that needs a clock, a key, or memory of what has already been seen:
 *
 *   * the validity window, bounded at BOTH ends (see
 *     {@link MAX_SIGNATURE_LIFETIME_MS} for why the sender does not get to
 *     choose how long its own signature lives);
 *   * the nonce cache, which is the actual replay defence -- a window alone
 *     lets the same request be delivered as many times as fits inside it.
 *
 * It signs with a person's key set (`PeerIdentityService`) and verifies
 * against the key set a link pins. The box key (`peers.signingKeyJwk`) no
 * longer signs or verifies peer requests: it is Ed25519 alone, and ADR 005
 * keeps it to Trust Task responses until it has a post-quantum form.
 *
 * ASSURANCE MAY ONLY TIGHTEN. A verified signature raises no privilege on its
 * own. It answers "which key sent this", and the owner's `trust_tier` on the
 * peer link -- a thing the owner wrote down -- is the only input that relaxes
 * anything. That direction is UMA-for-agents' finding #13, and it is why this
 * service returns the key set's hash rather than a decision.
 */
@Injectable()
export class PeerSignatureService {
  constructor(
    @Inject(CONSUMPTION_STORE)
    private readonly store: ConsumptionStore,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(PeerSignatureService.name);
  }

  /** Whether a valid signature is REQUIRED on the peer surface, or merely honoured. */
  get required(): boolean {
    return config.peers?.requireHttpSignature === true;
  }

  /**
   * Verify a signed inbound request against the key set a peer's link pins.
   * Both signatures must be present and verify (ADR 005, decision 3).
   *
   * `rawBody` is the exact bytes the digest was computed over -- not a
   * re-encoded object. Re-serializing before digesting is the classic way to
   * make a signature check pass over content the sender never signed, because
   * `JSON.stringify` of a parsed object is not guaranteed to reproduce the
   * input byte for byte.
   *
   * `transportHasBody` is whether the request ANNOUNCED a body (see
   * `transportHasBody` in BodyParserMiddleware), and it is required: whether
   * bytes were captured depends on which parser ran, so it cannot answer
   * whether there was a body. A body with no captured bytes is refused.
   *
   * With no body announced, an absent `rawBody` is read as an empty body, so a
   * signature whose covered `content-digest` names any other body is refused as
   * `bad-digest`.
   */
  async verifyInbound(request: {
    method: string;
    targetUri: string;
    signatureInput?: string;
    signature?: string;
    contentDigestHeader?: string;
    transportHasBody: boolean;
    rawBody?: string;
    peerKeySet: PeerPublicKeySet | null | undefined;
    now?: Date;
  }): Promise<VerificationResult> {
    if (!request.signatureInput && !request.signature) {
      return { ok: false, reason: 'missing' };
    }

    let parsed;
    try {
      parsed = parseKeySetSignature(request.signatureInput, request.signature);
    } catch (error) {
      if (error instanceof SignatureFormatError) {
        return { ok: false, reason: 'malformed' };
      }

      throw error;
    }

    // A body the transport announced but no parser kept the bytes of cannot be
    // digested, and must never be mistaken for no body: the signature would
    // then verify over whatever the body was changed to.
    if (request.transportHasBody && request.rawBody == null) {
      return { ok: false, reason: 'body-not-captured' };
    }

    const hasBody = request.transportHasBody || (request.rawBody != null && request.rawBody.length > 0);

    // Derived from the REQUEST, never from the signature -- a sender must not
    // be able to drop the body binding by declining to cover it.
    if (!coversRequiredComponents(parsed.params.components, hasBody)) {
      return { ok: false, reason: 'unsupported-components' };
    }

    // A covered Content-Digest is always checked against the bytes received, so
    // a signed digest never stands in for a body this box did not keep (RFC 9421
    // section 7.2.8).
    if (
      (hasBody || parsed.params.components.includes(BODY_COMPONENT)) &&
      !verifyContentDigest(request.contentDigestHeader, request.rawBody ?? '')
    ) {
      return { ok: false, reason: 'bad-digest' };
    }

    const now = (request.now ?? new Date()).getTime();
    const createdMs = parsed.params.created * 1000;
    const expiresMs = parsed.params.expires * 1000;

    if (createdMs - now > MAX_CLOCK_SKEW_MS) {
      return { ok: false, reason: 'clock-skew' };
    }

    if (expiresMs <= now) {
      return { ok: false, reason: 'expired' };
    }

    if (expiresMs - createdMs > MAX_SIGNATURE_LIFETIME_MS) {
      return { ok: false, reason: 'window-too-long' };
    }

    // THE keyid MUST NAME THE KEY SET WE ARE ABOUT TO VERIFY WITH. Without this
    // the `keyid` is decorative: a sender could name any key set at all and
    // still be verified against whichever one the link happens to hold.
    const keyId = keySetId(request.peerKeySet);
    if (keyId == null || parsed.params.keyid !== keyId) {
      return { ok: false, reason: 'unknown-key' };
    }

    let bases: { ed25519: Buffer; mlDsa65: Buffer };
    try {
      const baseFor = (rawParams: string) =>
        Buffer.from(
          buildSignatureBase({
            components: parsed.params.components,
            method: request.method,
            targetUri: request.targetUri,
            contentDigestHeader: request.contentDigestHeader,
            rawParams,
          }),
          'utf8',
        );
      bases = { ed25519: baseFor(parsed.ed25519.rawParams), mlDsa65: baseFor(parsed.mlDsa65.rawParams) };
    } catch {
      return { ok: false, reason: 'unsupported-components' };
    }

    if (
      !verifyWithKeySet(
        bases,
        { ed25519: parsed.ed25519.signature, mlDsa65: parsed.mlDsa65.signature },
        request.peerKeySet as PeerPublicKeySet,
      )
    ) {
      return { ok: false, reason: 'bad-signature' };
    }

    // REPLAY IS CHECKED LAST, and only for a signature that is otherwise valid.
    // Checking it earlier would let an attacker burn a victim's nonce by
    // replaying it with a broken signature, denying the honest request that
    // follows. Scoped by key set so one peer cannot burn another's.
    const thumbprint = keySetHash(keyId);
    const claimed = await this.store.claimOnce({
      key: `peer-nonce:${thumbprint} ${parsed.params.nonce}`,
      now,
      expiresAtMs: expiresMs,
    });

    if (!claimed) {
      return { ok: false, reason: 'replayed' };
    }

    return { ok: true, keyThumbprint: thumbprint };
  }

  /**
   * Headers that sign an outbound request with a person's key set: a
   * `Content-Digest` when there is a body, and the `sig-ed` and `sig-pq`
   * signatures over the same components, window and nonce.
   */
  signOutbound(
    request: {
      method: string;
      targetUri: string;
      body?: string;
      now?: Date;
    },
    signer: PeerKeySetSigner,
  ): Record<string, string> {
    const hasBody = request.body != null && request.body.length > 0;
    const digest = hasBody ? contentDigest(request.body as string) : undefined;
    const created = Math.floor((request.now ?? new Date()).getTime() / 1000);
    const shared = {
      components: [...REQUIRED_COMPONENTS, ...(hasBody ? [BODY_COMPONENT] : [])],
      created,
      expires: created + OUTBOUND_LIFETIME_MS / 1000,
      keyid: signer.keyid,
      // 128 bits, base64url -- comfortably inside NONCE_PATTERN and far beyond
      // any birthday concern over the five minutes a nonce can live.
      nonce: randomBytes(16).toString('base64url'),
    };
    const edParams = formatSignatureParams({ ...shared, alg: ED25519_ALG });
    const pqParams = formatSignatureParams({ ...shared, alg: ML_DSA_65_ALG });
    const baseFor = (rawParams: string) =>
      Buffer.from(
        buildSignatureBase({
          components: shared.components,
          method: request.method,
          targetUri: request.targetUri,
          contentDigestHeader: digest,
          rawParams,
        }),
        'utf8',
      );
    const signatures = signWithKeySet({ ed25519: baseFor(edParams), mlDsa65: baseFor(pqParams) }, signer);

    return {
      ...(digest ? { 'content-digest': digest } : {}),
      'signature-input': `${ED25519_SIGNATURE_LABEL}=${edParams}, ${ML_DSA_SIGNATURE_LABEL}=${pqParams}`,
      signature:
        `${ED25519_SIGNATURE_LABEL}=:${signatures.ed25519.toString('base64')}:, ` +
        `${ML_DSA_SIGNATURE_LABEL}=:${signatures.mlDsa65.toString('base64')}:`,
    };
  }
}
