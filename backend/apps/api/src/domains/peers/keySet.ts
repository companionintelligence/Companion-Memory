import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { isEd25519CurvePoint } from './ed25519Curve';
import { isWeakEd25519PublicKey } from './ed25519Weak';

/**
 * A person's peer KEY SET: one Ed25519 key and one ML-DSA-65 key (RFC 9964), named by a hash of
 * both. See ADR 005 in CI-Hub (`docs/adr/005-post-quantum-identity-keys.md`), decisions 1 and 2.
 *
 * ═══ WHY TWO KEYS, BOTH REQUIRED ═══
 *
 * Everything a key set signs carries a signature from each key, and a verifier refuses it unless
 * both verify. A quantum computer that breaks Ed25519 still has to forge the ML-DSA signature, and a
 * flaw found in ML-DSA still leaves Ed25519 to forge. Another box pins this key set for as long as
 * the link lasts, so neither algorithm alone is trusted with it.
 *
 * ═══ WHY THE ID IS A HASH ═══
 *
 * An ML-DSA-65 public key is 1,952 bytes, so a `did:key` that spelled it out would not fit in an
 * invite code. The id is `ck1:` and the base64url SHA-256 of both public keys, each length-prefixed
 * after its algorithm's name, in a fixed order. It is short enough for invite and safety codes, and it
 * still names exactly one key set: the keys themselves travel in the identity proof, and a box pins
 * them only once they hash to the id it was given ({@link keySetId}).
 *
 * Unlike `did:key`, the id does not spell out a key, so a request signed under it can be checked only
 * against keys the receiver already holds (a link's `peerKeySet`) or that arrive with it and hash to
 * the id.
 */

export const KEY_SET_ID_PREFIX = 'ck1:';
/** The `peer_issuer` of a link made for a key set. Its `peer_subject` is the `ck1:` id. */
export const KEY_SET_ISSUER = 'ck1';

export const ED25519_ALG = 'ed25519';
export const ML_DSA_65_ALG = 'ml-dsa-65';

export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
export const ED25519_SIGNATURE_BYTES = 64;
const SEED_BYTES = 32;

const KEY_SET_ID_PATTERN = /^ck1:[A-Za-z0-9_-]{43}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** The public half of a key set, each key as unpadded base64url of its raw bytes. */
export interface PeerPublicKeySet {
  ed25519: string;
  mlDsa65: string;
}

/** The private half: each key's 32-byte seed, base64url. Stored only encrypted. */
export interface PeerKeySetSeeds {
  ed25519: string;
  mlDsa65: string;
}

/** What signs on behalf of one key set. `keyid` is its `ck1:` id. */
export interface PeerKeySetSigner {
  keyid: string;
  publicKeys: PeerPublicKeySet;
  ed25519: KeyObject;
  mlDsaSecretKey: Uint8Array;
}

/**
 * What each key signs: one message for both, or one for each. An RFC 9421 request needs the second
 * form, because each signature's base ends with its own `@signature-params`, whose `alg` differs.
 */
export type KeySetMessage = Buffer | { ed25519: Buffer; mlDsa65: Buffer };

/** One message signed by both keys of a set. */
export interface KeySetSignatures {
  ed25519: Buffer;
  mlDsa65: Buffer;
}

/** Whether `value` is a well-formed `ck1:` id. Says nothing about which keys it names. */
export function isKeySetId(value: unknown): value is string {
  return typeof value === 'string' && KEY_SET_ID_PATTERN.test(value);
}

/**
 * The `ck1:` id of a public key set, or null when either key is not a usable key of its kind.
 *
 * The hashed bytes are, in this order, each preceded by its length as a 4-byte big-endian integer:
 * `ed25519`, the raw Ed25519 public key, `ml-dsa-65`, the raw ML-DSA-65 public key.
 */
export function keySetId(keys: unknown): string | null {
  const raw = publicKeySetBytes(keys);
  if (raw == null) {
    return null;
  }

  const hash = createHash('sha256');
  for (const part of [Buffer.from(ED25519_ALG), raw.ed25519, Buffer.from(ML_DSA_65_ALG), raw.mlDsa65]) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.length);
    hash.update(length).update(part);
  }

  return `${KEY_SET_ID_PREFIX}${hash.digest('base64url')}`;
}

/** The 43-character hash inside a `ck1:` id, the form an ask's `channel_key_thumbprint` records. */
export function keySetHash(keyId: string): string {
  return keyId.slice(KEY_SET_ID_PREFIX.length);
}

/**
 * `raw` as a public key set, or null unless both keys are canonical base64url of the right length,
 * and the Ed25519 key is a point on the curve that is not of small order (the same tests a `did:key`
 * gets in `didKeyId.ts`, for the same reason: a weak key lets anyone sign as it).
 */
export function readPublicKeySet(raw: unknown): PeerPublicKeySet | null {
  if (typeof raw !== 'object' || raw == null) {
    return null;
  }

  const { ed25519, mlDsa65 } = raw as Record<string, unknown>;
  const keys = { ed25519, mlDsa65 };

  return publicKeySetBytes(keys) == null ? null : (keys as PeerPublicKeySet);
}

/** Whether two public key sets are the same keys. */
export function sameKeySet(
  a: PeerPublicKeySet | null | undefined,
  b: PeerPublicKeySet | null | undefined,
): boolean {
  return a != null && b != null && a.ed25519 === b.ed25519 && a.mlDsa65 === b.mlDsa65;
}

/** A fresh key set: its seeds, to be stored encrypted, and its public keys. */
export function generateKeySet(): { seeds: PeerKeySetSeeds; publicKeys: PeerPublicKeySet; keyId: string } {
  for (;;) {
    const seeds = {
      ed25519: randomBytes(SEED_BYTES).toString('base64url'),
      mlDsa65: randomBytes(SEED_BYTES).toString('base64url'),
    };
    const signer = signerFromSeeds(seeds);
    // A random seed gives a weak Ed25519 key with probability around 2^-250; the loop is for the
    // record, not for a case anyone will see.
    if (signer != null) {
      return { seeds, publicKeys: signer.publicKeys, keyId: signer.keyid };
    }
  }
}

/** The signer for stored seeds, or null when they are not two 32-byte seeds. */
export function signerFromSeeds(seeds: unknown): PeerKeySetSigner | null {
  if (typeof seeds !== 'object' || seeds == null) {
    return null;
  }

  const { ed25519, mlDsa65 } = seeds as Record<string, unknown>;
  const edSeed = canonicalBase64url(ed25519, SEED_BYTES);
  const pqSeed = canonicalBase64url(mlDsa65, SEED_BYTES);
  if (edSeed == null || pqSeed == null) {
    return null;
  }

  const edPrivate = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, edSeed]),
    format: 'der',
    type: 'pkcs8',
  });
  const edPublic = createPublicKey(edPrivate).export({ format: 'der', type: 'spki' }).subarray(-32);
  const pq = ml_dsa65.keygen(pqSeed);
  const publicKeys = {
    ed25519: Buffer.from(edPublic).toString('base64url'),
    mlDsa65: Buffer.from(pq.publicKey).toString('base64url'),
  };
  const keyid = keySetId(publicKeys);
  if (keyid == null) {
    return null;
  }

  return { keyid, publicKeys, ed25519: edPrivate, mlDsaSecretKey: pq.secretKey };
}

/** Sign `message` with both keys of a set. */
export function signWithKeySet(message: KeySetMessage, signer: PeerKeySetSigner): KeySetSignatures {
  const { ed25519, mlDsa65 } = messagesOf(message);

  return {
    ed25519: cryptoSign(null, ed25519, signer.ed25519),
    mlDsa65: Buffer.from(ml_dsa65.sign(mlDsa65, signer.mlDsaSecretKey)),
  };
}

/**
 * Whether BOTH signatures verify over `message` under `keys`. Ed25519 is checked first because it
 * is about twenty times cheaper, so a forged request costs the verifier as little as it can. Either
 * signature missing, of the wrong length, or wrong is a refusal; there is no "one of the two".
 */
export function verifyWithKeySet(
  message: KeySetMessage,
  signatures: Partial<KeySetSignatures> | null | undefined,
  keys: PeerPublicKeySet,
): boolean {
  const raw = publicKeySetBytes(keys);
  const ed = signatures?.ed25519;
  const pq = signatures?.mlDsa65;
  if (
    raw == null ||
    ed == null ||
    pq == null ||
    ed.length !== ED25519_SIGNATURE_BYTES ||
    pq.length !== ML_DSA_65_SIGNATURE_BYTES
  ) {
    return false;
  }

  try {
    const edKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw.ed25519]),
      format: 'der',
      type: 'spki',
    });
    const messages = messagesOf(message);
    if (!cryptoVerify(null, messages.ed25519, edKey, ed)) {
      return false;
    }

    return ml_dsa65.verify(pq, messages.mlDsa65, raw.mlDsa65);
  } catch {
    return false;
  }
}

/** A base64url signature of `bytes` length, decoded, or null. For signatures carried in JSON. */
export function decodeSignature(value: unknown, bytes: number): Buffer | null {
  return canonicalBase64url(value, bytes);
}

function messagesOf(message: KeySetMessage): { ed25519: Buffer; mlDsa65: Buffer } {
  return Buffer.isBuffer(message) ? { ed25519: message, mlDsa65: message } : message;
}

/** The DER prefixes that wrap a raw 32-byte Ed25519 seed (PKCS#8) or public key (SPKI). */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function publicKeySetBytes(keys: unknown): { ed25519: Buffer; mlDsa65: Buffer } | null {
  if (typeof keys !== 'object' || keys == null) {
    return null;
  }

  const { ed25519, mlDsa65 } = keys as Record<string, unknown>;
  const ed = canonicalBase64url(ed25519, ED25519_PUBLIC_KEY_BYTES);
  const pq = canonicalBase64url(mlDsa65, ML_DSA_65_PUBLIC_KEY_BYTES);
  if (ed == null || pq == null || isWeakEd25519PublicKey(ed) || !isEd25519CurvePoint(ed)) {
    return null;
  }

  return { ed25519: ed, mlDsa65: pq };
}

/**
 * `value` decoded from base64url, only if it is the ONE canonical spelling of exactly `bytes` bytes.
 * Node's decoder ignores stray characters and non-zero trailing bits, so two strings could decode to
 * one key and hash to two ids; re-encoding and comparing rules that out.
 */
function canonicalBase64url(value: unknown, bytes: number): Buffer | null {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value)) {
    return null;
  }

  const decoded = Buffer.from(value, 'base64url');

  return decoded.length === bytes && decoded.toString('base64url') === value ? decoded : null;
}
