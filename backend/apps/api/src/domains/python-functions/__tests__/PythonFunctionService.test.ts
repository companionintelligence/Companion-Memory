import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';

import { PythonFunctionService } from '../services/PythonFunctionService';

const enabled = { trainingGeneration: async () => '0' } as never;
const logger = { setContext() {}, log() {}, warn() {}, error() {} } as unknown as LoggerService;

describe('PythonFunctionService', () => {
  it('rejects function names outside the target allowlist', async () => {
    const eventService = { send: jest.fn() } as unknown as EventService;
    const service = new PythonFunctionService(eventService, logger, enabled);

    await expect(service.dispatch('summary', 'not_a_function', 'user-1')).rejects.toThrow(
      /Unknown summary function 'not_a_function'/,
    );
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('enqueues onto the target queue with user_id merged into args', async () => {
    const eventService = { send: jest.fn().mockResolvedValue(['job-1']) } as unknown as EventService;
    const service = new PythonFunctionService(eventService, logger, enabled);

    const enqueued = await service.dispatch(
      'summary',
      'insights_generation',
      'user-1',
      { lookback_hours: 72 },
      { singletonKey: 'fn:insights_generation:user-1:2026-08-08T21', priority: 5 },
    );

    expect(enqueued).toBe(true);
    expect(eventService.send).toHaveBeenCalledWith(
      expect.anything(),
      {
        target: 'summary',
        function: 'insights_generation',
        args: { user_id: 'user-1', lookback_hours: 72 },
        userId: 'user-1',
      },
      {
        queue: 'py-fn-summary',
        singletonKey: 'fn:insights_generation:user-1:2026-08-08T21',
        priority: 5,
      },
    );
  });

  it('reports false when the singleton key dedupes the job away', async () => {
    const eventService = { send: jest.fn().mockResolvedValue([]) } as unknown as EventService;
    const service = new PythonFunctionService(eventService, logger, enabled);

    const enqueued = await service.dispatch(
      'hbpe',
      'nightly',
      'user-1',
      {},
      { singletonKey: 'fn:nightly:user-1:d' },
    );

    expect(enqueued).toBe(false);
  });

  it("does not dispatch while the user's run on the target queue is still live, whatever its key", async () => {
    const eventService = {
      hasLiveJobForUser: jest.fn().mockResolvedValue(true),
      send: jest.fn().mockResolvedValue(['job-1']),
    } as unknown as EventService;
    const service = new PythonFunctionService(eventService, logger, enabled);

    const enqueued = await service.dispatchUnlessRunning(
      'hbpe',
      'nightly',
      'user-1',
      {},
      {
        singletonKey: 'fn:nightly:user-1:manual',
      },
    );

    expect(enqueued).toBe(false);
    expect(eventService.hasLiveJobForUser).toHaveBeenCalledWith('py-fn-hbpe', 'user-1');
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('dispatches as usual when the user has no live run, with the heartbeat window on the job', async () => {
    const eventService = {
      hasLiveJobForUser: jest.fn().mockResolvedValue(false),
      send: jest.fn().mockResolvedValue(['job-1']),
    } as unknown as EventService;
    const service = new PythonFunctionService(eventService, logger, enabled);

    const enqueued = await service.dispatchUnlessRunning(
      'hbpe',
      'ensure_bootstrap',
      'user-1',
      {},
      {
        singletonKey: 'fn:hbpe:user-1:2026-11-16',
      },
    );

    expect(enqueued).toBe(true);
    expect(eventService.send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ function: 'ensure_bootstrap', userId: 'user-1' }),
      // Per job, so a downgrade's jobs (sent without it) are not watched.
      { queue: 'py-fn-hbpe', singletonKey: 'fn:hbpe:user-1:2026-11-16', heartbeatSeconds: 300 },
    );
  });

  it("asks the target's queue which keys still have a run waiting or running", async () => {
    const eventService = {
      liveSingletonKeys: jest.fn().mockResolvedValue(new Set(['fn:hourly_summary:user-1:2026-12-07T10'])),
    } as unknown as EventService;
    const service = new PythonFunctionService(eventService, logger, enabled);
    const keys = ['fn:hourly_summary:user-1:2026-12-07T09', 'fn:hourly_summary:user-1:2026-12-07T10'];

    await expect(service.pendingKeys('summary', keys)).resolves.toEqual(
      new Set(['fn:hourly_summary:user-1:2026-12-07T10']),
    );
    expect(eventService.liveSingletonKeys).toHaveBeenCalledWith('py-fn-summary', keys);
  });
});

it('drops training for a paused owner before enqueueing and binds the queued owner to the caller', async () => {
  const send = jest.fn().mockResolvedValue(['job']);
  const settings = { trainingGeneration: async (owner: string) => (owner === 'owner-b' ? '0' : null) };
  const service = new PythonFunctionService({ send } as never, logger, settings as never);
  expect(await service.dispatch('hbpe', 'nightly', 'owner-a')).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(await service.dispatch('hbpe', 'nightly', 'owner-b', { user_id: 'owner-a' })).toBe(true);
  expect(send.mock.calls[0][1].args.user_id).toBe('owner-b');
});
