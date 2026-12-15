import type { DataSource } from 'typeorm';

import { type UserServiceContext } from '@ci/common/context';

import { ObjectObservationService } from './ObjectObservationService';

const USER = '00000000-0000-4000-8000-0000000000aa';

function makeService(result: Array<{ deleted: number }> = [{ deleted: 0 }]) {
  const query = jest.fn(async () => result);
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  const service = new ObjectObservationService(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    {} as any,
    { query } as unknown as DataSource,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    logger as any,
  );

  return { service, query };
}

const ctx = { userId: USER } as unknown as UserServiceContext;

const SCOPE = {
  sourceSystem: 'companion-scan',
  sourceType: 'promote.observation',
  keyPrefix: 'mesh:scan-7:',
};

describe('ObjectObservationService.retireMeshSightings', () => {
  it("deletes the scan's Tag sightings under its key prefix, and returns how many went", async () => {
    const { service, query } = makeService([{ deleted: 2 }]);

    const deleted = await service.retireMeshSightings(ctx, {
      ...SCOPE,
      keep: ['mesh:scan-7:chair_001'],
    });

    expect(deleted).toBe(2);
    expect(query).toHaveBeenCalledTimes(1);

    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];

    expect(sql).toContain('DELETE FROM ci.object_observations');
    expect(sql).toContain("o.metadata ->> 'source' = 'mesh_objects'");
    expect(sql).toContain('starts_with(o.source_id, $4)');
    expect(params).toEqual([
      USER,
      'promote.observation',
      'companion-scan',
      'mesh:scan-7:',
      ['mesh:scan-7:chair_001'],
    ]);
  });

  it('deletes confirmed sightings too: the delete never filters on confirmation', async () => {
    const { service, query } = makeService([{ deleted: 1 }]);

    await service.retireMeshSightings(ctx, { ...SCOPE, keep: [] });

    const [sql] = query.mock.calls[0] as unknown as [string];

    expect(sql).not.toContain('confirmed');
    expect(sql).not.toContain('resolved');
  });

  it('passes an empty keep list through, so every Tag under the prefix goes', async () => {
    const { service, query } = makeService([{ deleted: 3 }]);

    const deleted = await service.retireMeshSightings(ctx, { ...SCOPE, keep: [] });

    expect(deleted).toBe(3);
    const [, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(params[4]).toEqual([]);
  });

  it('returns zero when the query yields no count', async () => {
    const { service } = makeService([]);

    await expect(service.retireMeshSightings(ctx, { ...SCOPE, keep: [] })).resolves.toBe(0);
  });
});
