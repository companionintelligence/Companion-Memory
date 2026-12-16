import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';

import { JwtOrApiKeyAuthGuard } from '@ci/common/guards';

import { ConnectionService } from '../../services/ConnectionService';
import { ConnectionsController } from '../ConnectionsController';

function fixture() {
  const query = jest.fn().mockResolvedValueOnce(undefined);
  const manager = { transaction: (run: (tx: { query: typeof query }) => unknown) => run({ query }) };
  const service = new ConnectionService({ manager } as never);
  const controller = new ConnectionsController(
    {} as never,
    {} as never,
    service,
    {} as never,
    { setContext: jest.fn() } as never,
  );

  return { controller, query };
}

describe('GET /connections/coverage', () => {
  it('requires the same guard as the account list and rejects an absent user before querying', async () => {
    const { controller, query } = fixture();

    expect(Reflect.getMetadata(GUARDS_METADATA, controller.coverage)).toContain(JwtOrApiKeyAuthGuard);
    expect(Reflect.getMetadata(PATH_METADATA, controller.coverage)).toBe('coverage');
    await expect(controller.coverage({})).rejects.toThrow(UnauthorizedException);
    expect(query).not.toHaveBeenCalled();
  });

  it('uses one bounded query scoped to the session and returns no personal fields', async () => {
    const { controller, query } = fixture();
    const lastSyncedAt = new Date('2026-12-10T12:00:00Z');
    const lastFailureAt = new Date('2026-12-10T12:05:00Z');
    query.mockResolvedValueOnce([
      {
        connectionId: 'mail-1',
        counts: { events: 2, communications: 100, content: 2 },
        imports: { total: 8, completed: 4, partial: 1, failed: 1, cancelled: 1 },
        syncing: true,
        lastSyncedAt,
        lastFailureAt,
        failedEndpoints: ['Contacts'],
        error: { transformError: 'private payload' },
      },
      { connectionId: 'mail-2', counts: null, syncing: false, failedEndpoints: [] },
    ]);

    await expect(controller.coverage({ userId: 'owner' })).resolves.toEqual({
      accounts: [
        {
          connectionId: 'mail-1',
          total: 104,
          imports: { total: 8, completed: 4, partial: 1, failed: 1, cancelled: 1 },
          records: [
            { kind: 'communications', count: 100 },
            { kind: 'content', count: 2 },
            { kind: 'events', count: 2 },
          ],
          syncing: true,
          lastSyncedAt: lastSyncedAt.toISOString(),
          lastFailureAt: lastFailureAt.toISOString(),
          failedEndpoints: ['Contacts'],
        },
        {
          connectionId: 'mail-2',
          total: 0,
          imports: { total: 0, completed: 0, partial: 0, failed: 0, cancelled: 0 },
          records: [],
          syncing: false,
          lastSyncedAt: null,
          lastFailureAt: null,
          failedEndpoints: [],
        },
      ],
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('SET LOCAL statement_timeout'));
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('SELECT'), ['owner']);
  });

  it('distinguishes no active accounts from a failed count', async () => {
    const { controller, query } = fixture();

    query.mockResolvedValueOnce([]);
    await expect(controller.coverage({ userId: 'owner' })).resolves.toEqual({ accounts: [] });
    query.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('timeout'));
    await expect(controller.coverage({ userId: 'owner' })).rejects.toThrow('timeout');
  });
});
