import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

import type { JSONWebKeySet, JWK } from 'jose';

import { mlDsaFromSeed } from '@ci/domains/identikey/crypto/mlDsa';

import { PORTAL_ML_DSA_ALG, type PortalKeySource, verifyPortalMlDsaJwt } from './portalMlDsa';

const ISSUER = 'https://hub.test';

/** A token made by Portal's own signer; its `source` says how. */
const portalVector = JSON.parse(
  readFileSync(resolvePath(__dirname, 'testdata/portal-ml-dsa-65-token.json'), 'utf8'),
) as { kid: string; token: string };
const OPTIONS = { issuer: ISSUER, audience: ['ci-server'] };

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

const seed = (byte: number) => new Uint8Array(32).fill(byte);
const portalKey = mlDsaFromSeed('ml-dsa-65', seed(1), { deterministic: true });
const otherKey = mlDsaFromSeed('ml-dsa-65', seed(2), { deterministic: true });

const jwk = (key: { publicKey: Uint8Array }, extra: Partial<JWK> = {}): JWK =>
  ({
    kty: 'AKP',
    alg: PORTAL_ML_DSA_ALG,
    kid: 'pq-1',
    pub: Buffer.from(key.publicKey).toString('base64url'),
    ...extra,
  }) as JWK;

const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: 'ci-server',
  sub: 'portal-sub-1',
  iat: now(),
  exp: now() + 3600,
  ...extra,
});

function sign(
  payload: Record<string, unknown>,
  { key = portalKey, header = { alg: PORTAL_ML_DSA_ALG, kid: 'pq-1' } as Record<string, unknown> } = {},
): string {
  const input = `${b64(header)}.${b64(payload)}`;

  return `${input}.${Buffer.from(key.sign(Buffer.from(input, 'ascii'))).toString('base64url')}`;
}

/** A key source like jose's remote set: `sets` are what each successive reload fetches. */
function source(sets: JSONWebKeySet[], { fresh = true, coolingDown = false } = {}) {
  let current: JSONWebKeySet | undefined = sets[0];
  let next = 1;
  const reload = jest.fn(async () => {
    current = sets[Math.min(next, sets.length - 1)];
    next += 1;
  });

  return {
    jwks: () => current,
    reload,
    fresh,
    coolingDown,
  } satisfies PortalKeySource;
}

const keySet = (...keys: JWK[]): JSONWebKeySet => ({ keys });

describe('verifyPortalMlDsaJwt', () => {
  it('returns the claims of a token Portal signed', async () => {
    const payload = await verifyPortalMlDsaJwt(sign(claims()), source([keySet(jwk(portalKey))]), OPTIONS);

    expect(payload).toMatchObject({ iss: ISSUER, sub: 'portal-sub-1', aud: 'ci-server' });
  });

  it('finds the key among the Ed25519 keys Portal also lists', async () => {
    const ed25519 = { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', kid: 'ed-1', x: 'A'.repeat(43) } as JWK;

    await expect(
      verifyPortalMlDsaJwt(sign(claims()), source([keySet(ed25519, jwk(portalKey))]), OPTIONS),
    ).resolves.toMatchObject({ sub: 'portal-sub-1' });
  });

  it('accepts a token addressed to this appliance as a second audience', async () => {
    const token = sign(claims({ aud: ['ci-server', 'urn:ci:device:sh-1'] }));

    await expect(
      verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), {
        issuer: ISSUER,
        audience: ['urn:ci:device:sh-1'],
      }),
    ).resolves.toMatchObject({ sub: 'portal-sub-1' });
  });

  it('verifies a token made by Portal’s own signer (testdata/portal-ml-dsa-65-token.json)', async () => {
    const keys = source([keySet(jwk(portalKey, { kid: portalVector.kid }))]);

    await expect(
      verifyPortalMlDsaJwt(portalVector.token, keys, { issuer: ISSUER, audience: ['ci-server'] }),
    ).resolves.toMatchObject({ sub: 'portal-sub-1', ci_appliance_binding: 2 });
  });

  describe('the signature', () => {
    it('refuses a changed payload', async () => {
      const [header, , signature] = sign(claims()).split('.');
      const forged = `${header}.${b64(claims({ sub: 'someone-else' }))}.${signature}`;

      await expect(
        verifyPortalMlDsaJwt(forged, source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      });
    });

    it('refuses a token signed by a key Portal does not list, under a listed kid', async () => {
      await expect(
        verifyPortalMlDsaJwt(sign(claims(), { key: otherKey }), source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({ code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' });
    });

    it('refuses a truncated signature', async () => {
      const token = sign(claims());

      await expect(
        verifyPortalMlDsaJwt(token.slice(0, -10), source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({ code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' });
    });

    it('refuses a signature that is not base64url', async () => {
      const [header, payload] = sign(claims()).split('.');

      await expect(
        verifyPortalMlDsaJwt(
          `${header}.${payload}.not+base64/url=`,
          source([keySet(jwk(portalKey))]),
          OPTIONS,
        ),
      ).rejects.toMatchObject({ code: 'ERR_JWS_INVALID' });
    });
  });

  describe('the header', () => {
    it.each(['EdDSA', 'ML-DSA-44', 'ML-DSA-87', 'none'])('refuses alg %s', async (alg) => {
      const token = sign(claims(), { header: { alg, kid: 'pq-1' } });

      await expect(
        verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({
        code: 'ERR_JOSE_ALG_NOT_ALLOWED',
      });
    });

    it.each([
      ['crit', { crit: ['exp'], exp: 1 }],
      ['b64', { b64: false }],
      ['a kid that is not a string', { kid: 7 }],
    ])('refuses %s', async (_name, extra) => {
      const token = sign(claims(), { header: { alg: PORTAL_ML_DSA_ALG, kid: 'pq-1', ...extra } });

      await expect(
        verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({
        code: 'ERR_JWS_INVALID',
      });
    });

    it('refuses a token that is not three parts', async () => {
      await expect(
        verifyPortalMlDsaJwt('a.b', source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({
        code: 'ERR_JWS_INVALID',
      });
    });
  });

  describe('choosing the key', () => {
    it.each([
      ['an ML-DSA-44 key', { alg: 'ML-DSA-44' }],
      ['an encryption key', { use: 'enc' }],
      ['a key not for verifying', { key_ops: ['sign'] }],
      ['another kid', { kid: 'pq-2' }],
    ])('does not use %s', async (_name, extra) => {
      await expect(
        verifyPortalMlDsaJwt(
          sign(claims()),
          source([keySet(jwk(portalKey, extra as Partial<JWK>))]),
          OPTIONS,
        ),
      ).rejects.toMatchObject({ code: 'ERR_JWKS_NO_MATCHING_KEY' });
    });

    it('fetches the key set again for an unknown kid, and uses the new key', async () => {
      const keys = source([keySet(), keySet(jwk(portalKey))]);

      await expect(verifyPortalMlDsaJwt(sign(claims()), keys, OPTIONS)).resolves.toMatchObject({
        sub: 'portal-sub-1',
      });
      expect(keys.reload).toHaveBeenCalledTimes(1);
    });

    it('does not fetch again for an unknown kid while cooling down', async () => {
      const keys = source([keySet(), keySet(jwk(portalKey))], { coolingDown: true });

      await expect(verifyPortalMlDsaJwt(sign(claims()), keys, OPTIONS)).rejects.toMatchObject({
        code: 'ERR_JWKS_NO_MATCHING_KEY',
      });
      expect(keys.reload).not.toHaveBeenCalled();
    });

    it('refreshes a stale key set before using it', async () => {
      const keys = source([keySet(jwk(otherKey)), keySet(jwk(portalKey))], { fresh: false });

      await expect(verifyPortalMlDsaJwt(sign(claims()), keys, OPTIONS)).resolves.toMatchObject({
        sub: 'portal-sub-1',
      });
      expect(keys.reload).toHaveBeenCalledTimes(1);
    });

    it('refuses when two keys match, as jose does', async () => {
      await expect(
        verifyPortalMlDsaJwt(sign(claims()), source([keySet(jwk(portalKey), jwk(otherKey))]), OPTIONS),
      ).rejects.toMatchObject({ code: 'ERR_JWKS_MULTIPLE_MATCHING_KEYS' });
    });
  });

  describe('the claims, checked as jwtVerify checks them', () => {
    it('refuses an expired token', async () => {
      const token = sign(claims({ iat: now() - 7200, exp: now() - 3600 }));

      await expect(
        verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({
        code: 'ERR_JWT_EXPIRED',
      });
    });

    it('refuses a token not yet valid', async () => {
      const token = sign(claims({ nbf: now() + 3600 }));

      await expect(
        verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS),
      ).rejects.toMatchObject({
        code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
      });
    });

    it.each([
      ['another issuer', { iss: 'https://elsewhere.test' }],
      ['another audience', { aud: 'ci-hub' }],
      ['another appliance', { aud: ['ci-server', 'urn:ci:device:sh-2'] }],
    ])('refuses %s', async (_name, extra) => {
      const token = sign(claims(extra));

      await expect(
        verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), {
          issuer: ISSUER,
          audience: _name === 'another appliance' ? ['urn:ci:device:sh-1'] : ['ci-server'],
        }),
      ).rejects.toMatchObject({ code: 'ERR_JWT_CLAIM_VALIDATION_FAILED' });
    });
  });
});
