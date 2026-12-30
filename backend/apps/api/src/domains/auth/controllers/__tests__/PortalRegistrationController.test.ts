import { type INestApplication, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { RequestContextMiddleware } from '@ci/common/context';
import { PORTAL_TOKEN_VERIFIER } from '@ci/common/guards/PortalTokenVerifier';
import config from '@ci/configuration';
import { UserService } from '@ci/domains/user';

import { ApiKeyService } from '../../services/ApiKeyService';
import { ApiKeyStrategy } from '../../services/ApiKeyStrategy';
import { AuthService } from '../../services/AuthService';
import { JwtStrategy } from '../../services/JwtStrategy';
import { PortalRegistrationService } from '../../services/PortalRegistrationService';
import { SIGN_IN_PROVENANCE, type ValidatedApiKey } from '../../types';
import { PortalRegistrationController } from '../PortalRegistrationController';

const registrations = {
  start: jest.fn(),
  complete: jest.fn(),
  status: jest.fn(),
  remove: jest.fn(),
};

const DEVICE_ID = 'sh-0193f2a0-1111-7222-8333-944455556666';

const key = (raw: string, over: Partial<ValidatedApiKey>) => ({
  raw,
  validated: {
    keyId: `id-${raw[0]}`,
    userId: 'user-1',
    scopes: [] as string[],
    capability: 'full' as const,
    managedBy: SIGN_IN_PROVENANCE,
    name: 'Companion desktop · 2026-11-29',
    ...over,
  } satisfies ValidatedApiKey,
});

/** The key Memory Desktop (or a phone) signed in with. */
const SIGN_IN_KEY = key('a'.repeat(64), {});
/** A key made in Settings, full capability included. */
const OWN_KEY = key('b'.repeat(64), { managedBy: null, name: 'script' });
/** A capture client's key: signed in, but only for captures. */
const CAPTURE_KEY = key('c'.repeat(64), { scopes: ['capture'], capability: 'write' });
/** A sign-in key that may not delete anything. */
const WRITE_KEY = key('d'.repeat(64), { capability: 'write' });
/** A broad app key the Hub manages. */
const APP_KEY = key('e'.repeat(64), { managedBy: 'connect', name: 'app:ci-import-tools:ci-marketplace' });

const KEYS = [SIGN_IN_KEY, OWN_KEY, CAPTURE_KEY, WRITE_KEY, APP_KEY];

const apiKeyService = {
  validateKey: jest.fn(),
  validateCredential: jest.fn(),
};
const userService = { findById: jest.fn() };
const portalVerifier = { enabled: false, verifyAndProvision: jest.fn() };

@Module({
  controllers: [PortalRegistrationController],
  imports: [PassportModule],
  providers: [
    { provide: PortalRegistrationService, useValue: registrations },
    { provide: ApiKeyService, useValue: apiKeyService },
    { provide: UserService, useValue: userService },
    { provide: PORTAL_TOKEN_VERIFIER, useValue: portalVerifier },
    // The tokens here carry no session, so JwtStrategy never asks whether one is signed in.
    { provide: AuthService, useValue: { isSessionLive: jest.fn() } },
    JwtStrategy,
    ApiKeyStrategy,
  ],
})
class TestModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}

describe('/portal-registration', () => {
  let app: INestApplication;
  const session = () =>
    `Bearer ${new JwtService({}).sign(
      { sub: 'user-1' },
      { secret: config.auth.jwt.authTokenSecret, expiresIn: '15m' },
    )}`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [TestModule] }).compile();

    app = module.createNestApplication({ bodyParser: true, logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    portalVerifier.enabled = false;
    userService.findById.mockResolvedValue({ id: 'user-1' });
    const byRaw = async (raw: string) => KEYS.find((k) => k.raw === raw)?.validated ?? null;
    apiKeyService.validateKey.mockImplementation(byRaw);
    apiKeyService.validateCredential.mockImplementation(byRaw);
    registrations.start.mockResolvedValue({ redirectUrl: 'https://portal.example/self-hosted/add' });
    registrations.status.mockResolvedValue({ registrations: [] });
    registrations.complete.mockResolvedValue('added');
  });

  const routes = [
    ['post', '/portal-registration/start'],
    ['get', '/portal-registration'],
    ['delete', '/portal-registration'],
  ] as const;

  describe('start, status and removal', () => {
    it.each(routes)('refuses %s %s without a sign-in', async (method, path) => {
      await request(app.getHttpServer())[method](path).expect(401);
    });

    it('takes a web session', async () => {
      await request(app.getHttpServer())
        .post('/portal-registration/start')
        .set('Authorization', session())
        .send({ url: 'https://memory.example.com', name: 'Home' })
        .expect(200, { redirectUrl: 'https://portal.example/self-hosted/add' });

      expect(registrations.start).toHaveBeenCalledWith(
        'user-1',
        { url: 'https://memory.example.com', name: 'Home' },
        undefined,
      );
    });

    it('hands start the request’s Origin, and status the page’s address', async () => {
      await request(app.getHttpServer())
        .post('/portal-registration/start')
        .set('Authorization', session())
        .set('Origin', 'https://nas.example.net')
        .send({ url: 'https://nas.example.net' })
        .expect(200);
      await request(app.getHttpServer())
        .get('/portal-registration?origin=https%3A%2F%2Fnas.example.net')
        .set('Authorization', session())
        .expect(200);

      expect(registrations.start).toHaveBeenCalledWith(
        'user-1',
        { url: 'https://nas.example.net' },
        'https://nas.example.net',
      );
      expect(registrations.status).toHaveBeenCalledWith('user-1', 'https://nas.example.net');
    });

    it('takes the key the desktop or phone app signed in with', async () => {
      for (const [method, path] of routes) {
        await request(app.getHttpServer())[method](path).set('x-api-key', SIGN_IN_KEY.raw).send({});
      }

      expect(registrations.start).toHaveBeenCalledTimes(1);
      expect(registrations.status).toHaveBeenCalledWith('user-1', undefined);
      expect(registrations.remove).toHaveBeenCalledWith('user-1', undefined);
    });

    it.each([
      ['a key made in Settings', OWN_KEY],
      ['a capture key', CAPTURE_KEY],
      ['a sign-in key at write', WRITE_KEY],
      ['an installed app key', APP_KEY],
    ])('refuses %s', async (_label, apiKey) => {
      for (const [method, path] of routes) {
        await request(app.getHttpServer())[method](path).set('x-api-key', apiKey.raw).send({}).expect(403);
      }

      expect(registrations.start).not.toHaveBeenCalled();
      expect(registrations.status).not.toHaveBeenCalled();
      expect(registrations.remove).not.toHaveBeenCalled();
    });

    it('refuses a capture client Portal token', async () => {
      portalVerifier.enabled = true;
      portalVerifier.verifyAndProvision.mockResolvedValue({
        user: { id: 'user-1' },
        limits: { scopes: ['capture'], capability: 'write' },
        credentialRoutes: false,
        admin: false,
        mintsCaptureKeys: true,
      });

      for (const [method, path] of routes) {
        await request(app.getHttpServer())[method](path).set('Authorization', 'Bearer capture').expect(403);
      }

      expect(registrations.start).not.toHaveBeenCalled();
    });

    it('removes the one registration named', async () => {
      await request(app.getHttpServer())
        .delete(`/portal-registration?device_id=${DEVICE_ID}`)
        .set('Authorization', session())
        .expect(204);

      expect(registrations.remove).toHaveBeenCalledWith('user-1', DEVICE_ID);
    });

    it.each(['device_id=', 'device_id=nope', `device_id=${DEVICE_ID}&device_id=${DEVICE_ID}`])(
      'refuses to read %s as every registration',
      async (query) => {
        await request(app.getHttpServer())
          .delete(`/portal-registration?${query}`)
          .set('Authorization', session())
          .expect(400);

        expect(registrations.remove).not.toHaveBeenCalled();
      },
    );

    it('refuses a name longer than 80 characters', async () => {
      await request(app.getHttpServer())
        .post('/portal-registration/start')
        .set('Authorization', session())
        .send({ name: 'x'.repeat(81) })
        .expect(400);

      expect(registrations.start).not.toHaveBeenCalled();
    });
  });

  describe('the callback', () => {
    it('needs no sign-in, hands over the answer and returns the browser to settings', async () => {
      const response = await request(app.getHttpServer())
        .get(`/portal-registration/callback?state=s1&device_id=${DEVICE_ID}`)
        .expect(302);

      expect(response.headers.location).toBe('/settings/companion-account?registration=added');
      expect(registrations.complete).toHaveBeenCalledWith({
        state: 's1',
        deviceId: DEVICE_ID,
        error: undefined,
        tokenAlgs: undefined,
        tokenAlg: undefined,
      });
    });

    it('hands over the signatures the Portal kept, and the one it signs with', async () => {
      await request(app.getHttpServer())
        .get(
          `/portal-registration/callback?state=s1&device_id=${DEVICE_ID}&token_algs=EdDSA%2CML-DSA-65&token_alg=ML-DSA-65`,
        )
        .expect(302);

      expect(registrations.complete).toHaveBeenCalledWith(
        expect.objectContaining({ tokenAlgs: 'EdDSA,ML-DSA-65', tokenAlg: 'ML-DSA-65' }),
      );
    });

    it('reads a parameter given twice as not given', async () => {
      registrations.complete.mockResolvedValue('expired');

      const response = await request(app.getHttpServer())
        .get('/portal-registration/callback?state=a&state=b&error=cancelled')
        .expect(302);

      expect(response.headers.location).toBe('/settings/companion-account?registration=expired');
      expect(registrations.complete).toHaveBeenCalledWith({
        state: undefined,
        deviceId: undefined,
        error: 'cancelled',
        tokenAlgs: undefined,
        tokenAlg: undefined,
      });
    });
  });
});
