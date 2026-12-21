import { generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';

import { base58btcEncode, didKeyIdFor } from './didKeyId';
import {
  BODY_COMPONENT,
  SignatureFormatError,
  buildSignatureBase,
  contentDigest,
  coversRequiredComponents,
  formatSignatureParams,
  jwkThumbprint,
  parseKeySetSignature,
  publicKeyFromJwk,
  verifyContentDigest,
  type SignatureParams,
} from './httpSignature';
import {
  type PeerKeySetSigner,
  generateKeySet,
  signWithKeySet,
  signerFromSeeds,
  verifyWithKeySet,
} from './keySet';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');

  return { privateKey, publicKey, jwk: publicKey.export({ format: 'jwk' }) as Record<string, unknown> };
}

const BODY = JSON.stringify({ askId: 'abc12345', prompt: 'do you know David Miller' });
const TARGET = 'https://peer.example/agent/v1/ask';
const KEY_SET = signerFromSeeds(generateKeySet().seeds)!;

function params(overrides: Partial<SignatureParams> = {}): SignatureParams {
  return {
    components: ['@method', '@target-uri', BODY_COMPONENT],
    created: 1_800_000_000,
    expires: 1_800_000_060,
    keyid: KEY_SET.keyid,
    alg: 'ed25519',
    nonce: 'n'.repeat(22),
    ...overrides,
  };
}

/** The base one member of a request signs. */
function baseFor(rawParams: string, request: { method?: string; targetUri?: string; body?: string } = {}) {
  const p = params();

  return Buffer.from(
    buildSignatureBase({
      components: p.components,
      method: request.method ?? 'POST',
      targetUri: request.targetUri ?? TARGET,
      contentDigestHeader: contentDigest(request.body ?? BODY),
      rawParams,
    }),
    'utf8',
  );
}

/** The header pair a well-behaved peer sends: sig-ed and sig-pq over the same request. */
function sign(signer: PeerKeySetSigner = KEY_SET, overrides: Partial<SignatureParams> = {}) {
  const ed = formatSignatureParams(params({ keyid: signer.keyid, ...overrides, alg: 'ed25519' }));
  const pq = formatSignatureParams(params({ keyid: signer.keyid, ...overrides, alg: 'ml-dsa-65' }));
  const bases = { ed25519: baseFor(ed), mlDsa65: baseFor(pq) };
  const signatures = signWithKeySet(bases, signer);

  return {
    signatureInput: `sig-ed=${ed}, sig-pq=${pq}`,
    signature: `sig-ed=:${signatures.ed25519.toString('base64')}:, sig-pq=:${signatures.mlDsa65.toString('base64')}:`,
    ed,
    pq,
    bases,
  };
}

/** A two-member input whose params are `raw` for both, with placeholder signatures. */
function pairInput(raw: (alg: string) => string) {
  return {
    input: `sig-ed=${raw('ed25519')}, sig-pq=${raw('ml-dsa-65')}`,
    sig: 'sig-ed=:AAAA:, sig-pq=:AAAA:',
  };
}

describe('contentDigest / verifyContentDigest', () => {
  it('round-trips a body', () => {
    expect(verifyContentDigest(contentDigest(BODY), BODY)).toBe(true);
  });

  it('is RFC 9530 shaped', () => {
    expect(contentDigest('hello')).toMatch(/^sha-256=:[A-Za-z0-9+/]+=*:$/);
  });

  it('fails when a single byte of the body changed', () => {
    expect(verifyContentDigest(contentDigest(BODY), `${BODY} `)).toBe(false);
  });

  it('fails on an absent header rather than passing', () => {
    expect(verifyContentDigest(undefined, BODY)).toBe(false);
    expect(verifyContentDigest('', BODY)).toBe(false);
  });

  it('refuses a digest that names a different algorithm', () => {
    // The sender does not get to pick the hash: a `sha-512=` header must fail
    // against a sha-256 expectation, not be accepted on its own terms.
    const sha512 = contentDigest(BODY).replace('sha-256', 'sha-512');
    expect(verifyContentDigest(sha512, BODY)).toBe(false);
  });
});

describe('parseKeySetSignature', () => {
  it('parses a well-formed pair', () => {
    const { signatureInput, signature } = sign();
    const parsed = parseKeySetSignature(signatureInput, signature);

    expect(parsed.params.components).toEqual(['@method', '@target-uri', 'content-digest']);
    expect(parsed.params.keyid).toBe(KEY_SET.keyid);
    expect(parsed.params.created).toBe(1_800_000_000);
    expect(parsed.params.expires).toBe(1_800_000_060);
    expect(parsed.ed25519.label).toBe('sig-ed');
    expect(parsed.ed25519.params.alg).toBe('ed25519');
    expect(parsed.mlDsa65.label).toBe('sig-pq');
    expect(parsed.mlDsa65.params.alg).toBe('ml-dsa-65');
  });

  it("preserves each member's raw parameter string byte for byte", () => {
    const { signatureInput, signature, ed, pq } = sign();
    const parsed = parseKeySetSignature(signatureInput, signature);

    // Re-serializing instead of preserving would break every honest signature
    // whose parameter order differs from ours.
    expect(parsed.ed25519.rawParams).toBe(ed);
    expect(parsed.mlDsa65.rawParams).toBe(pq);
  });

  it('accepts the members in either order', () => {
    const { ed, pq, signature } = sign();
    const [edSig, pqSig] = signature.split(', ');

    expect(() => parseKeySetSignature(`sig-pq=${pq}, sig-ed=${ed}`, `${pqSig}, ${edSig}`)).not.toThrow();
  });

  it.each([
    ['missing both', undefined, undefined],
    ['missing Signature', 'sig-ed=("@method");created=1;expires=2', undefined],
    ['unparseable input', 'not-a-signature-input', 'sig-ed=:AAAA:'],
    [
      'unquoted components',
      'sig-ed=(@method);created=1;expires=2;keyid="x";alg="ed25519";nonce="n"',
      'sig-ed=:AAAA:',
    ],
  ])('rejects %s', (_name, input, sig) => {
    expect(() => parseKeySetSignature(input, sig)).toThrow(SignatureFormatError);
  });

  it('refuses a request with only sig-ed, or only sig-pq', () => {
    const { ed, pq, signature } = sign();
    const [edSig, pqSig] = signature.split(', ');

    expect(() => parseKeySetSignature(`sig-ed=${ed}`, edSig)).toThrow(/both sig-ed and sig-pq/);
    expect(() => parseKeySetSignature(`sig-pq=${pq}`, pqSig)).toThrow(/both sig-ed and sig-pq/);
  });

  it('refuses a Signature member with no matching Signature-Input member, and the reverse', () => {
    const { signatureInput, signature, ed } = sign();
    const [edSig] = signature.split(', ');

    expect(() => parseKeySetSignature(signatureInput, edSig)).toThrow(SignatureFormatError);
    expect(() => parseKeySetSignature(`sig-ed=${ed}`, signature)).toThrow(SignatureFormatError);
  });

  it('refuses a third member beside the two', () => {
    const { signatureInput, signature, ed } = sign();

    expect(() =>
      parseKeySetSignature(`${signatureInput}, extra=${ed}`, `${signature}, extra=:AAAA:`),
    ).toThrow(/unexpected signature label/);
  });

  it('refuses the single `ci` label used before key sets', () => {
    const { ed, signature } = sign();
    const edSig = signature.split(', ')[0].replace(/^sig-ed=/, 'ci=');

    expect(() => parseKeySetSignature(`ci=${ed}`, edSig)).toThrow(/unexpected signature label/);
  });

  it('refuses a repeated label', () => {
    const { ed, signature } = sign();
    const [edSig] = signature.split(', ');

    expect(() => parseKeySetSignature(`sig-ed=${ed}, sig-ed=${ed}`, `${edSig}, ${edSig}`)).toThrow(
      /duplicate label/,
    );
  });

  it("refuses a label carrying the other label's algorithm", () => {
    const { input, sig } = pairInput((alg) =>
      formatSignatureParams(params({ alg: alg === 'ed25519' ? 'ml-dsa-65' : 'ed25519' })),
    );

    expect(() => parseKeySetSignature(input, sig)).toThrow(/must carry alg/);
  });

  it('refuses an algorithm other than ed25519 and ml-dsa-65', () => {
    const { input, sig } = pairInput((alg) =>
      formatSignatureParams(params({ alg: alg === 'ed25519' ? 'rsa-pss-sha512' : alg })),
    );

    expect(() => parseKeySetSignature(input, sig)).toThrow(/must carry alg/);
  });

  it.each([
    ['nonce', { nonce: 'z'.repeat(22) }],
    ['created', { created: 1_799_999_999 }],
    ['expires', { expires: 1_800_000_059 }],
    ['keyid', { keyid: signerFromSeeds(generateKeySet().seeds)!.keyid }],
    ['components', { components: ['@method', '@target-uri'] }],
  ])('refuses members whose %s differ', (_name, change) => {
    const ed = formatSignatureParams(params({ alg: 'ed25519' }));
    const pq = formatSignatureParams(params({ ...change, alg: 'ml-dsa-65' }));

    expect(() => parseKeySetSignature(`sig-ed=${ed}, sig-pq=${pq}`, 'sig-ed=:AAAA:, sig-pq=:AAAA:')).toThrow(
      /parameters differ/,
    );
  });

  it('requires a nonce — the validity window alone is not a replay defence', () => {
    const { input, sig } = pairInput((alg) =>
      formatSignatureParams(params({ alg })).replace(/;nonce="[^"]*"/, ''),
    );

    expect(() => parseKeySetSignature(input, sig)).toThrow(/nonce/);
  });

  it('rejects a window that ends before it starts', () => {
    const { input, sig } = pairInput((alg) =>
      formatSignatureParams(params({ alg, created: 1_800_000_060, expires: 1_800_000_000 })),
    );

    expect(() => parseKeySetSignature(input, sig)).toThrow(/expires must be after created/);
  });

  it('rejects a duplicated covered component', () => {
    const { input, sig } = pairInput((alg) =>
      formatSignatureParams(params({ alg, components: ['@method', '@method'] })),
    );

    expect(() => parseKeySetSignature(input, sig)).toThrow(/duplicate covered component/);
  });

  it('rejects an unrecognized parameter rather than skipping it', () => {
    // Anchored parsing: a parameter we do not understand is a refusal. A
    // permissive parser here accepts signatures that cover less than they look
    // like they cover.
    const { input, sig } = pairInput((alg) => `${formatSignatureParams(params({ alg }))};tag="whatever"`);

    expect(() => parseKeySetSignature(input, sig)).toThrow(SignatureFormatError);
  });

  it('rejects a duplicated parameter', () => {
    const { input, sig } = pairInput((alg) => `${formatSignatureParams(params({ alg }))};created=999`);

    expect(() => parseKeySetSignature(input, sig)).toThrow(SignatureFormatError);
  });
});

/**
 * Only a key set's `ck1:` id names a signer now. Every keyid that names an Ed25519 key alone, which
 * this profile accepted before key sets (a JWK thumbprint, `did:key`, `did:keri:D<x>`), is refused by
 * the parser, as are the DID forms it never accepted.
 */
describe('parseKeySetSignature — keyids other than ck1:', () => {
  const did = didKeyIdFor(keypair().jwk) as string;

  it.each([
    ['a did:key', () => did],
    ['a did:keri:D<x>', () => `did:keri:D${keypair().jwk.x as string}`],
    ['a JWK thumbprint', () => jwkThumbprint(keypair().jwk)],
    ['a DID URL with the key as fragment', () => `${did}#${did.slice('did:key:'.length)}`],
    ['an X25519 did:key', () => 'did:key:z6LSbysY2xFMRpGMhb7tFTLMpeuPRaqaWM1yECx2AtzE3KCc'],
    [
      'a did:key nobody can hold (the identity point)',
      () =>
        `did:key:z${base58btcEncode(Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from('01'.padEnd(64, '0'), 'hex')]))}`,
    ],
    ['did:web', () => 'did:web:local.pub'],
    ['a ck1: id that is too short', () => KEY_SET.keyid.slice(0, -1)],
    ['a ck1: id in upper case', () => KEY_SET.keyid.replace('ck1:', 'CK1:')],
  ])('refuses %s as a keyid', (_name, make) => {
    const { input, sig } = pairInput((alg) => formatSignatureParams(params({ alg, keyid: make() })));

    expect(() => parseKeySetSignature(input, sig)).toThrow(/bad keyid/);
  });
});

describe('buildSignatureBase', () => {
  it('emits one line per component and ends with @signature-params, no trailing newline', () => {
    const rawParams = formatSignatureParams(params());
    const base = buildSignatureBase({
      components: ['@method', '@target-uri', BODY_COMPONENT],
      method: 'post',
      targetUri: TARGET,
      contentDigestHeader: contentDigest(BODY),
      rawParams,
    });

    const lines = base.split('\n');
    expect(lines[0]).toBe('"@method": POST');
    expect(lines[1]).toBe(`"@target-uri": ${TARGET}`);
    expect(lines[2]).toBe(`"content-digest": ${contentDigest(BODY)}`);
    expect(lines[3]).toBe(`"@signature-params": ${rawParams}`);
    expect(base.endsWith('\n')).toBe(false);
  });

  it('refuses to build a base for an unknown covered component', () => {
    expect(() =>
      buildSignatureBase({
        components: ['@method', 'x-something'],
        method: 'POST',
        targetUri: TARGET,
        rawParams: 'x',
      }),
    ).toThrow(/unsupported covered component/);
  });

  it('refuses when content-digest is covered but the header is absent', () => {
    expect(() =>
      buildSignatureBase({
        components: [BODY_COMPONENT],
        method: 'POST',
        targetUri: TARGET,
        rawParams: 'x',
      }),
    ).toThrow(/content-digest is covered but absent/);
  });
});

describe('coversRequiredComponents', () => {
  it('requires method and target on every request', () => {
    expect(coversRequiredComponents(['@method'], false)).toBe(false);
    expect(coversRequiredComponents(['@target-uri'], false)).toBe(false);
    expect(coversRequiredComponents(['@method', '@target-uri'], false)).toBe(true);
  });

  it('additionally requires content-digest when the request HAS a body', () => {
    // Derived from the request, never from the signature — otherwise a sender
    // drops the body binding simply by declining to cover it.
    expect(coversRequiredComponents(['@method', '@target-uri'], true)).toBe(false);
    expect(coversRequiredComponents(['@method', '@target-uri', BODY_COMPONENT], true)).toBe(true);
  });
});

describe('end-to-end sign and verify', () => {
  it('verifies both signatures the same key set produced', () => {
    const { signatureInput, signature, bases } = sign();
    const parsed = parseKeySetSignature(signatureInput, signature);

    expect(
      verifyWithKeySet(
        bases,
        { ed25519: parsed.ed25519.signature, mlDsa65: parsed.mlDsa65.signature },
        KEY_SET.publicKeys,
      ),
    ).toBe(true);
  });

  it('refuses signatures from a DIFFERENT key set', () => {
    const mallory = signerFromSeeds(generateKeySet().seeds)!;
    const { signatureInput, signature, bases } = sign(mallory);
    const parsed = parseKeySetSignature(signatureInput, signature);

    expect(
      verifyWithKeySet(
        bases,
        { ed25519: parsed.ed25519.signature, mlDsa65: parsed.mlDsa65.signature },
        KEY_SET.publicKeys,
      ),
    ).toBe(false);
  });

  it('refuses when the BODY was rewritten in flight', () => {
    const { signatureInput, signature, ed, pq } = sign();
    const parsed = parseKeySetSignature(signatureInput, signature);
    const other = JSON.stringify({ askId: 'abc12345', prompt: 'something else' });

    // A proxy swaps the question. The digest line changes, so both bases change.
    expect(
      verifyWithKeySet(
        { ed25519: baseFor(ed, { body: other }), mlDsa65: baseFor(pq, { body: other }) },
        { ed25519: parsed.ed25519.signature, mlDsa65: parsed.mlDsa65.signature },
        KEY_SET.publicKeys,
      ),
    ).toBe(false);
  });

  it('refuses when the same signatures are replayed onto a different ROUTE', () => {
    const { signatureInput, signature, ed, pq } = sign();
    const parsed = parseKeySetSignature(signatureInput, signature);
    const route = { method: 'GET', targetUri: 'https://peer.example/agent/v1/ask/abc12345' };

    // The collect route is a different authorization from the ask route, and
    // `@method`/`@target-uri` are what keep them from sharing one signature.
    expect(
      verifyWithKeySet(
        { ed25519: baseFor(ed, route), mlDsa65: baseFor(pq, route) },
        { ed25519: parsed.ed25519.signature, mlDsa65: parsed.mlDsa65.signature },
        KEY_SET.publicKeys,
      ),
    ).toBe(false);
  });

  it("refuses each signature over the other member's base, whose alg differs", () => {
    const { signatureInput, signature, bases } = sign();
    const parsed = parseKeySetSignature(signatureInput, signature);

    expect(
      verifyWithKeySet(
        { ed25519: bases.mlDsa65, mlDsa65: bases.ed25519 },
        { ed25519: parsed.ed25519.signature, mlDsa65: parsed.mlDsa65.signature },
        KEY_SET.publicKeys,
      ),
    ).toBe(false);
  });
});

describe('jwkThumbprint', () => {
  it('is stable and base64url', () => {
    const { jwk } = keypair();
    const first = jwkThumbprint(jwk);

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(jwkThumbprint({ ...jwk })).toBe(first);
  });

  it('ignores member order — the canonical form is what is hashed', () => {
    const { jwk } = keypair();
    const reordered = { x: jwk.x, kty: jwk.kty, crv: jwk.crv, use: 'sig', kid: 'ignored' };

    expect(jwkThumbprint(reordered)).toBe(jwkThumbprint(jwk));
  });

  it('distinguishes two keys', () => {
    expect(jwkThumbprint(keypair().jwk)).not.toBe(jwkThumbprint(keypair().jwk));
  });

  it('refuses anything that is not an Ed25519 public JWK', () => {
    expect(() => jwkThumbprint({ kty: 'RSA', n: 'x', e: 'AQAB' })).toThrow(SignatureFormatError);
    expect(() => jwkThumbprint({ kty: 'OKP', crv: 'X25519', x: 'abc' })).toThrow(SignatureFormatError);
    expect(() => jwkThumbprint({ kty: 'OKP', crv: 'Ed25519' })).toThrow(SignatureFormatError);
  });
});

describe('publicKeyFromJwk', () => {
  it('builds a usable verifying key', () => {
    const { privateKey, jwk } = keypair();
    const key = publicKeyFromJwk(jwk);
    const base = 'anything';

    expect(key).not.toBeNull();
    expect(cryptoVerify(null, Buffer.from(base), key!, cryptoSign(null, Buffer.from(base), privateKey))).toBe(
      true,
    );
  });

  it('REFUSES a JWK carrying a private component', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const privateJwk = privateKey.export({ format: 'jwk' });

    // A peer link must never hold a private key, so one is rejected at the door
    // rather than quietly stripped down to its public half.
    expect(privateJwk).toHaveProperty('d');
    expect(publicKeyFromJwk(privateJwk)).toBeNull();
  });

  it('returns null for junk rather than throwing', () => {
    expect(publicKeyFromJwk(null)).toBeNull();
    expect(publicKeyFromJwk({ kty: 'RSA' })).toBeNull();
    expect(publicKeyFromJwk('nope')).toBeNull();
  });
});
