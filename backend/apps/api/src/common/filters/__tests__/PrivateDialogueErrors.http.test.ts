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

  it('retains diagnostics on unrelated requests', async () => {
    const reply = await request(app.getHttpServer()).post('/other').expect(409);
    expect(reply.body.message).toBe('Other conflict');
    expect(logger.warn).toHaveBeenCalledWith(expect.any(ConflictException));
  });
});
