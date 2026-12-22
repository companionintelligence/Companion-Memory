// PortalTokenService.test.ts mocks `jose` wholesale. Here jose is real and only the network is faked,
// so this checks the whole path an ML-DSA-65 Portal token takes (Companion Hub's
// docs/adr/004-post-quantum-login-tokens.md): the alg prefilter, jose's remote key set fetching a
// JWKS that lists both kinds of key, the ML-DSA check, and the claim checks. It also checks that an
// Ed25519 token still verifies once the JWKS lists an ML-DSA key beside its key.

jest.mock('@ci/configuration', () => {
  const actual = jest.requireActual('@ci/configuration').default;

  return {
    __esModule: true,
    default: {
      ...actual,
      auth: {
        ...actual.auth,
        portal: {
          enabled: true,
          issuer: 'https://hub.test',
          jwksUri: 'https://hub.test/api/auth/jwks',
          audience: 'ci-server',
        },
      },
    },
  };
});

import { exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';

import { mlDsaFromSeed } from '@ci/domains/identikey/crypto/mlDsa';

import { PortalTokenService } from '../services/PortalTokenService';

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

const portalKey = mlDsaFromSeed('ml-dsa-65', new Uint8Array(32).fill(1), { deterministic: true });
const strangerKey = mlDsaFromSeed('ml-dsa-65', new Uint8Array(32).fill(2), { deterministic: true });

function mlDsaToken(key: typeof portalKey, extra: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: 'ML-DSA-65', kid: 'pq-1' })}.${b64({
    iss: 'https://hub.test',
    aud: 'ci-server',
    sub: 'portal-sub-1',
    iat: now,
    exp: now + 3600,
    ...extra,
  })}`;

  return `${input}.${Buffer.from(key.sign(Buffer.from(input, 'ascii'))).toString('base64url')}`;
}

describe('PortalTokenService — ML-DSA-65 Portal tokens', () => {
  let edToken: string;
  let jwks: { keys: JWK[] };
  let fetchMock: jest.SpyInstance;
  let logger: { setContext: jest.Mock; debug: jest.Mock; warn: jest.Mock };
  let service: PortalTokenService;

  beforeAll(async () => {
    const ed = await generateKeyPair('EdDSA', { extractable: true });

    jwks = {
      keys: [
        { ...(await exportJWK(ed.publicKey)), kid: 'ed-1', alg: 'EdDSA', use: 'sig' },
        {
          kty: 'AKP',
          alg: 'ML-DSA-65',
          kid: 'pq-1',
          use: 'sig',
          pub: Buffer.from(portalKey.publicKey).toString('base64url'),
        } as JWK,
      ],
    };
    edToken = await new SignJWT({})
      .setProtectedHeader({ alg: 'EdDSA', kid: 'ed-1' })
      .setIssuer('https://hub.test')
      .setAudience('ci-server')
      .setSubject('portal-sub-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(ed.privateKey);
  });

  beforeEach(() => {
    // jose only ever touches `status` and `json()` on the response.
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve({ status: 200, json: async () => jwks } as Response));
    logger = { setContext: jest.fn(), debug: jest.fn(), warn: jest.fn() };
    service = new PortalTokenService(
      { findById: jest.fn() } as never,
      { findUserId: jest.fn(), bind: jest.fn(), listForUser: jest.fn() } as never,
      logger as never,
      {
        isRegistered: jest.fn(),
        isRegisteredBy: jest.fn(),
        requiresMlDsa: jest.fn(),
        requiresMlDsaAnywhere: jest.fn(),
      } as never,
      { mlDsaRequired: jest.fn().mockResolvedValue(false) } as never,
    );
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('verifies a token Portal signed with its ML-DSA-65 key', async () => {
    await expect(service.verifyClaims(mlDsaToken(portalKey))).resolves.toEqual({
      issuer: 'https://hub.test',
      subject: 'portal-sub-1',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still verifies an Ed25519 token when the JWKS also lists an ML-DSA key', async () => {
    await expect(service.verifyClaims(edToken)).resolves.toEqual({
      issuer: 'https://hub.test',
      subject: 'portal-sub-1',
    });
  });

  it('refuses an ML-DSA-65 token signed by any other key, and logs why', async () => {
    await expect(service.verifyClaims(mlDsaToken(strangerKey))).resolves.toBeNull();
    expect(logger.debug).toHaveBeenCalledWith(
      'Portal token rejected',
      expect.objectContaining({ code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' }),
    );
  });

  it('refuses an ML-DSA-65 token for another audience', async () => {
    await expect(service.verifyClaims(mlDsaToken(portalKey, { aud: 'ci-hub' }))).resolves.toBeNull();
    expect(logger.debug).toHaveBeenCalledWith(
      'Portal token rejected',
      expect.objectContaining({ code: 'ERR_JWT_CLAIM_VALIDATION_FAILED' }),
    );
  });

  it('refuses an Ed25519-signed token that claims the ML-DSA key', async () => {
    const [, payload, signature] = edToken.split('.');
    const relabelled = `${b64({ alg: 'ML-DSA-65', kid: 'pq-1' })}.${payload}.${signature}`;

    await expect(service.verifyClaims(relabelled)).resolves.toBeNull();
  });
});
