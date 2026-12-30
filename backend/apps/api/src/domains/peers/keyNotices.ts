import {
  ED25519_SIGNATURE_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  type PeerKeySetSigner,
  type PeerPublicKeySet,
  decodeSignature,
  isKeySetId,
  keySetId,
  readPublicKeySet,
  signWithKeySet,
  verifyWithKeySet,
} from './keySet';

/** Where the notices are posted, under the peer's `/agent/v1`. */
export const KEY_ROTATION_PATH = '/key-rotation';
export const UNLINK_PATH = '/unlink';

/**
 * The two notices one box sends another about a link: "I have a new key set"
 * and "I ended our link". Each names its RECIPIENT, the person on the other box
 * the link is with (their `ck1:` id, which the sender's link records), so a box
 * with several people on it changes only that person's link.
 *
 * Each also carries the SENDER's public keys (`oldKeys`, `keys`). The request is
 * signed by the sender's key set, and a `ck1:` id does not spell out its keys,
 * so the receiver needs them to check the signature before it has looked up any
 * link. They are trusted only because they hash to the signature's `keyid`
 * (`PeerExchangeController.signedBy`), and the notice is applied only to a link
 * that names that same id.
 *
 * Version 1 named `did:key`s and was signed by one Ed25519 key. It is no longer
 * made or accepted.
 */

const ROTATION_DOMAIN = 'companion-memory key rotation v2\n';

export interface KeyRotationNotice {
  v: 2;
  oldKeyId: string;
  /** The key set the request is signed by, which hashes to `oldKeyId`. */
  oldKeys: PeerPublicKeySet;
  newKeyId: string;
  newKeys: PeerPublicKeySet;
  recipient: string;
  /** base64url signatures by the NEW key set over {@link rotationMessage}: the sender holds both keys. */
  proof: { ed25519: string; mlDsa65: string };
}

export interface UnlinkNotice {
  v: 2;
  /** The key set the request is signed by. */
  keys: PeerPublicKeySet;
  recipient: string;
}

function rotationMessage(oldKeyId: string, newKeyId: string): Buffer {
  return Buffer.from(`${ROTATION_DOMAIN}${oldKeyId}\n${newKeyId}`, 'utf8');
}

/**
 * The rotation notice. The REQUEST carrying it is signed by the old key set (the
 * one the recipient's link names); the proof inside is signed by the new one, so
 * the link is never moved to a key set its holder cannot sign with. This is how
 * a link moves from one key set to the next without re-linking (ADR 005,
 * decision 4).
 */
export function rotationNotice(fields: {
  previous: { keyId: string; publicKeys: PeerPublicKeySet };
  current: PeerKeySetSigner;
  recipient: string;
}): KeyRotationNotice {
  const proof = signWithKeySet(rotationMessage(fields.previous.keyId, fields.current.keyid), fields.current);

  return {
    v: 2,
    oldKeyId: fields.previous.keyId,
    oldKeys: fields.previous.publicKeys,
    newKeyId: fields.current.keyid,
    newKeys: fields.current.publicKeys,
    recipient: fields.recipient,
    proof: { ed25519: proof.ed25519.toString('base64url'), mlDsa65: proof.mlDsa65.toString('base64url') },
  };
}

/**
 * A rotation notice, or null unless it is well formed, both key sets hash to
 * their ids, and BOTH proof signatures by the new key set verify. Whether the
 * request carrying it was signed by the old key set is the controller's check.
 */
export function readRotationNotice(raw: unknown): KeyRotationNotice | null {
  if (typeof raw !== 'object' || raw == null) {
    return null;
  }

  const notice = raw as Partial<KeyRotationNotice>;
  if (
    notice.v !== 2 ||
    !isKeySetId(notice.oldKeyId) ||
    !isKeySetId(notice.newKeyId) ||
    !isKeySetId(notice.recipient) ||
    notice.oldKeyId === notice.newKeyId ||
    typeof notice.proof !== 'object' ||
    notice.proof == null
  ) {
    return null;
  }

  const oldKeys = readPublicKeySet(notice.oldKeys);
  const newKeys = readPublicKeySet(notice.newKeys);
  if (
    oldKeys == null ||
    newKeys == null ||
    keySetId(oldKeys) !== notice.oldKeyId ||
    keySetId(newKeys) !== notice.newKeyId
  ) {
    return null;
  }

  const ed25519 = decodeSignature(notice.proof.ed25519, ED25519_SIGNATURE_BYTES);
  const mlDsa65 = decodeSignature(notice.proof.mlDsa65, ML_DSA_65_SIGNATURE_BYTES);
  if (
    ed25519 == null ||
    mlDsa65 == null ||
    !verifyWithKeySet(rotationMessage(notice.oldKeyId, notice.newKeyId), { ed25519, mlDsa65 }, newKeys)
  ) {
    return null;
  }

  return {
    v: 2,
    oldKeyId: notice.oldKeyId,
    oldKeys,
    newKeyId: notice.newKeyId,
    newKeys,
    recipient: notice.recipient,
    proof: notice.proof as KeyRotationNotice['proof'],
  };
}

export function readUnlinkNotice(raw: unknown): UnlinkNotice | null {
  if (typeof raw !== 'object' || raw == null) {
    return null;
  }

  const notice = raw as Partial<UnlinkNotice>;
  const keys = readPublicKeySet(notice.keys);

  return notice.v === 2 && keys != null && isKeySetId(notice.recipient)
    ? { v: 2, keys, recipient: notice.recipient }
    : null;
}
