import { DataDeletionService } from '@ci/domains/privacy';

import { SyncOrchestrator } from '../domains/etl/listeners/SyncOrchestrator';

/**
 * Deleting a connection while its sync is in the middle of a page. The
 * deletion does not wait for the page, so the rest of it is stored after the
 * deletion is done. None of it may stay.
 *
 * The real orchestrator and the real deletion, over the two tables that matter
 * and without a database. The rules by which rows are chosen are pinned against
 * Postgres in `DataDeletionService.disconnect.integration.spec.ts`.
 */

const silent = { setContext() {}, log() {}, warn() {}, error() {}, debug() {} };

/** One appliance with one connection, and the statements the two services run on it. */
function appliance() {
  const connections = [{ id: 'conn-1', userId: 'user-1', providerId: 'google' }];
  let messages: Array<{ id: string; userId: string; connectionId: string }> = [];

  const query = async (sql: string, params: unknown[] = []): Promise<unknown> => {
    const statement = sql.replace(/\s+/g, ' ').trim();

    if (statement.startsWith('SELECT id FROM ci.connections')) {
      return connections.filter((c) => c.id === params[0]);
    }

    if (statement.startsWith('DELETE FROM "ci"."connections"')) {
      return [[], connections.splice(0).length];
    }

    if (statement.startsWith('SELECT id FROM ci.users')) {
      return [{ id: params[0] }];
    }

    if (statement.includes('FROM "ci"."communications" t')) {
      return messages
        .filter((m) => m.connectionId === params[0] && m.userId === params[1])
        .map((m) => ({ id: m.id, keep: false }));
    }

    if (statement.startsWith('DELETE FROM "ci"."communications"')) {
      const before = messages.length;
      messages = messages.filter((m) => !(params[0] as string[]).includes(m.id));

      return [[], before - messages.length];
    }

    return /^(SELECT|WITH)/.test(statement) ? [] : [[], 0];
  };

  return {
    connections,
    dataSource: {
      query,
      transaction: async (work: (manager: unknown) => Promise<unknown>) =>
        work({ query, save: async (record: unknown) => record }),
    },
    messages: () => messages.map((m) => m.id),
    store: (id: string) => messages.push({ id, userId: 'user-1', connectionId: 'conn-1' }),
  };
}

it('leaves nothing of the page that a sync was storing when its connection was deleted', async () => {
  const { connections, dataSource, messages, store } = appliance();

  const deletion = new DataDeletionService(
    dataSource as never,
    { findOne: async () => connections[0] ?? null } as never,
    { create: (record: unknown) => record } as never,
    { getClientByProviderId: () => null } as never,
    { cleanOrphans: async () => ({ totalDeleted: 0 }) } as never,
    {} as never,
    {} as never,
    silent as never,
    {} as never,
    {} as never,
    { cancelForConnection: async () => undefined } as never,
  );

  // A page of two mails. The attachment of the second one takes a while.
  let attachmentArrives!: () => void;
  let waiting!: () => void;
  const attachment = new Promise<void>((resolve) => (attachmentArrives = resolve));
  const midPage = new Promise<void>((resolve) => (waiting = resolve));
  const storePage = async () => {
    store('first mail');
    waiting();
    await attachment;
    store('second mail');
  };

  const syncJob = {
    id: 'job-1',
    userId: 'user-1',
    connectionId: 'conn-1',
    endpointName: 'messages',
    fetchedByExecutor: true,
  };
  const orchestrator = new SyncOrchestrator(
    { findById: async () => ({ ...connections[0], active: true, provider: { name: 'google' } }) } as never,
    { findById: async () => syncJob, claimTransform: async () => true, update: async () => syncJob } as never,
    {} as never,
    { getTransformFunction: () => storePage } as never,
    {} as never,
    {} as never,
    {} as never,
    silent as never,
    { get: () => deletion } as never,
  );

  const job = orchestrator.handleSyncJobTransformEvent({ connectionSyncJobId: 'job-1' });
  await midPage;
  expect(messages()).toEqual(['first mail']);

  await deletion.disconnectConnection({ userId: 'user-1' }, 'conn-1');
  expect(messages()).toEqual([]);

  attachmentArrives();
  await job;
  expect(messages()).toEqual([]);
});
