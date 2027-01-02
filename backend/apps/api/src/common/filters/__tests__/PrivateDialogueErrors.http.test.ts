import {
  BadRequestException,
  ConflictException,
  Controller,
  type INestApplication,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  Post,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as Sentry from '@sentry/nestjs';
import pino from 'pino';
import request from 'supertest';
import { QueryFailedError } from 'typeorm';

import { FeatureService } from '@ci/common/feature';
import { GlobalExceptionsFilter } from '@ci/common/filters';
import { LoggerService } from '@ci/common/logging';
import { BodyParserMiddleware } from '@ci/common/middleware';

jest.mock('@sentry/nestjs', () => ({
  withScope: (fn: (scope: unknown) => void) => fn({ setTag: jest.fn() }),
  captureException: jest.fn(),
}));

const marker = 'private-sentinel';

@Controller()
class FailureFixture {
  @Post('v1/spatial/dialogue/append')
  append() {
    // TypeORM retains the private parameter array even if the message is safe.
    throw new QueryFailedError('INSERT INTO ci.spatial_dialogues ...', [marker], new Error('write failed'));
  }

  @Post('v1/spatial/dialogue/clear')
  clear() {
    throw new ConflictException(marker);
  }

  @Post('v1/spatial/dialogue/plans')
  plans() {
    throw new BadRequestException({ message: 'Validation failed', errors: [{ key: marker }] });
  }

  @Post('v1/spatial/dialogue/design-save')
  design() {
    throw new QueryFailedError('UPDATE ci.spatial_designs ...', [marker], new Error('write failed'));
  }

  @Post('v1/spatial/dialogue/room-save')
  room() {
    throw new ConflictException(marker);
  }

  @Post(['v1/spatial/activities/:id/action', 'v1/spatial/activities/twins', 'v1/spatial/visits'])
  action() {
    throw new QueryFailedError('UPDATE ci.spatial_activities ...', [marker], new Error(marker));
  }

  @Post('other')
  other() {
    throw new ConflictException('Other conflict');
  }
}

describe('private dialogue failures', () => {
  let app: INestApplication;
  const logger = { setContext: jest.fn(), warn: jest.fn(), error: jest.fn() };

  @Module({
    controllers: [FailureFixture],
    providers: [
      { provide: FeatureService, useValue: {} },
      { provide: LoggerService, useValue: logger },
      { provide: APP_FILTER, useClass: GlobalExceptionsFilter },
    ],
  })
  class TestApp implements NestModule {
    configure(consumer: MiddlewareConsumer) {
      consumer.apply(BodyParserMiddleware).forRoutes('*');
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [TestApp] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    await app.init();
  });

  beforeEach(() => jest.clearAllMocks());
  afterAll(async () => app.close());

  it.each([
    ['read', '{"question":"private-sentinel"oops}', 400],
    ['append', '{}', 500],
    ['plans', '{}', 400],
    ['design-save', '{}', 500],
    ['CLEAR/?recheck=1', '{}', 409],
    ['missing?draft=private-sentinel', '{}', 404],
  ] as const)('keeps %s failures private and preserves the HTTP status', async (operation, body, status) => {
    const reply = await request(app.getHttpServer())
      .post('/v1/spatial/dialogue/' + operation)
      .set('Content-Type', 'application/json')
      .send(body);

    const reports = [...logger.warn.mock.calls, ...logger.error.mock.calls]
      .flat()
      .map((arg) => (arg instanceof Error ? pino.stdSerializers.err(arg) : arg));
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(JSON.stringify(reports)).not.toContain(marker);
    expect(reply.text).not.toContain(marker);
    expect(reply.status).toBe(status);
    expect(reply.headers['cache-control']).toBe('private, no-store');
  });

  it.each([
    '/v1/spatial/activities/' + marker + '/action',
    '/v1/spatial/activities/twins',
    '/v1/spatial/visits',
  ])('keeps private SQL parameters out of reports and errors at %s', async (path) => {
    const response = await request(app.getHttpServer()).post(path).send({ project: marker }).expect(500);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(marker);
    expect(response.text).not.toContain(marker);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('preserves a parser rejection before the dialogue controller runs', async () => {
    const reply = await request(app.getHttpServer())
      .post('/v1/spatial/dialogue/append')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ question: marker, pad: 'x'.repeat(10 * 1024 * 1024) }))
      .expect(413);

    expect(reply.text).not.toContain(marker);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith('Private dialogue request failed', { status: 413 });
  });

  it('limits private meshes to one MiB on the same route without disclosing the body', async () => {
    for (const [bytes, status] of [
      [900000, 409],
      [1048576, 413],
    ] as const) {
      const reply = await request(app.getHttpServer())
        .post('/v1/spatial/dialogue/ROOM-SAVE/?v=1')
        .send({ private: marker, pad: 'x'.repeat(bytes) })
        .expect(status);
      expect(reply.text).not.toContain(marker);
      expect(reply.headers['cache-control']).toBe('private, no-store');
      expect(Sentry.captureException).not.toHaveBeenCalled();
    }
  });

  it.each(['/v1/spatial/dialogue/DESIGN-SAVE/?v=1', '/v1/spatial/activities/TWINS/?v=1'])(
    'bounds %s before parsing and keeps oversized requests private',
    async (path) => {
      const reply = await request(app.getHttpServer())
        .post(path)
        .send({ note: marker, pad: 'x'.repeat(65536) })
        .expect(413);
      expect(reply.text).not.toContain(marker);
      expect(reply.headers['cache-control']).toBe('private, no-store');
      expect(Sentry.captureException).not.toHaveBeenCalled();
    },
  );

  it('retains diagnostics on unrelated requests', async () => {
    const reply = await request(app.getHttpServer()).post('/other').expect(409);
    expect(reply.body.message).toBe('Other conflict');
    expect(logger.warn).toHaveBeenCalledWith(expect.any(ConflictException));
  });
});
