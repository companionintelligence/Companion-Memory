import { ForbiddenException, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { ContextService, type RequestContext } from '@ci/common/context';
import { ApiKeyGuard, JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { LoggerService } from '@ci/common/logging';
import { GraphExpansionService } from '@ci/domains/graph';
import { CommunicationService, UserContextService } from '@ci/domains/memory';
import { RETRIEVAL_POLICY_DEFAULTS } from '@ci/domains/retrieval-policy';

import { AgentMemoryService } from '../../services/AgentMemoryService';
import { ForecastContextService } from '../../services/ForecastContextService';
import { MemoryCompactionService } from '../../services/MemoryCompactionService';
import { RecallService } from '../../services/RecallService';
import { MemoryController } from '../MemoryController';

// Exercise the Nest route, RecallService and GraphExpansionService together.
// Substitute authentication, the data sources, serialization and telemetry.
describe('POST /memory/recall coverage', () => {
  let app: INestApplication;
  const search = jest.fn();
  const searchMessages = jest.fn();
  const edges = jest.fn();
  const resolve = jest.fn();
  const findByIds = jest.fn();
  const send = jest.fn().mockResolvedValue([]);
  const seed = { type: 'person', id: 'seed' };
  const post = () => request(app.getHttpServer()).post('/memory/recall').send({ query: 'saved fact' });

  beforeAll(async () => {
    const logger = { setContext: jest.fn(), warn: jest.fn() };
    const graph = new GraphExpansionService({ query: edges } as never, {} as never, logger as never);
    const service = new RecallService(
      { search, searchMessages } as never,
      { resolve } as never,
      { serialize: () => 'A saved fact', reference: () => ({ ...seed, at: null }) } as never,
      graph,
      { findByIds } as never,
      { send } as never,
      logger as never,
      { get: async () => RETRIEVAL_POLICY_DEFAULTS } as never,
    );
    const module = await Test.createTestingModule({
      controllers: [MemoryController],
      providers: [
        { provide: LoggerService, useValue: logger },
        { provide: RecallService, useValue: service },
        ...[
          UserContextService,
          AgentMemoryService,
          CommunicationService,
          ForecastContextService,
          MemoryCompactionService,
        ].map((provide) => ({ provide, useValue: {} })),
      ],
    })
      .overrideGuard(ApiKeyGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(JwtOrApiKeyAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    jest.spyOn(ContextService, 'getContext').mockReturnValue({ userId: 'test-user' } as RequestContext);
    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    search.mockResolvedValue([]);
    searchMessages.mockResolvedValue([]);
    edges.mockResolvedValue([]);
    resolve.mockResolvedValue(new Map([['person:seed', seed]]));
    findByIds.mockResolvedValue([]);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  it('preserves the legacy body and status for a genuine miss', async () => {
    await post().expect(201, { block: '', resultCount: 0, lines: [] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps a successful reply complete when the graph simply has no neighbors', async () => {
    search.mockResolvedValue([seed]);
    const { body } = await post().expect(201);
    expect(body.resultCount).toBe(1);
    expect(body).not.toHaveProperty('partial');
    expect(edges).toHaveBeenCalledTimes(1);
  });

  it.each(['seed', 'semantic fallback', 'messages'])(
    'returns 503 when %s fails without usable evidence',
    async (channel) => {
      const outage = new Error('internal database timeout');
      if (channel === 'messages') {
        searchMessages.mockRejectedValueOnce(outage);
      } else if (channel === 'semantic fallback') {
        search.mockResolvedValueOnce([]).mockRejectedValueOnce(outage);
      } else {
        search.mockRejectedValueOnce(outage);
      }

      const { body } = await post().expect(503);
      expect(body.message).toMatch(/try again/i);
      expect(JSON.stringify(body)).not.toContain(outage.message);
      expect(body).not.toHaveProperty('resultCount');
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each(['messages', 'graph'])('marks evidence as partial if %s is unavailable', async (channel) => {
    search.mockResolvedValue([seed]);
    (channel === 'graph' ? edges : searchMessages).mockRejectedValueOnce(new Error('private details'));
    const { body } = await post().expect(201);
    expect(body).toMatchObject({ partial: true, resultCount: 1, lines: [{ text: 'A saved fact' }] });
    expect(body.block).toMatch(/partial/i);
    expect(body.block).toContain('<<<UNTRUSTED_CONTENT');
    expect(JSON.stringify(body)).not.toContain('private details');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['seed', 'fallback', 'resolution'])(
    'preserves message citations when %s fails',
    async (channel) => {
      const outage = new Error('internal database details');
      if (channel === 'resolution') {
        search.mockResolvedValue([seed]);
        resolve.mockRejectedValueOnce(outage);
      } else if (channel === 'fallback') {
        search.mockResolvedValueOnce([]).mockRejectedValueOnce(outage);
      } else {
        search.mockRejectedValueOnce(outage);
      }

      searchMessages.mockResolvedValue([{ id: 'survivor' }]);
      findByIds.mockResolvedValue([{ id: 'survivor', content: 'One message' }]);

      const { body } = await post().expect(201);
      expect(body).toMatchObject({
        partial: true,
        resultCount: 1,
        lines: [{ text: 'One message', ref: { type: 'agent-memory', id: 'survivor' } }],
      });
      expect(body.block).toMatch(/partial/i);
      expect(JSON.stringify(body)).not.toContain(outage.message);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('does not mask a permission denial behind an unrelated search outage', async () => {
    search.mockRejectedValueOnce(new Error('index unavailable'));
    searchMessages.mockRejectedValueOnce(new ForbiddenException());
    await post().expect(403);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not treat non-Latin questions as empty before checking availability', async () => {
    search.mockRejectedValueOnce(new Error('index unavailable'));
    await request(app.getHttpServer()).post('/memory/recall').send({ query: '会议时间' }).expect(503);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('preserves a successful answer if telemetry fails synchronously', async () => {
    search.mockResolvedValue([seed]);
    send.mockImplementationOnce(() => {
      throw new Error('queue unavailable');
    });
    const { body } = await post().expect(201);
    expect(body.resultCount).toBe(1);
    expect(body).not.toHaveProperty('partial');
  });

  it('propagates a permission denial even when other evidence is available', async () => {
    search.mockResolvedValue([seed]);
    searchMessages.mockRejectedValueOnce(new ForbiddenException());
    const { body } = await post().expect(403);
    expect(body).not.toHaveProperty('lines');
    expect(send).not.toHaveBeenCalled();
  });
});
