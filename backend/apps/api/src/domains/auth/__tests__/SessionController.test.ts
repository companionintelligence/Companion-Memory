import {
  ForbiddenException,
  type INestApplication,
  type MiddlewareConsumer,
  Module,
  type NestModule,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';

import { FeatureService } from '@ci/common/feature';
import { LoggerService } from '@ci/common/logging';
import { BodyParserMiddleware } from '@ci/common/middleware';
import config from '@ci/configuration';
import { UserService } from '@ci/domains/user';

import { SessionController } from '../controllers/SessionController';
import { AuthService } from '../services/AuthService';
import { CsrfService, CsrfValidationError } from '../services/CsrfService';
import { HubForwardAuthBridgeService } from '../services/HubForwardAuthBridgeService';
import { LoginThrottleService } from '../services/LoginThrottleService';

import { parseCookies } from './utils/parseCookies';

const COOKIE_NAME = config.auth.cookies.sessionTokenName;
const CSRF_COOKIE_NAME = config.auth.cookies.csrfTokenName;

const MOCK_SESSION_ID = 'session-id-1';

const mockUser = { id: 'user-1', name: 'Test User', email: 'test@example.com' };

const mockAuthService = {
  issueSessionToken: jest
    .fn()
    .mockResolvedValue({ sessionToken: 'session-token-value', sessionId: MOCK_SESSION_ID }),
  issueAccessToken: jest.fn().mockReturnValue('access-token-value'),
  getSessionMetadata: jest.fn().mockReturnValue({ ip: '127.0.0.1', userAgent: 'test' }),
  validateSessionToken: jest.fn().mockReturnValue({ sub: 'user-1' }),
  rotateSessionToken: jest
    .fn()
    .mockResolvedValue({ sessionToken: 'rotated-session-token', sessionId: MOCK_SESSION_ID }),
  invalidateSession: jest.fn().mockResolvedValue(true),
  resolveCsrfScope: jest.fn().mockReturnValue(null),
};

const MOCK_CSRF_TOKEN = 'test-random.test-signature';

const mockCsrfService = {
  generateToken: jest.fn().mockReturnValue(MOCK_CSRF_TOKEN),
  validateToken: jest.fn(),
  verifyToken: jest.fn().mockReturnValue(true),
  // Mirrors the real implementation on top of the mocked primitives, so tests
  // exercise the reuse-if-valid contract by steering verifyToken/generateToken
  // (scope matching itself is unit-tested in CsrfService.test.ts).
  // The explicit return type is required: the body references `mockCsrfService`
  // while it is still being initialised, so inference would be circular.
  ensureToken: jest.fn((value: unknown, _sessionId: string | null): string =>
    value && mockCsrfService.verifyToken(value)
      ? (value as string)
      : mockCsrfService.generateToken(_sessionId),
  ),
};

const mockLogger = {
  setContext: jest.fn(),
  log: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
  error: jest.fn(),
};

const validatePassword = jest.fn().mockResolvedValue(mockUser);

const mockUserService = {
  validatePassword,
  // What the login route calls. Delegates to `validatePassword` so each case can keep saying
  // whether the password was right; the real one also compares unknown addresses against a
  // dummy hash, which `UserService.deletion.test.ts` pins.
  authenticatePassword: jest.fn(
    async (email: string, password: string): Promise<{ user: unknown; accountExists: boolean }> => ({
      user: await validatePassword(email, password),
      accountExists: true,
    }),
  ),
  findById: jest.fn().mockResolvedValue(mockUser),
};

// Transparent by default so the login assertions in this file stay about
// cookies and CSRF; the throttle's own contract lives in
// LoginThrottleService.test.ts and SessionController.loginThrottle.test.ts.
const mockLoginThrottle = {
  check: jest.fn().mockReturnValue({ locked: false }),
  recordFailure: jest.fn(),
  recordSuccess: jest.fn(),
};

const mockHubBridge = {
  verifyUsername: jest.fn().mockReturnValue(null),
  alignSession: jest.fn().mockResolvedValue({ username: null, replaced: false }),
  describeIdentity: jest.fn().mockResolvedValue({ username: null, accountId: null, refused: null }),
};

@Module({
  controllers: [SessionController],
  providers: [
    { provide: AuthService, useValue: mockAuthService },
    { provide: UserService, useValue: mockUserService },
    { provide: CsrfService, useValue: mockCsrfService },
    // CsrfGuard (on login/refresh/logout) injects the logger for its
    // rejection-reason warnings.
    { provide: LoggerService, useValue: mockLogger },
    // Stubbed open so no cross-test accumulation of failed logins can start
    // 429ing the assertions in this file.
    { provide: LoginThrottleService, useValue: mockLoginThrottle },
    { provide: HubForwardAuthBridgeService, useValue: mockHubBridge },
    // BodyParserMiddleware reads the protocol switches for /pws and /didcomm.
    FeatureService,
  ],
})
class TestModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(BodyParserMiddleware).forRoutes('*');
  }
}

describe('SessionController', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [TestModule],
    }).compile();

    app = module.createNestApplication({
      bodyParser: false,
      logger: false,
    });

    app.use(cookieParser());

    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockUserService.validatePassword.mockResolvedValue(mockUser);
    mockUserService.findById.mockResolvedValue(mockUser);
    mockAuthService.issueSessionToken.mockResolvedValue({
      sessionToken: 'session-token-value',
      sessionId: MOCK_SESSION_ID,
    });
    mockAuthService.issueAccessToken.mockReturnValue('access-token-value');
    mockAuthService.validateSessionToken.mockReturnValue({ sub: 'user-1' });
    mockAuthService.rotateSessionToken.mockResolvedValue({
      sessionToken: 'rotated-session-token',
      sessionId: MOCK_SESSION_ID,
    });
    mockAuthService.resolveCsrfScope.mockReturnValue(null);
    mockCsrfService.generateToken.mockReturnValue(MOCK_CSRF_TOKEN);
    mockCsrfService.validateToken.mockImplementation(() => {});
    mockCsrfService.verifyToken.mockReturnValue(true);
    mockLoginThrottle.check.mockReturnValue({ locked: false });
  });

  describe('POST /authenticate (login)', () => {
    it('should set session token as httpOnly cookie on successful login', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[COOKIE_NAME]).toBeDefined();
      expect(cookies[COOKIE_NAME].value).toBe('session-token-value');
      expect(cookies[COOKIE_NAME].httpOnly).toBe(true);
      expect(cookies[COOKIE_NAME].path).toBe('/');
    });

    it('should return access token in the response body', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      expect(response.body).toEqual({ accessToken: 'access-token-value' });
      // Tied to the session it was minted for, so the live-update stream ends when that session is signed out.
      // It also carries the time the password was checked, which JwtStrategy compares with the last
      // account recovery; the session is issued only if no recovery landed after that check.
      expect(mockAuthService.issueAccessToken).toHaveBeenCalledWith(
        mockUser.id,
        MOCK_SESSION_ID,
        expect.any(Number),
      );
      expect(mockAuthService.issueSessionToken).toHaveBeenCalledWith(mockUser.id, expect.anything(), null);
    });

    it('should not return session token in the response body', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      expect(response.body.sessionToken).toBeUndefined();
    });

    it('should set cookie with maxAge', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[COOKIE_NAME].maxAge).toBeDefined();
    });

    it('should return 401 when credentials are invalid', async () => {
      mockUserService.validatePassword.mockResolvedValue(null);

      await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'bad@example.com', password: 'wrong' })
        .expect(401);
    });

    it.each([true, false])(
      'tells the throttle whether the address is an account (%p), and the 401 says nothing either way',
      async (accountExists) => {
        mockUserService.authenticatePassword.mockResolvedValueOnce({ user: null, accountExists });

        const response = await request(app.getHttpServer())
          .post('/authenticate')
          .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
          .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
          .send({ username: 'someone@example.com', password: 'wrong' })
          .expect(401);

        expect(response.body.message).toBe('Invalid credentials');
        expect(mockLoginThrottle.recordFailure).toHaveBeenCalledWith(
          expect.anything(),
          'someone@example.com',
          undefined,
          { accountExists },
        );
      },
    );

    it('should ROTATE the CSRF token on login (identity boundary), bound to the new session', async () => {
      // Login is one of the few rotation points; the pre-auth token must not
      // survive into the authenticated session (token-fixation hygiene). The
      // fresh token is minted FOR the session issued in this response — that is
      // the principal binding.
      const preAuthToken = 'pre-auth-random.pre-auth-signature';

      const response = await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${preAuthToken}`])
        .set('X-CSRF-Token', preAuthToken)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(MOCK_CSRF_TOKEN);
      expect(cookies[CSRF_COOKIE_NAME].value).not.toBe(preAuthToken);
      expect(mockCsrfService.generateToken).toHaveBeenCalledWith(MOCK_SESSION_ID);
    });
  });

  describe('POST /authenticate/refresh', () => {
    it('should set a new session token cookie on refresh', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[COOKIE_NAME]).toBeDefined();
      expect(cookies[COOKIE_NAME].value).toBe('rotated-session-token');
      expect(cookies[COOKIE_NAME].httpOnly).toBe(true);
    });

    it('should return a new access token in the body', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      expect(response.body).toEqual({ accessToken: 'access-token-value' });
      expect(mockAuthService.issueAccessToken).toHaveBeenCalledWith(
        'user-1',
        MOCK_SESSION_ID,
        expect.any(Number),
      );
    });

    it('should return 400 when no session cookie is present', async () => {
      await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(400);
    });

    it('should return 401 when session token is invalid', async () => {
      mockAuthService.validateSessionToken.mockImplementation(() => {
        throw new Error('invalid token');
      });

      await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=invalid-token`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(401);
    });

    it('should return 401 when user no longer exists', async () => {
      mockUserService.findById.mockResolvedValue(null);

      await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(401);
    });

    it('should set the current token a grace-period match sends back', async () => {
      // The browser sent the token the last rotation replaced (a refresh alongside it, or one whose
      // answer never arrived): it gets the session's current token, not a new one.
      mockAuthService.rotateSessionToken.mockResolvedValue({
        sessionToken: 'current-session-token',
        sessionId: MOCK_SESSION_ID,
      });

      const response = await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=old-session-token`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      expect(parseCookies(response)[COOKIE_NAME].value).toBe('current-session-token');
      expect(response.body).toEqual({ accessToken: 'access-token-value' });
    });

    it('should not set a session cookie on a grace-period match with no token to send back', async () => {
      mockAuthService.rotateSessionToken.mockResolvedValue({
        sessionToken: null,
        sessionId: MOCK_SESSION_ID,
      });

      const response = await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=old-session-token`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[COOKIE_NAME]).toBeUndefined();
      expect(response.body).toEqual({ accessToken: 'access-token-value' });
    });

    it('should REUSE the incoming CSRF token, even when the session rotates (CI-Server#1740)', async () => {
      // Regression: refresh used to mint a fresh CSRF token on every session
      // rotation, invalidating tokens embedded in open pages (the no-JS connect
      // consent form) and racing concurrent tabs into spurious logouts.
      const existingToken = 'existing-random.existing-signature';

      const response = await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${existingToken}`])
        .set('X-CSRF-Token', existingToken)
        .expect(200);

      const cookies = parseCookies(response);
      // Session token rotated…
      expect(cookies[COOKIE_NAME].value).toBe('rotated-session-token');
      // …but the CSRF token was echoed back unchanged, with a sliding maxAge.
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(existingToken);
      expect(cookies[CSRF_COOKIE_NAME].maxAge).toBeDefined();
      expect(mockCsrfService.generateToken).not.toHaveBeenCalled();
      // The ensure was scoped to the session the rotation matched, so a legacy
      // (anon-scoped) cookie would be upgraded in this very response.
      expect(mockCsrfService.ensureToken).toHaveBeenCalledWith(existingToken, MOCK_SESSION_ID);
    });

    it('should scope the CSRF ensure to RotationResult.sessionId on the grace branch too', async () => {
      // A grace match sets no new session cookie, but the CSRF cookie is still
      // re-ensured — and it must be ensured against the matched session, not
      // the anon scope, or two racing tabs would flap the token's binding.
      mockAuthService.rotateSessionToken.mockResolvedValue({
        sessionToken: null,
        sessionId: MOCK_SESSION_ID,
      });

      await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=old-session-token`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      expect(mockCsrfService.ensureToken).toHaveBeenCalledWith(MOCK_CSRF_TOKEN, MOCK_SESSION_ID);
    });
  });

  describe('POST /authenticate/logout', () => {
    it('should clear session token cookie', async () => {
      // logout is CsrfGuard-protected, so a real request carries the double-submit
      // pair; send it here rather than relying on the mocked validateToken.
      const response = await request(app.getHttpServer())
        .post('/authenticate/logout')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(204);

      const cookies = parseCookies(response);
      expect(cookies[COOKIE_NAME]).toBeDefined();
      // cleared cookies have an empty value or an expiry in the past
      expect(cookies[COOKIE_NAME].value === '' || cookies[COOKIE_NAME].expires?.getTime() === 0).toBe(true);
    });

    it('should invalidate the session in the database', async () => {
      await request(app.getHttpServer())
        .post('/authenticate/logout')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(204);

      // The token and the user only: no address or user agent, which a browser that updated or a
      // laptop on another network no longer matches.
      expect(mockAuthService.invalidateSession).toHaveBeenCalledWith('user-1', 'session-token-value');
    });

    it('should answer 204 and clear both cookies when the session is already gone', async () => {
      // Signed out before, or signed out by a password change on another device.
      mockAuthService.invalidateSession.mockResolvedValueOnce(false);

      const response = await request(app.getHttpServer())
        .post('/authenticate/logout')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(204);

      const cookies = parseCookies(response);
      for (const name of [COOKIE_NAME, CSRF_COOKIE_NAME]) {
        expect(cookies[name]).toBeDefined();
        expect(cookies[name].value === '' || cookies[name].expires?.getTime() === 0).toBe(true);
      }
    });

    it('should return 400 when no session cookie is present', async () => {
      await request(app.getHttpServer())
        .post('/authenticate/logout')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(400);
    });

    it('should still clear both cookies when the session is already invalid', async () => {
      // Logging out must always leave the browser clean. The csrf cookie now
      // carries a 7-day maxAge, so skipping the clear on an expired session
      // would leave it outliving the session it belongs to, still reusable by
      // ensureToken.
      const response = await request(app.getHttpServer())
        .post('/authenticate/logout')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(400);

      const cookies = parseCookies(response);
      for (const name of [COOKIE_NAME, CSRF_COOKIE_NAME]) {
        expect(cookies[name]).toBeDefined();
        expect(cookies[name].value === '' || cookies[name].expires?.getTime() === 0).toBe(true);
      }
    });

    it('should NOT clear cookies for a credential-less cross-site POST', async () => {
      // Clearing before validating is only safe behind CsrfGuard. A third-party
      // page can POST here, but sameSite lax/strict means no cookies ride along,
      // so the guard rejects before the handler body runs. Without the guard the
      // clears would already have executed and their deletion Set-Cookie headers
      // would ship on the error response — a repeatable forced-logout primitive
      // for any site the victim visits.
      mockCsrfService.validateToken.mockImplementation(() => {
        throw new ForbiddenException('Missing CSRF token');
      });
      // This request carries NO cookie, so CsrfGuard takes its cookie-less branch and
      // calls verifyToken (not validateToken). The shared mock defaults verifyToken to
      // true, which would wave the request through; the real service returns false for
      // an absent header, so mirror that here — otherwise the test passes for the wrong
      // reason and stops covering the forced-logout primitive it exists to prevent.
      mockCsrfService.verifyToken.mockReturnValue(false);

      const response = await request(app.getHttpServer()).post('/authenticate/logout').expect(403);

      expect(parseCookies(response)).toEqual({});
      expect(mockAuthService.invalidateSession).not.toHaveBeenCalled();
    });

    it('should return 401 when user no longer exists', async () => {
      mockUserService.findById.mockResolvedValue(null);

      await request(app.getHttpServer())
        .post('/authenticate/logout')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(401);
    });

    it('should clear CSRF token cookie on logout', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate/logout')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(204);

      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME]).toBeDefined();
      expect(
        cookies[CSRF_COOKIE_NAME].value === '' || cookies[CSRF_COOKIE_NAME].expires?.getTime() === 0,
      ).toBe(true);
    });
  });

  describe('GET /authenticate/csrf', () => {
    it('should set a CSRF token cookie and return the token in the body', async () => {
      const response = await request(app.getHttpServer()).get('/authenticate/csrf').expect(200);

      expect(mockCsrfService.generateToken).toHaveBeenCalled();
      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME]).toBeDefined();
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(MOCK_CSRF_TOKEN);
      // Body token lets cookie-less native clients echo it as the x-csrf-token header.
      expect(response.body.csrfToken).toBe(MOCK_CSRF_TOKEN);
    });

    it('should pin the csrf cookie attributes the double-submit scheme depends on', async () => {
      // These now live in one shared helper, so a single edit could silently
      // break every call site: httpOnly:true would make getCsrfToken() in
      // useAuth return undefined (breaking login/signup/refresh/logout), and
      // sameSite:'lax' would drop the defence that actually stops a cross-site
      // POST against the no-JS consent form.
      // 200, not 204: the endpoint also returns the token in the body so cookie-less
      // native clients can echo it as the x-csrf-token header (see the test above).
      const response = await request(app.getHttpServer()).get('/authenticate/csrf').expect(200);

      const cookie = parseCookies(response)[CSRF_COOKIE_NAME];
      expect(cookie.httpOnly).toBeFalsy();
      expect(cookie.sameSite?.toLowerCase()).toBe('strict');
      expect(cookie.path).toBe('/');
      expect(cookie.maxAge).toBeDefined();
    });

    it('should echo a valid existing token instead of minting (idempotent priming)', async () => {
      const existingToken = 'existing-random.existing-signature';

      const response = await request(app.getHttpServer())
        .get('/authenticate/csrf')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${existingToken}`])
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(existingToken);
      // The body echoes the SAME reused token, so a native client priming twice does
      // not end up holding a token the cookie no longer matches.
      expect(response.body.csrfToken).toBe(existingToken);
      expect(mockCsrfService.generateToken).not.toHaveBeenCalled();
    });

    it('should mint a fresh token when the existing cookie is invalid', async () => {
      mockCsrfService.verifyToken.mockReturnValue(false);

      const response = await request(app.getHttpServer())
        .get('/authenticate/csrf')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=stale-or-foreign-token`])
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(MOCK_CSRF_TOKEN);
      expect(mockCsrfService.generateToken).toHaveBeenCalled();
    });

    it('should ensure the token under the scope resolved from the session cookie', async () => {
      // A signed-in browser priming its CSRF cookie must receive (or keep) a
      // token bound to ITS session, not an anon one — otherwise this endpoint
      // would downgrade the binding on every prime.
      mockAuthService.resolveCsrfScope.mockReturnValue(MOCK_SESSION_ID);

      // 200, not 204: the endpoint also returns the token in the body so cookie-less
      // native clients can read it (see the native test below). The scope binding —
      // the point of this test — is unaffected.
      const response = await request(app.getHttpServer()).get('/authenticate/csrf').expect(200);

      expect(mockCsrfService.ensureToken).toHaveBeenCalledWith(undefined, MOCK_SESSION_ID);
      expect(response.body.csrfToken).toBe(MOCK_CSRF_TOKEN);
    });
  });

  describe('POST /authenticate/hub-bridge', () => {
    it("aligns the session for the web app's cookie and header pair", async () => {
      mockHubBridge.alignSession.mockResolvedValueOnce({ username: 'owner@example.com', replaced: false });

      const response = await request(app.getHttpServer())
        .post('/authenticate/hub-bridge')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      expect(response.body).toEqual({ username: 'owner@example.com', replaced: false });
      expect(mockCsrfService.validateToken).toHaveBeenCalledWith(MOCK_CSRF_TOKEN, MOCK_CSRF_TOKEN, null);
    });

    it("refuses the native app's cookie-less shape: only the web app calls this route", async () => {
      // The real CsrfService rejects a missing cookie; the shared mock passes everything by default.
      mockCsrfService.validateToken.mockImplementation((cookie: unknown) => {
        if (!cookie) {
          throw new CsrfValidationError('missing', 'Missing CSRF token');
        }
      });

      await request(app.getHttpServer())
        .post('/authenticate/hub-bridge')
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(403);

      expect(mockCsrfService.verifyToken).not.toHaveBeenCalled();
      expect(mockHubBridge.alignSession).not.toHaveBeenCalled();
    });
  });

  describe('CSRF validation', () => {
    it('should reject login when CSRF validation fails', async () => {
      const { ForbiddenException } = jest.requireActual('@nestjs/common');
      mockCsrfService.validateToken.mockImplementation(() => {
        throw new ForbiddenException('Missing CSRF token');
      });

      // Browser request (carries the CSRF cookie) → strict double-submit path.
      await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(403);
    });

    it('should reject refresh when CSRF validation fails', async () => {
      const { ForbiddenException } = jest.requireActual('@nestjs/common');
      mockCsrfService.validateToken.mockImplementation(() => {
        throw new ForbiddenException('CSRF token mismatch');
      });

      await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .expect(403);
    });

    it('should accept a cookie-less request with a validly-signed CSRF header (native)', async () => {
      mockCsrfService.verifyToken.mockReturnValueOnce(true);

      await request(app.getHttpServer())
        .post('/authenticate')
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      expect(mockCsrfService.verifyToken).toHaveBeenCalledWith(MOCK_CSRF_TOKEN);
      expect(mockCsrfService.validateToken).not.toHaveBeenCalled();
    });

    it('should reject a cookie-less request whose CSRF header token is invalid', async () => {
      mockCsrfService.verifyToken.mockReturnValueOnce(false);

      await request(app.getHttpServer())
        .post('/authenticate')
        .set('X-CSRF-Token', 'tampered.token')
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(403);
    });

    it('should pass cookie, header and resolved scope to validateToken on login', async () => {
      await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      expect(mockCsrfService.validateToken).toHaveBeenCalledWith(MOCK_CSRF_TOKEN, MOCK_CSRF_TOKEN, null);
    });

    it('should validate refresh against the session scope resolved from the cookie', async () => {
      // The guard resolves the scope from the session-cookie JWT and hands it
      // to validateToken — that argument is what binds the CSRF check to the
      // requesting principal.
      mockAuthService.resolveCsrfScope.mockReturnValue(MOCK_SESSION_ID);

      await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      expect(mockCsrfService.validateToken).toHaveBeenCalledWith(
        MOCK_CSRF_TOKEN,
        MOCK_CSRF_TOKEN,
        MOCK_SESSION_ID,
      );
    });

    it('should issue a new CSRF cookie after successful login', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate')
        .set('Cookie', [`${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .send({ username: 'test@example.com', password: 'password123' })
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME]).toBeDefined();
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(MOCK_CSRF_TOKEN);
    });

    it('should re-set the same CSRF cookie on session rotation during refresh (sliding maxAge)', async () => {
      const response = await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=session-token-value`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME]).toBeDefined();
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(MOCK_CSRF_TOKEN);
      expect(mockCsrfService.generateToken).not.toHaveBeenCalled();
    });

    it('should keep the same CSRF token on grace-period match', async () => {
      mockAuthService.rotateSessionToken.mockResolvedValue({
        sessionToken: null,
        sessionId: MOCK_SESSION_ID,
      });

      const response = await request(app.getHttpServer())
        .post('/authenticate/refresh')
        .set('Cookie', [`${COOKIE_NAME}=old-session-token`, `${CSRF_COOKIE_NAME}=${MOCK_CSRF_TOKEN}`])
        .set('X-CSRF-Token', MOCK_CSRF_TOKEN)
        .expect(200);

      // The cookie is re-set (sliding its maxAge alongside the session), but the
      // value is the incoming token — never a fresh mint.
      const cookies = parseCookies(response);
      expect(cookies[CSRF_COOKIE_NAME].value).toBe(MOCK_CSRF_TOKEN);
      expect(mockCsrfService.generateToken).not.toHaveBeenCalled();
    });
  });
});
