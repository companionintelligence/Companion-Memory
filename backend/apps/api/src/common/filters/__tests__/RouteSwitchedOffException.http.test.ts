import { type INestApplication, UnauthorizedException } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { FeatureService } from '@ci/common/feature';
import { GlobalExceptionsFilter } from '@ci/common/filters';
import { JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { LoggerService } from '@ci/common/logging';
import { DidcommController } from '@ci/domains/didcomm/DidcommController';
import { GraphQLController } from '@ci/domains/graphql/controllers/GraphQLController';
import { IdentikeyController } from '@ci/domains/identikey/IdentikeyController';
import { ProtectedResourceMetadataController } from '@ci/domains/mcp/controllers/ProtectedResourceMetadataController';
import { GraphQueryService } from '@ci/domains/memory';
import { PwsController } from '@ci/domains/pws/PwsController';
import { StorageController } from '@ci/domains/solid/controllers/StorageController';
import { WebIdController } from '@ci/domains/solid/controllers/WebIdController';
import { ContainerService } from '@ci/domains/solid/services/ContainerService';
import { EntityProjectionService } from '@ci/domains/solid/services/EntityProjectionService';
import { ProfileDocumentService } from '@ci/domains/solid/services/ProfileDocumentService';
import { WebIdService } from '@ci/domains/solid/services/WebIdService';
import { UserService } from '@ci/domains/user';
import { VtcController } from '@ci/domains/vtc/VtcController';

const USER_ID = '01a26097-68ef-7040-a22f-503d52bbce77';
const ENTITY_ID = '01a26097-68ef-7040-a22f-503d52bbce78';

type Method = 'get' | 'post' | 'put' | 'options';

interface Answer {
  status: number;
  body: unknown;
  contentType: string | undefined;
  headerNames: string[];
}

/** Headers whose value follows the body or the clock rather than the route. */
const PER_RESPONSE_HEADERS = new Set(['content-length', 'date', 'etag']);

async function ask(app: INestApplication, method: Method, path: string): Promise<Answer> {
  const response = await request(app.getHttpServer())[method](path).send({});

  return {
    status: response.status,
    body: response.body,
    contentType: response.headers['content-type'],
    headerNames: Object.keys(response.headers)
      .filter((name) => !PER_RESPONSE_HEADERS.has(name))
      .sort(),
  };
}

/** What Nest answers for `path` when no controller has a route there. */
function asIfMissing(missing: Answer, method: Method, path: string): Answer {
  return {
    ...missing,
    body: { ...(missing.body as object), message: `Cannot ${method.toUpperCase()} ${path}` },
  };
}

describe('a route whose feature switch is off', () => {
  let app: INestApplication;
  const logger = { setContext: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        DidcommController,
        GraphQLController,
        IdentikeyController,
        ProtectedResourceMetadataController,
        PwsController,
        StorageController,
        VtcController,
        WebIdController,
      ],
      providers: [
        { provide: FeatureService, useValue: { isFeatureEnabled: jest.fn().mockResolvedValue(false) } },
        { provide: LoggerService, useValue: logger },
        { provide: APP_FILTER, useClass: GlobalExceptionsFilter },
        { provide: UserService, useValue: {} },
        { provide: GraphQueryService, useValue: {} },
        { provide: WebIdService, useValue: {} },
        { provide: ProfileDocumentService, useValue: {} },
        { provide: EntityProjectionService, useValue: {} },
        { provide: ContainerService, useValue: {} },
      ],
    })
      // The Solid switch is checked before sign-in, so this guard is never reached while it is off.
      .overrideGuard(JwtOrApiKeyAuthGuard)
      .useValue({
        canActivate: () => {
          throw new UnauthorizedException();
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('leaves an address with no route to Nest, which answers it in its own words', async () => {
    const missing = await ask(app, 'post', '/nothing/here?probe=1');

    expect(missing).toEqual(
      expect.objectContaining({
        status: 404,
        body: { message: 'Cannot POST /nothing/here?probe=1', error: 'Not Found', statusCode: 404 },
      }),
    );
  });

  it.each<[Method, string]>([
    ['get', '/didcomm/did'],
    ['post', '/didcomm/oob'],
    ['post', '/didcomm/oob/parse'],
    ['post', '/didcomm/message'],
    ['get', '/graphiql'],
    ['post', '/auth/identikey/challenge'],
    ['post', '/auth/identikey/verify'],
    ['get', '/.well-known/oauth-protected-resource'],
    ['get', '/.well-known/oauth-protected-resource/mcp'],
    ['get', '/pws'],
    ['put', '/pws/space/item'],
    ['get', `/solid/profile/${USER_ID}`],
    ['options', `/solid/profile/${USER_ID}`],
    ['get', `/solid/storage/${USER_ID}/entity`],
    ['options', `/solid/storage/${USER_ID}/entity/${ENTITY_ID}`],
    ['get', `/solid/storage/${USER_ID}/entity/${ENTITY_ID}`],
    ['post', '/vtc/verify'],
    ['post', '/vtc/verify?probe=1'],
    ['post', '/vtc/status-list/evaluate'],
  ])('answers %s %s the way an address with no route is answered', async (method, path) => {
    const missing = await ask(app, method, '/nothing/here');

    expect(await ask(app, method, path)).toEqual(asIfMissing(missing, method, path));
  });
});
