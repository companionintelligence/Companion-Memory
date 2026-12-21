import { newIdentityChallenge, signIdentityProof, verifyIdentityProof } from './identityProof';
import { generateKeySet, keySetId, signerFromSeeds } from './keySet';

function person() {
  return signerFromSeeds(generateKeySet().seeds)!;
}

const ENDPOINT = 'https://alice.example.com/api/agent/v1';

describe('identity proofs', () => {
  const alice = person();

  function proof(overrides: Partial<{ endpoint: string; challenge: string }> = {}) {
    const challenge = overrides.challenge ?? newIdentityChallenge();

    return {
      challenge,
      doc: signIdentityProof(alice, { endpoint: overrides.endpoint ?? ENDPOINT, challenge }),
    };
  }

  it('verifies a proof signed by both keys, over the endpoint, for the challenge, and returns the keys', () => {
    const { challenge, doc } = proof();

    expect(verifyIdentityProof(doc, { keyId: alice.keyid, endpoint: ENDPOINT, challenge })).toEqual(
      alice.publicKeys,
    );
  });

  it('reads a trailing slash on either side as the same endpoint', () => {
    const { challenge, doc } = proof({ endpoint: `${ENDPOINT}/` });

    expect(verifyIdentityProof(doc, { keyId: alice.keyid, endpoint: ENDPOINT, challenge })).not.toBeNull();
  });

  it('refuses a proof for another challenge: a replayed answer', () => {
    const { doc } = proof();

    expect(
      verifyIdentityProof(doc, { keyId: alice.keyid, endpoint: ENDPOINT, challenge: newIdentityChallenge() }),
    ).toBeNull();
  });

  it('refuses a proof naming another endpoint: someone else’s address paired with this key set', () => {
    const { challenge, doc } = proof({ endpoint: 'https://mallory.example.com/api/agent/v1' });

    expect(verifyIdentityProof(doc, { keyId: alice.keyid, endpoint: ENDPOINT, challenge })).toBeNull();
  });

  it('refuses a proof whose keys do not hash to the id the caller asked about', () => {
    // Mallory answers at Alice's address with her own, validly signed, proof,
    // relabelled with Alice's id.
    const mallory = person();
    const challenge = newIdentityChallenge();
    const forged = { ...signIdentityProof(mallory, { endpoint: ENDPOINT, challenge }), keyId: alice.keyid };

    expect(verifyIdentityProof(forged, { keyId: alice.keyid, endpoint: ENDPOINT, challenge })).toBeNull();
  });

  it('refuses a proof that carries Alice’s keys but is signed by someone else', () => {
    const mallory = person();
    const challenge = newIdentityChallenge();
    const signed = signIdentityProof(mallory, { endpoint: ENDPOINT, challenge });
    const forged = { ...signed, keyId: alice.keyid, keys: alice.publicKeys };

    expect(keySetId(forged.keys)).toBe(alice.keyid);
    expect(verifyIdentityProof(forged, { keyId: alice.keyid, endpoint: ENDPOINT, challenge })).toBeNull();
  });

  it('refuses a proof with either signature missing or swapped for another', () => {
    const { challenge, doc } = proof();
    const other = proof();
    const expected = { keyId: alice.keyid, endpoint: ENDPOINT, challenge };

    expect(
      verifyIdentityProof({ ...doc, signatures: { ed25519: doc.signatures.ed25519 } }, expected),
    ).toBeNull();
    expect(
      verifyIdentityProof({ ...doc, signatures: { mlDsa65: doc.signatures.mlDsa65 } }, expected),
    ).toBeNull();
    expect(
      verifyIdentityProof(
        { ...doc, signatures: { ...doc.signatures, ed25519: other.doc.signatures.ed25519 } },
        expected,
      ),
    ).toBeNull();
    expect(
      verifyIdentityProof(
        { ...doc, signatures: { ...doc.signatures, mlDsa65: other.doc.signatures.mlDsa65 } },
        expected,
      ),
    ).toBeNull();
  });

  it('refuses a document whose endpoint was edited after signing', () => {
    const { challenge, doc } = proof();
    const edited = { ...doc, endpoint: 'https://alice.example.com/other/agent/v1' };

    expect(
      verifyIdentityProof(edited, {
        keyId: alice.keyid,
        endpoint: 'https://alice.example.com/other/agent/v1',
        challenge,
      }),
    ).toBeNull();
  });

  it('refuses a version 1 proof, signed by an Ed25519 key alone', () => {
    const { challenge, doc } = proof();
    const v1 = {
      v: 1,
      didKey: 'did:key:z6Mk',
      endpoint: ENDPOINT,
      challenge,
      signature: doc.signatures.ed25519,
    };

    expect(verifyIdentityProof(v1, { keyId: alice.keyid, endpoint: ENDPOINT, challenge })).toBeNull();
  });

  it.each([null, 'x', {}, { v: 2 }])('refuses %j', (raw) => {
    expect(
      verifyIdentityProof(raw, { keyId: alice.keyid, endpoint: ENDPOINT, challenge: newIdentityChallenge() }),
    ).toBeNull();
  });
});
