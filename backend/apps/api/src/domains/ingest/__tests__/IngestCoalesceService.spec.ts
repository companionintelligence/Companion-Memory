import { PGBossEventService } from '@ci/domains/events';
import { BACKFILLABLE_ENTITIES, type OrchestrateSummary } from '@ci/domains/maintenance';

import { COALESCE_STAGES } from '../owedStages';
import {
  IngestCoalesceService,
  INGEST_COALESCE_DELAY_SECONDS,
  INGEST_COALESCE_QUEUE,
} from '../services/IngestCoalesceService';

function makeService(opts: { selfHeal?: boolean; running?: boolean } = {}) {
  const eventService = { send: jest.fn(async () => ['job-1']) };
  Object.setPrototypeOf(eventService, PGBossEventService.prototype);
  const featureService = {
    isFeatureEnabled: jest.fn(async () => opts.selfHeal !== false),
  };
  const orchestrator = {
    isRunning: jest.fn(() => opts.running === true),
    orchestrate: jest.fn(async (): Promise<OrchestrateSummary> => ({
      ok: true,
      legs: [],
      totalDurationMs: 1,
    })),
  };
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn() };
  const service = new IngestCoalesceService(
    eventService as never,
    featureService as never,
    orchestrator as never,
    logger as never,
  );

  return { service, eventService, featureService, orchestrator };
}

describe('IngestCoalesceService', () => {
  const userId = '00000000-0000-0000-0000-0000000000aa';

  it('does not enqueue when ingest.selfHeal is off', async () => {
    const { service, eventService, featureService } = makeService({ selfHeal: false });

    await service.schedule(userId);

    expect(featureService.isFeatureEnabled).toHaveBeenCalledWith('ingest.selfHeal');
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('enqueues a delayed singleton keyed by user', async () => {
    const { service, eventService } = makeService();

    await service.schedule(userId);

    expect(eventService.send).toHaveBeenCalledWith(
      'ingest.coalesce',
      { userId },
      {
        queue: INGEST_COALESCE_QUEUE,
        singletonKey: userId,
        startAfter: INGEST_COALESCE_DELAY_SECONDS,
      },
    );
  });

  it('reschedules when the orchestrator is already running', async () => {
    const { service, eventService, orchestrator } = makeService({ running: true });

    await service.run({ userId });

    expect(orchestrator.orchestrate).not.toHaveBeenCalled();
    expect(eventService.send).toHaveBeenCalledWith(
      'ingest.coalesce',
      { userId },
      expect.objectContaining({ singletonKey: userId, startAfter: INGEST_COALESCE_DELAY_SECONDS }),
    );
  });

  it('orchestrates the union of owed stages when idle', async () => {
    const { service, orchestrator } = makeService();

    await service.run({ userId });

    expect(orchestrator.orchestrate).toHaveBeenCalledWith(userId, { stages: [...COALESCE_STAGES] });
  });

  describe('slow position sweeps', () => {
    const positionJob = { userId, positionCatchUp: true } as const;
    const full = { stages: [...COALESCE_STAGES] };
    const slowSearch = (result: object = { perType: { position: 0 } }): OrchestrateSummary => ({
      ok: true,
      legs: [{ leg: 'search_index', ok: true, result, durationMs: 340_000 }],
      totalDurationMs: 341_000,
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('reserves one fixed trailing pass, keeping every other type and stage active', async () => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const { service, eventService, orchestrator } = makeService();
      orchestrator.orchestrate.mockResolvedValueOnce(slowSearch());

      await service.run({ userId });
      expect(orchestrator.orchestrate).toHaveBeenNthCalledWith(1, userId, full);
      expect(eventService.send).not.toHaveBeenCalled();
      clock.mockReturnValue(1_060_000);
      await service.run({ userId });
      clock.mockReturnValue(1_899_999);
      await service.run({ userId });

      expect(eventService.send).toHaveBeenCalledTimes(1);
      expect(eventService.send).toHaveBeenCalledWith('ingest.coalesce', positionJob, {
        queue: INGEST_COALESCE_QUEUE,
        singletonKey: `position:${userId}`,
        startAfter: 840,
      });
      for (const call of [2, 3]) {
        expect(orchestrator.orchestrate).toHaveBeenNthCalledWith(call, userId, {
          ...full,
          options: { searchIndex: { entityTypes: BACKFILLABLE_ENTITIES.filter((t) => t !== 'position') } },
        });
      }

      await service.run({ userId: 'other-owner' });
      expect(orchestrator.orchestrate).toHaveBeenLastCalledWith('other-owner', full);
      clock.mockReturnValue(1_900_000);
      await service.run({ userId });
      expect(orchestrator.orchestrate).toHaveBeenLastCalledWith(userId, full);
    });

    it('runs the trailing full-history search after restart without needing another upload', async () => {
      const { service, orchestrator, eventService } = makeService();
      orchestrator.orchestrate.mockResolvedValueOnce(slowSearch({ perType: { position: 29 } }));
      await service.run(positionJob);

      expect(orchestrator.orchestrate).toHaveBeenCalledWith(userId, {
        stages: ['search_index'],
        options: { searchIndex: { entityTypes: ['position'] } },
      });
      expect(eventService.send).not.toHaveBeenCalled();
    });

    it('keeps a busy trailing job distinct from ordinary coalesces', async () => {
      const { service, orchestrator, eventService } = makeService({ running: true });
      await service.run(positionJob);

      expect(orchestrator.orchestrate).not.toHaveBeenCalled();
      expect(eventService.send).toHaveBeenCalledWith('ingest.coalesce', positionJob, {
        queue: INGEST_COALESCE_QUEUE,
        singletonKey: `position:${userId}`,
        startAfter: INGEST_COALESCE_DELAY_SECONDS,
      });
      eventService.send.mockResolvedValueOnce([]);
      await expect(service.run(positionJob)).rejects.toThrow('Could not reschedule');
    });

    it('respects a disabled self-heal switch when a delayed job arrives', async () => {
      const { service, orchestrator } = makeService({ selfHeal: false });
      await service.run(positionJob);
      expect(orchestrator.orchestrate).not.toHaveBeenCalled();
    });

    it.each(['empty', 'rejected'])('falls back to inline positions on %s scheduling', async (mode) => {
      const { service, orchestrator, eventService } = makeService();
      orchestrator.orchestrate.mockResolvedValueOnce(slowSearch());
      await service.run({ userId });
      if (mode === 'empty') {
        eventService.send.mockResolvedValueOnce([]);
      } else {
        eventService.send.mockRejectedValueOnce(new Error('not sent'));
      }

      await service.run({ userId });
      expect(eventService.send).toHaveBeenCalledTimes(1);
      expect(orchestrator.orchestrate).toHaveBeenLastCalledWith(userId, full);
    });

    it.each([
      { skipped: 'already_running' },
      { skipped: 'queue_backlog' },
      { perType: { position: 7 }, errors: { position: 'interrupted' } },
      { perType: { event: 11 } },
    ])('keeps normal recovery and retries inconclusive catch-ups (%p)', async (result) => {
      const { service, orchestrator, eventService } = makeService();
      orchestrator.orchestrate.mockResolvedValue(slowSearch(result));
      await service.run({ userId });
      await service.run({ userId });
      expect(orchestrator.orchestrate).toHaveBeenLastCalledWith(userId, full);
      expect(eventService.send).not.toHaveBeenCalled();
      await expect(service.run(positionJob)).rejects.toThrow('did not finish');
    });

    it('keeps fast accounts and non-persistent event services on the original path', async () => {
      const { service, eventService, orchestrator } = makeService();
      const fast = slowSearch();
      fast.legs[0].durationMs = 25;
      orchestrator.orchestrate.mockResolvedValueOnce(fast).mockResolvedValue(slowSearch());
      await service.run({ userId });
      Object.setPrototypeOf(eventService, Object.prototype);
      await service.run({ userId });
      await service.run({ userId });

      expect(eventService.send).not.toHaveBeenCalled();
      expect(orchestrator.orchestrate).toHaveBeenLastCalledWith(userId, full);
    });
  });
});
