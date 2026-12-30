import type { DataSource } from 'typeorm';

import type { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';

import { verifyReminderNotice } from '../../reminderNotice';
import type { PushSubscriptionService } from '../PushSubscriptionService';
import { ReminderDispatchService } from '../ReminderDispatchService';
import type { SendResult, WebPushService } from '../WebPushService';

/**
 * Orchestration-level coverage for `deliver()` — mocks everything below
 * `ReminderDispatchService` so these tests are about "does it call the right
 * things on the right result", not about the claim SQL itself (proved
 * separately, against real Postgres, in `ReminderDispatchService.claim.integration.test.ts`).
 */
function makeLogger(): LoggerService {
  return {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  } as unknown as LoggerService;
}

interface Harness {
  service: ReminderDispatchService;
  dataSource: { query: jest.Mock };
  webPush: { sendPush: jest.Mock };
  pushSubscriptions: { listForUser: jest.Mock; remove: jest.Mock };
}

function makeHarness(): Harness {
  // TypeORM's postgres driver returns `[rows, rowCount]` for a raw
  // UPDATE ... RETURNING — see `claimDueReminders`'s own comment. The mock
  // must match that shape, not a bare rows array.
  const dataSource = { query: jest.fn(async () => [[], 0]) };
  const pushSubscriptions = {
    listForUser: jest.fn(async () => [
      { id: 'sub-1', endpoint: 'https://push.example/1', p256dh: 'p', auth: 'a' },
    ]),
    remove: jest.fn(async () => undefined),
  };
  const webPush = { sendPush: jest.fn(async (): Promise<SendResult> => 'ok') };

  const service = new ReminderDispatchService(
    dataSource as unknown as DataSource,
    pushSubscriptions as unknown as PushSubscriptionService,
    webPush as unknown as WebPushService,
    makeLogger(),
  );

  return { service, dataSource, webPush, pushSubscriptions };
}

const USER_ID = '00000000-0000-0000-0000-0000000000aa';

describe('ReminderDispatchService', () => {
  it('sends every subscription the reminder id and a notice, and no reminder text', async () => {
    const { service, dataSource, webPush } = makeHarness();

    dataSource.query.mockResolvedValueOnce([
      [{ id: 'rem-1', taskId: 'task-1', blockId: null, source: 'manual', fireAt: new Date(), attempts: 1 }],
      1,
    ]);

    const result = await service.fireDueRemindersForUser(USER_ID);

    expect(result).toEqual({ fired: 1 });
    expect(webPush.sendPush).toHaveBeenCalledTimes(1);

    const [subscription, payload] = webPush.sendPush.mock.calls[0] as [unknown, Record<string, unknown>];

    expect(subscription).toEqual({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } });
    // ADR 005 decision 5: Web Push is P-256 only, so the push names the reminder and nothing it says.
    expect(Object.keys(payload).sort()).toEqual(['notice', 'reminderId', 'tag', 'v']);
    expect(payload).toMatchObject({ v: 2, reminderId: 'rem-1', tag: 'reminder:rem-1' });
    expect(verifyReminderNotice(config.auth.jwt.authTokenSecret, payload.notice, 'rem-1')).toBe(USER_ID);
  });

  it('sends a block reminder the same way, without reading the block', async () => {
    const { service, dataSource, webPush } = makeHarness();

    dataSource.query.mockResolvedValueOnce([
      [{ id: 'rem-2', taskId: null, blockId: 'event-1', source: 'manual', fireAt: new Date(), attempts: 1 }],
      1,
    ]);

    await service.fireDueRemindersForUser(USER_ID);

    expect(webPush.sendPush).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ v: 2, reminderId: 'rem-2', tag: 'reminder:rem-2' }),
    );
  });

  /**
   * I-8: a 'gone' push result is standard Web Push for "this endpoint no
   * longer exists" (404/410 — see WebPushService's own mapping). Left
   * unpruned it would be retried on every future reminder for this user,
   * forever. This is the "dead-subscription cleanup" coverage named in the
   * task brief, at the layer that actually acts on the result.
   */
  it('deletes a push subscription that reports "gone" and leaves a live one alone', async () => {
    const { service, dataSource, webPush, pushSubscriptions } = makeHarness();

    pushSubscriptions.listForUser.mockResolvedValueOnce([
      { id: 'dead-sub', endpoint: 'https://push.example/dead', p256dh: 'p', auth: 'a' },
      { id: 'live-sub', endpoint: 'https://push.example/live', p256dh: 'p', auth: 'a' },
    ]);
    webPush.sendPush.mockImplementation(async (sub: { endpoint: string }): Promise<SendResult> =>
      sub.endpoint.endsWith('/dead') ? 'gone' : 'ok',
    );
    dataSource.query.mockResolvedValueOnce([
      [{ id: 'rem-4', taskId: 'task-1', blockId: null, source: 'manual', fireAt: new Date(), attempts: 1 }],
      1,
    ]);

    await service.fireDueRemindersForUser(USER_ID);

    expect(pushSubscriptions.remove).toHaveBeenCalledTimes(1);
    expect(pushSubscriptions.remove).toHaveBeenCalledWith('dead-sub');
  });

  it('does not delete a subscription on an ordinary send failure ("fail"), only on "gone"', async () => {
    const { service, dataSource, webPush, pushSubscriptions } = makeHarness();

    webPush.sendPush.mockResolvedValueOnce('fail' as SendResult);
    dataSource.query.mockResolvedValueOnce([
      [{ id: 'rem-5', taskId: 'task-1', blockId: null, source: 'manual', fireAt: new Date(), attempts: 1 }],
      1,
    ]);

    await service.fireDueRemindersForUser(USER_ID);

    expect(pushSubscriptions.remove).not.toHaveBeenCalled();
  });

  it('records failure with a retry when no browser is subscribed', async () => {
    const { service, dataSource, pushSubscriptions } = makeHarness();
    pushSubscriptions.listForUser.mockResolvedValueOnce([]);
    dataSource.query.mockResolvedValueOnce([[{ id: 'rem-none', taskId: 'task-1', attempts: 1 }], 1]);
    expect(await service.fireDueRemindersForUser(USER_ID)).toEqual({ fired: 0 });
    expect(dataSource.query).toHaveBeenLastCalledWith(expect.stringContaining("status = 'delivering'"), [
      'rem-none',
      USER_ID,
      1,
      'failed',
      null,
      expect.stringContaining('Enable notifications'),
      expect.any(Date),
    ]);
  });

  it('records provider acceptance only after a successful send', async () => {
    const { service, dataSource } = makeHarness();
    dataSource.query.mockResolvedValueOnce([[{ id: 'rem-ok', taskId: 'task-1', attempts: 2 }], 1]);
    await service.fireDueRemindersForUser(USER_ID);
    expect(dataSource.query).toHaveBeenLastCalledWith(expect.stringContaining('AND attempts = $3'), [
      'rem-ok',
      USER_ID,
      2,
      'delivered',
      expect.any(Date),
      null,
      null,
    ]);
  });

  it('leaves an exhausted reminder failed with no automatic retry time', async () => {
    const { service, dataSource, webPush } = makeHarness();
    dataSource.query.mockResolvedValueOnce([[{ id: 'rem-last', taskId: 'task-1', attempts: 5 }], 1]);
    webPush.sendPush.mockResolvedValueOnce('fail');
    await service.fireDueRemindersForUser(USER_ID);
    expect(dataSource.query).toHaveBeenLastCalledWith(expect.any(String), [
      'rem-last',
      USER_ID,
      5,
      'failed',
      null,
      expect.any(String),
      null,
    ]);
  });

  it('claims the correct user and passes fire_at through to the SQL parameters', async () => {
    const { service, dataSource } = makeHarness();

    await service.fireDueRemindersForUser(USER_ID);

    expect(dataSource.query).toHaveBeenCalledTimes(1);
    const [, params] = dataSource.query.mock.calls[0] as [string, unknown[]];

    expect(params[0]).toBe(USER_ID);
    expect(params[1]).toBeInstanceOf(Date);
  });

  it("one reminder's delivery failure does not abort the batch or re-throw", async () => {
    const { service, dataSource, webPush } = makeHarness();

    dataSource.query.mockResolvedValueOnce([
      [
        {
          id: 'rem-fail',
          taskId: 'task-1',
          blockId: null,
          source: 'manual',
          fireAt: new Date(),
          attempts: 1,
        },
        { id: 'rem-ok', taskId: 'task-2', blockId: null, source: 'manual', fireAt: new Date(), attempts: 1 },
      ],
      2,
    ]);
    webPush.sendPush.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce('ok' as SendResult);

    const result = await service.fireDueRemindersForUser(USER_ID);

    // Both rows were CLAIMED and both were attempted even though the first
    // delivery threw, matching CI-Planning's per-row try/catch. Only the
    // second counts as fired: the first is recorded as a failed attempt that
    // the lease lets a later tick retry.
    expect(result).toEqual({ fired: 1 });
    expect(webPush.sendPush).toHaveBeenCalledTimes(2);
  });

  it('returns { fired: 0 } and sends nothing when there is nothing due', async () => {
    const { service, webPush } = makeHarness();

    const result = await service.fireDueRemindersForUser(USER_ID);

    expect(result).toEqual({ fired: 0 });
    expect(webPush.sendPush).not.toHaveBeenCalled();
  });
});
