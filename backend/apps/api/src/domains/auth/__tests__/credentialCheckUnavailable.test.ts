import { Controller, Get, type INestApplication, Module, UseGuards } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { CREDENTIAL_CHECK_UNAVAILABLE } from '@ci/common/guards/guardRequest';
import { PORTAL_TOKEN_VERIFIER } from '@ci/common/guards/PortalTokenVerifier';
import config from '@ci/configuration';
import { UserService } from '@ci/domains/user';

import { ApiKeyService } from '../services/ApiKeyService';
import { ApiKeyStrategy } from '../services/ApiKeyStrategy';
import { AuthService } from '../services/AuthService';
import { JwtStrategy } from '../services/JwtStrategy';
import type { ValidatedApiKey } from '../types';

const USER = { id: 'user-1', email: 'jsmith@example.com' };

const KEY = 'a'.repeat(64);

const VALIDATED: ValidatedApiKey = {
  keyId: 'k-1',
  userId: USER.id,
  scopes: [],
  capability: 'full',
  managedBy: null,
  name: 'cli',
};

/** What pg throws on every query while the database container is stopped. */
function databaseDown(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 172.18.0.2:5432'), { code: 'ECONNREFUSED' });
}

const mockApiKeyService = { validateCredential: jest.fn() };
const mockUserService = { findById: jest.fn() };
const handled = jest.fn();

@Controller('probe')
class ProbeController {
  @Get()
  @UseGuards(JwtOrApiKeyAuthGuard)
  get() {
    handled();

    return { ok: true };
  }
}

@Module({
  controllers: [ProbeController],
  imports: [PassportModule],
  providers: [
    { provide: ApiKeyService, useValue: mockApiKeyService },
    { provide: AuthService, useValue: { isSessionLive: jest.fn().mockResolvedValue(true) } },
    { provide: UserService, useValue: mockUserService },
    {
      provide: PORTAL_TOKEN_VERIFIER,
      useValue: { enabled: true, verifyAndProvision: async () => null, verifyClaims: async () => null },
    },
    // The real 'jwt' and 'api-key' strategies, so a database error travels the
    // path it takes in production: thrown in validate(), handed to passport as
    // an error and on to the guard's handleRequest.
    JwtStrategy,
    ApiKeyStrategy,
  ],
})
class TestModule {}

/**
 * A credential Memory cannot check is a 503, not a 401.
 *
 * With the database down every lookup behind the api-key and session
 * strategies throws. The guard answered that with the 401 a revoked key
 * gets. A command line tool, MCP agent or extension that forgets its key on a
 * 401 then had to be set up again after a short outage. A missing or wrong
 * credential is still a 401. Nothing reaches the handler either way.
 */
describe('a credential the database cannot check', () => {
  let app: INestApplication;

  function probe() {
    return request(app.getHttpServer()).get('/probe');
  }

  function sessionToken(): string {
    return new JwtService({}).sign(
      { sub: USER.id },
      { secret: config.auth.jwt.authTokenSecret, expiresIn: '15m' },
    );
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [TestModule] }).compile();

    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockApiKeyService.validateCredential.mockImplementation(async (raw: string) =>
      raw === KEY ? VALIDATED : null,
    );
    mockUserService.findById.mockResolvedValue(USER);
  });

  it('answers 503 to an api key while the key lookup fails', async () => {
    mockApiKeyService.validateCredential.mockRejectedValue(databaseDown());

    const response = await probe().set('x-api-key', KEY).expect(503);

    expect(response.body).toMatchObject({ statusCode: 503, message: CREDENTIAL_CHECK_UNAVAILABLE });
    expect(JSON.stringify(response.body)).not.toContain('ECONNREFUSED');
    expect(handled).not.toHaveBeenCalled();
  });

  it('answers 503 to an api key sent as a bearer token while the key lookup fails', async () => {
    mockApiKeyService.validateCredential.mockRejectedValue(databaseDown());

    await probe().set('Authorization', `Bearer ${KEY}`).expect(503);

    expect(handled).not.toHaveBeenCalled();
  });

  it('answers 503 to an api key while the lookup of its user fails', async () => {
    mockUserService.findById.mockRejectedValue(databaseDown());

    await probe().set('x-api-key', KEY).expect(503);

    expect(handled).not.toHaveBeenCalled();
  });

  it('answers 503 to a session while the lookup of its user fails', async () => {
    mockUserService.findById.mockRejectedValue(databaseDown());

    await probe().set('Authorization', `Bearer ${sessionToken()}`).expect(503);

    expect(handled).not.toHaveBeenCalled();
  });

  it('still answers 401 to a key the database does not know', async () => {
    const response = await probe().set('x-api-key', 'b'.repeat(64)).expect(401);

    expect(response.body).toMatchObject({ statusCode: 401, message: 'Unauthorized' });
    expect(handled).not.toHaveBeenCalled();
  });

  it('still answers 401 to a request with no credential', async () => {
    await probe().expect(401);

    expect(handled).not.toHaveBeenCalled();
  });

  it('lets a good key through once the database answers', async () => {
    await probe().set('x-api-key', KEY).expect(200, { ok: true });

    expect(handled).toHaveBeenCalledTimes(1);
  });
});
