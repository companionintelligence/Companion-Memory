import { createHash } from 'node:crypto';

import {
  ML_DSA_65_SIGNATURE_BYTES,
  generateKeySet,
  isKeySetId,
  keySetHash,
  keySetId,
  readPublicKeySet,
  sameKeySet,
  signWithKeySet,
  signerFromSeeds,
  verifyWithKeySet,
} from './keySet';

describe('peer key sets', () => {
  const made = generateKeySet();
  const signer = signerFromSeeds(made.seeds)!;
  const message = Buffer.from('a message both keys sign', 'utf8');

  it('names a key set by ck1: and 43 base64url characters', () => {
    expect(made.keyId).toMatch(/^ck1:[A-Za-z0-9_-]{43}$/);
    expect(isKeySetId(made.keyId)).toBe(true);
    expect(keySetHash(made.keyId)).toHaveLength(43);
    expect(signer.keyid).toBe(made.keyId);
  });

  it('hashes the algorithm names and raw keys, length-prefixed, in a fixed order', () => {
    const hash = createHash('sha256');
    for (const part of [
      Buffer.from('ed25519'),
      Buffer.from(made.publicKeys.ed25519, 'base64url'),
      Buffer.from('ml-dsa-65'),
      Buffer.from(made.publicKeys.mlDsa65, 'base64url'),
    ]) {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(part.length);
      hash.update(length).update(part);
    }

    expect(keySetId(made.publicKeys)).toBe(`ck1:${hash.digest('base64url')}`);
  });

  it('rebuilds the same signer from the stored seeds', () => {
    const again = signerFromSeeds(made.seeds)!;
    expect(again.keyid).toBe(made.keyId);
    expect(sameKeySet(again.publicKeys, made.publicKeys)).toBe(true);
  });

  it('accepts a message only when both signatures verify', () => {
    const signatures = signWithKeySet(message, signer);
    expect(signatures.mlDsa65).toHaveLength(ML_DSA_65_SIGNATURE_BYTES);
    expect(verifyWithKeySet(message, signatures, made.publicKeys)).toBe(true);
  });

  it('refuses a message with either signature missing', () => {
    const signatures = signWithKeySet(message, signer);
    expect(verifyWithKeySet(message, { ed25519: signatures.ed25519 }, made.publicKeys)).toBe(false);
    expect(verifyWithKeySet(message, { mlDsa65: signatures.mlDsa65 }, made.publicKeys)).toBe(false);
    expect(verifyWithKeySet(message, null, made.publicKeys)).toBe(false);
  });

  it('refuses a message with either signature wrong', () => {
    const signatures = signWithKeySet(message, signer);
    const other = signWithKeySet(Buffer.from('another message'), signer);
    expect(verifyWithKeySet(message, { ...signatures, ed25519: other.ed25519 }, made.publicKeys)).toBe(false);
    expect(verifyWithKeySet(message, { ...signatures, mlDsa65: other.mlDsa65 }, made.publicKeys)).toBe(false);
  });

  it('refuses signatures from a different key set, even one sharing a key', () => {
    const stranger = signerFromSeeds(generateKeySet().seeds)!;
    const theirs = signWithKeySet(message, stranger);
    const mine = signWithKeySet(message, signer);
    expect(verifyWithKeySet(message, theirs, made.publicKeys)).toBe(false);
    // Half of each: the Ed25519 signature is mine, the ML-DSA one is not.
    expect(
      verifyWithKeySet(message, { ed25519: mine.ed25519, mlDsa65: theirs.mlDsa65 }, made.publicKeys),
    ).toBe(false);
  });

  it('reads only canonical public keys of the right sizes', () => {
    expect(readPublicKeySet(made.publicKeys)).toEqual(made.publicKeys);
    expect(readPublicKeySet({ ...made.publicKeys, mlDsa65: made.publicKeys.mlDsa65.slice(4) })).toBeNull();
    expect(readPublicKeySet({ ...made.publicKeys, ed25519: `${made.publicKeys.ed25519}=` })).toBeNull();
    expect(readPublicKeySet({ ed25519: made.publicKeys.ed25519 })).toBeNull();
    expect(readPublicKeySet('ck1:nope')).toBeNull();
  });

  it('refuses a weak Ed25519 key (the identity point) in a key set', () => {
    const identity = Buffer.alloc(32);
    identity[0] = 1;
    expect(readPublicKeySet({ ...made.publicKeys, ed25519: identity.toString('base64url') })).toBeNull();
    expect(keySetId({ ...made.publicKeys, ed25519: identity.toString('base64url') })).toBeNull();
  });

  it('refuses seeds that are not two 32-byte values', () => {
    expect(signerFromSeeds({ ed25519: made.seeds.ed25519 })).toBeNull();
    expect(signerFromSeeds({ ...made.seeds, mlDsa65: Buffer.alloc(31).toString('base64url') })).toBeNull();
    expect(signerFromSeeds(null)).toBeNull();
  });
});
