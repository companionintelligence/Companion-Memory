import { randomBytes } from 'node:crypto';

import {
  ED25519_SIGNATURE_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  type PeerKeySetSigner,
  type PeerPublicKeySet,
  decodeSignature,
  keySetId,
  readPublicKeySet,
  signWithKeySet,
  verifyWithKeySet,
} from './keySet';
import { publishedBase } from './peerRequest';

/**
 * "The box at this address holds this person's key set, right now."
 *
 * `GET <endpoint>/identity/<ck1:id>?challenge=<nonce>` answers with this
 * document: the key set's two public keys, and a signature from EACH key over a
 * message that binds the key set's id, the endpoint the box publishes and the
 * caller's fresh challenge. A caller that checks it knows four things before it
 * links anyone:
 *
 *   - the keys are the ones the id names: they hash to it (`keySetId`), so the
 *     short id an invite code carries pins exactly these keys;
 *   - both keys are held by whoever answers at that address (both signatures,
 *     each required; ADR 005);
 *   - the answer is fresh, not replayed from an earlier fetch (the challenge);
 *   - the box itself says that address is where it takes peer requests (the
 *     signed endpoint), so a person cannot pair someone else's address with
 *     their own key.
 *
 * It says nothing about WHO the person is. That comes from the people
 * themselves, through the invite code they handed each other.
 *
 * Version 1 was signed by one Ed25519 key named by its `did:key`. It is no
 * longer made or accepted.
 */

/** Domain separation: this signature can never be mistaken for any other these keys make. */
const PROOF_PREFIX = 'companion-memory peer identity v2\n';

/** 128 bits or more of base64url. A short challenge is a replayable one. */
export const IDENTITY_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

export interface IdentityProofDocument {
  v: 2;
  keyId: string;
  keys: PeerPublicKeySet;
  endpoint: string;
  challenge: string;
  /** base64url signatures over {@link identityProofMessage}, one per key. */
  signatures: { ed25519: string; mlDsa65: string };
}

export function newIdentityChallenge(): string {
  return randomBytes(24).toString('base64url');
}

/** The exact bytes both keys sign. */
export function identityProofMessage(fields: { keyId: string; endpoint: string; challenge: string }): string {
  return `${PROOF_PREFIX}${fields.keyId}\n${fields.endpoint}\n${fields.challenge}`;
}

export function signIdentityProof(
  signer: PeerKeySetSigner,
  fields: { endpoint: string; challenge: string },
): IdentityProofDocument {
  const message = Buffer.from(identityProofMessage({ keyId: signer.keyid, ...fields }), 'utf8');
  const signatures = signWithKeySet(message, signer);

  return {
    v: 2,
    keyId: signer.keyid,
    keys: signer.publicKeys,
    ...fields,
    signatures: {
      ed25519: signatures.ed25519.toString('base64url'),
      mlDsa65: signatures.mlDsa65.toString('base64url'),
    },
  };
}

/**
 * The key set a proof shows, or null unless it is a v2 proof for exactly the
 * expected key set id, endpoint and challenge, whose keys hash to that id and
 * whose two signatures both verify.
 *
 * The endpoint is compared by its published base, so a trailing slash on
 * either side does not fail an honest proof.
 */
export function verifyIdentityProof(
  raw: unknown,
  expected: { keyId: string; endpoint: string; challenge: string },
): PeerPublicKeySet | null {
  if (typeof raw !== 'object' || raw == null) {
    return null;
  }

  const doc = raw as Partial<IdentityProofDocument>;
  const endpoint = publishedBase(expected.endpoint);
  if (
    doc.v !== 2 ||
    endpoint == null ||
    doc.keyId !== expected.keyId ||
    doc.challenge !== expected.challenge ||
    typeof doc.endpoint !== 'string' ||
    publishedBase(doc.endpoint) !== endpoint ||
    typeof doc.signatures !== 'object' ||
    doc.signatures == null
  ) {
    return null;
  }

  // THE KEYS MUST BE THE ONES THE ID NAMES. The id came from the invite code;
  // the keys came from whoever answered. Without this check a box that
  // answered at that address could pin any keys it liked under the id.
  const keys = readPublicKeySet(doc.keys);
  if (keys == null || keySetId(keys) !== expected.keyId) {
    return null;
  }

  const message = Buffer.from(
    identityProofMessage({ keyId: expected.keyId, endpoint: doc.endpoint, challenge: doc.challenge }),
    'utf8',
  );
  const ed25519 = decodeSignature(doc.signatures.ed25519, ED25519_SIGNATURE_BYTES);
  const mlDsa65 = decodeSignature(doc.signatures.mlDsa65, ML_DSA_65_SIGNATURE_BYTES);
  if (ed25519 == null || mlDsa65 == null) {
    return null;
  }

  return verifyWithKeySet(message, { ed25519, mlDsa65 }, keys) ? keys : null;
}
