import {
  type INestApplication,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { FeatureService } from '@ci/common/feature';
import { GlobalExceptionsFilter } from '@ci/common/filters';
import { IdFormatGuard, JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { LoggerService } from '@ci/common/logging';
import { BodyParserMiddleware } from '@ci/common/middleware';
import { DidcommController } from '@ci/domains/didcomm/DidcommController';
import { GraphQLController } from '@ci/domains/graphql/controllers/GraphQLController';
import { IdentikeyController } from '@ci/domains/identikey/IdentikeyController';
import { ProtectedResourceMetadataController } from '@ci/domains/mcp/controllers/ProtectedResourceMetadataController';
import { GraphQueryService } from '@ci/domains/memory';
import { PwsController } from '@ci/domains/pws/PwsController';
import { SOLID_ROUTES, SolidProtocolMiddleware } from '@ci/domains/solid';
import { StorageController } from '@ci/domains/solid/controllers/StorageController';
import { WebIdController } from '@ci/domains/solid/controllers/WebIdController';
import { SolidProtocolGuard } from '@ci/domains/solid/guards/SolidProtocolGuard';
import { ContainerService } from '@ci/domains/solid/services/ContainerService';
import { EntityProjectionService } from '@ci/domains/solid/services/EntityProjectionService';
import { ProfileDocumentService } from '@ci/domains/solid/services/ProfileDocumentService';
import { WebIdService } from '@ci/domains/solid/services/WebIdService';
import { UserService } from '@ci/domains/user';
import { VtcController } from '@ci/domains/vtc/VtcController';

const USER_ID = '01a26097-68ef-7040-a22f-503d52bbce77';
const ENTITY_ID = '01a26097-68ef-7040-a22f-503d52bbce78';

type Method = 'get' | 'head' | 'post' | 'put' | 'options';

/** The request bodies sent, by name: content type and text. */
const BODIES = {
  // A HEAD carries none: superagent would write one with no Content-Length, which the server reads
  // as the start of a second request.
  no: null,
  'an empty JSON': ['application/json', '{}'],
  'a malformed JSON': ['application/json', '{bad'],
  'a 150 kB JSON': ['application/json', JSON.stringify({ pad: 'x'.repeat(150 * 1024) })],
  'a malformed DIDComm': ['application/didcomm-plain+json', '{bad'],
} as const;

type BodyName = keyof typeof BODIES;

interface Answer {
  status: number;
  text: string;
  contentType: string | undefined;
  headerNames: string[];
}

/** Headers whose value follows the body or the clock rather than the route. */
const PER_RESPONSE_HEADERS = new Set(['content-length', 'date', 'etag']);

async function ask(app: INestApplication, method: Method, path: string, body: BodyName): Promise<Answer> {
  const sent = BODIES[body];
  const pending = request(app.getHttpServer())[method](path);
  const response = await (sent == null ? pending : pending.set('Content-Type', sent[0]).send(sent[1]));

  return {
    status: response.status,
    text: response.text ?? '',
    contentType: response.headers['content-type'],
    headerNames: Object.keys(response.headers)
      .filter((name) => !PER_RESPONSE_HEADERS.has(name))
      .sort(),
  };
}

/** `path` with its first segment swapped for one no route uses, keeping the rest. */
function missingPathFor(path: string): string {
  return path.replace(/^\/[^/?]+/, '/nothing');
}

describe('a route whose feature switch is off', () => {
  let app: INestApplication;
  const logger = { setContext: jest.fn(), warn: jest.fn(), error: jest.fn(), log: jest.fn() };

  // The pieces of application.ts that run before a handler: the app-wide guard, the app-wide filter
  // and the middleware in the order App.configure applies it.
  @Module({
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
      { provide: APP_GUARD, useClass: IdFormatGuard },
      { provide: APP_FILTER, useClass: GlobalExceptionsFilter },
      SolidProtocolGuard,
      { provide: UserService, useValue: {} },
      { provide: GraphQueryService, useValue: {} },
      { provide: WebIdService, useValue: {} },
      { provide: ProfileDocumentService, useValue: {} },
      { provide: EntityProjectionService, useValue: {} },
      { provide: ContainerService, useValue: {} },
    ],
  })
  class SwitchedOffRoutesModule implements NestModule {
    configure(consumer: MiddlewareConsumer) {
      consumer.apply(BodyParserMiddleware).forRoutes('*');
      consumer.apply(SolidProtocolMiddleware).forRoutes(SOLID_ROUTES);
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [SwitchedOffRoutesModule] })
      // The Solid switch is checked before sign-in, so this guard is never reached while it is off.
      .overrideGuard(JwtOrApiKeyAuthGuard)
      .useValue({
        canActivate: () => {
          throw new UnauthorizedException();
        },
      })
      .compile();

    // As main.ts: BodyParserMiddleware is the only body parser, and CORS answers every preflight
    // before Nest routes it.
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.enableCors({
      origin: ['http://localhost'],
      credentials: true,
      allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-API-Key'],
      exposedHeaders: ['X-Thread-Id'],
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('logs a switched-off route the way it logs an address with no route, stack included', async () => {
    logger.warn.mockClear();

    await ask(app, 'get', '/nothing/did', 'no');
    await ask(app, 'get', '/didcomm/did', 'no');

    const [missing, switchedOff] = logger.warn.mock.calls.map(([error]) => error as Error);

    expect(switchedOff.stack).toBe(missing.stack?.replace('/nothing/did', '/didcomm/did'));
  });

  it('leaves every preflight to CORS, which answers it before a route is chosen', async () => {
    expect((await ask(app, 'options', `/solid/profile/${USER_ID}`, 'no')).status).toBe(204);
    expect((await ask(app, 'options', '/nothing/here', 'no')).status).toBe(204);
  });

  it('leaves an address with no route to Nest, which answers it in its own words', async () => {
    const missing = await ask(app, 'post', '/nothing/here?probe=1', 'an empty JSON');

    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.text)).toEqual({
      message: 'Cannot POST /nothing/here?probe=1',
      error: 'Not Found',
      statusCode: 404,
    });
  });

  it.each<[Method, string, BodyName]>([
    ['get', '/didcomm/did', 'an empty JSON'],
    ['head', '/didcomm/did', 'no'],
    ['post', '/didcomm/oob', 'an empty JSON'],
    ['post', '/didcomm/oob/parse', 'an empty JSON'],
    ['post', '/didcomm/message', 'an empty JSON'],
    ['post', '/didcomm/message', 'a malformed DIDComm'],
    ['get', '/graphiql', 'an empty JSON'],
    ['post', '/auth/identikey/challenge', 'an empty JSON'],
    ['post', '/auth/identikey/verify', 'an empty JSON'],
    ['get', '/.well-known/oauth-protected-resource', 'an empty JSON'],
    ['get', '/.well-known/oauth-protected-resource/mcp', 'an empty JSON'],
    ['get', '/pws', 'an empty JSON'],
    ['put', '/pws/space/item', 'an empty JSON'],
    ['put', '/pws/space/item', 'a malformed JSON'],
    ['post', '/pws', 'a 150 kB JSON'],
    ['get', `/solid/profile/${USER_ID}`, 'an empty JSON'],
    ['head', `/solid/profile/${USER_ID}`, 'no'],
    ['get', '/solid/profile/not-a-uuid', 'an empty JSON'],
    ['get', '/solid/profile/not-a-uuid', 'a malformed JSON'],
    ['options', `/solid/profile/${USER_ID}`, 'an empty JSON'],
    ['get', `/solid/storage/${USER_ID}/entity`, 'an empty JSON'],
    ['get', '/solid/storage/x/entity', 'an empty JSON'],
    ['options', `/solid/storage/${USER_ID}/entity/${ENTITY_ID}`, 'an empty JSON'],
    ['get', `/solid/storage/${USER_ID}/entity/${ENTITY_ID}`, 'an empty JSON'],
    ['get', `/solid/storage/${USER_ID}/entity/x`, 'an empty JSON'],
    ['post', '/vtc/verify', 'an empty JSON'],
    ['post', '/vtc/verify?probe=1', 'an empty JSON'],
    ['post', '/vtc/status-list/evaluate', 'an empty JSON'],
  ])(
    'answers %s %s with %s body the way an address with no route is answered',
    async (method, path, body) => {
      const missingPath = missingPathFor(path);
      const missing = await ask(app, method, missingPath, body);

      expect(await ask(app, method, path, body)).toEqual({
        ...missing,
        text: missing.text.replace(missingPath, path),
      });
    },
  );
});
