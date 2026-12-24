import { randomUUID } from 'node:crypto';

import { DataSource } from 'typeorm';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { createPositionChunks } from '../../../__tests__/support/positionChunks';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { backfillPositions } from '../positionBackfill';

const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;
if (!availability.available) {
  console.warn(`[maintenance/positionBackfill.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

describeWithDb(`Position sweep checkpoints (${availability.target})`, () => {
  const owner = randomUUID();
  const other = randomUUID();
  let db: DataSource;
  let schemaLock: SchemaLock | null = null;

  const point = async (user: string, time: string, x: number) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO ci.position (id, user_id, time, source, location, address)
       VALUES ($1, $2, $3, 'gps', ST_SetSRID(ST_MakePoint($4, 1), 4326), 'fixture')`,
      [id, user, time, x],
    );

    return id;
  };

  const checkpoint = async (user: string) =>
    db.query(
      'SELECT after_time::text AS ts FROM ci_search.position_backfill_checkpoints WHERE scope_owner = $1',
      [user],
    );

  beforeAll(async () => {
    db = new DataSource({ type: 'postgres', ...dataSourceConnection(ENV) });
    await db.initialize();
    schemaLock = await acquireSchemaWriteLock(db, 'maintenance/positionBackfill.integration');
    for (const user of [owner, other]) {
      await createSyntheticTestUser((sql, params) => db.query(sql, params), 'position-backfill', user);
    }

    await db.query("UPDATE ci.users SET timezone = 'America/Los_Angeles' WHERE id = $1", [owner]);
    await createPositionChunks(db, owner, '2024-10-31T00:00:00Z', '2024-11-05T00:00:00Z');
  });

  afterEach(async () => {
    await db.query('DELETE FROM ci.position WHERE user_id IN ($1, $2)', [owner, other]);
    await db.query('DELETE FROM ci_search.position_backfill_checkpoints WHERE scope_owner IN ($1, $2)', [
      owner,
      other,
    ]);
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      try {
        await db.query('DELETE FROM ci.users WHERE id IN ($1, $2)', [owner, other]);
      } finally {
        await schemaLock?.release();
        await db.destroy();
      }
    }
  });

  it('resumes across a repeated wall hour, preserves microseconds and revisits late data on the next pass', async () => {
    const first = await point(owner, '2024-11-03T08:15:00.000001Z', 1);
    const second = await point(owner, '2024-11-03T08:15:00.000002Z', 2);
    // This is the same local hour and rounded cell as the first position.
    await point(owner, '2024-11-03T09:15:00Z', 1.0001);
    const last = await point(owner, '2024-11-03T10:00:00Z', 1);

    const sent: string[] = [];
    const collect = async (rows: Array<{ id: string }>) => {
      sent.push(...rows.map((row) => row.id));
    };

    await backfillPositions(db, 4, owner, 1, collect);
    expect(sent).toEqual([first]);
    expect(await checkpoint(owner)).toEqual([{ ts: expect.stringContaining('.000001') }]);
    const late = await point(owner, '2024-10-31T01:00:00Z', 3);
    const newer = await point(owner, '2024-11-04T11:00:00Z', 3);

    await expect(
      backfillPositions(db, 1, owner, undefined, async () => {
        throw new Error('queue unavailable');
      }),
    ).rejects.toThrow('queue unavailable');
    expect(await checkpoint(owner)).toEqual([{ ts: expect.stringContaining('.000001') }]);

    await backfillPositions(db, 1, owner, undefined, collect);
    expect(sent).toEqual([first, second, last]);
    expect(await checkpoint(owner)).toEqual([]);

    // There is no worker here, so the new pass sees all five as still missing.
    sent.length = 0;
    await backfillPositions(db, 2, owner, undefined, collect);
    expect(sent).toEqual([late, first, second, last, newer]);
  });

  it('sends every fix at a shared instant once, across pages and a restart', async () => {
    const at = '2024-11-02T05:00:00Z';
    const ids = [];
    for (const x of [1, 2, 3, 4, 5]) {
      ids.push(await point(owner, at, x));
    }

    const sent: string[] = [];
    const collect = async (rows: Array<{ id: string }>) => {
      sent.push(...rows.map((row) => row.id));
    };

    await backfillPositions(db, 2, owner, 3, collect);
    expect(sent).toHaveLength(3);
    await backfillPositions(db, 2, owner, undefined, collect);
    expect(sent).toEqual([...ids].sort());
  });

  it('holds one lease per owner and drops only that owner’s checkpoint on account deletion', async () => {
    const a = await point(owner, '2024-11-02T01:00:00Z', 1);
    const b = await point(other, '2024-11-02T01:00:00Z', 1);
    const enqueue = jest.fn(async () => undefined);
    await backfillPositions(db, 1, other, 1, async (rows) => {
      expect(rows).toEqual([{ id: b }]);
      await expect(backfillPositions(db, 1, other, 1, enqueue)).rejects.toThrow(/already running/);
      await expect(backfillPositions(db, 1, undefined, 1, enqueue)).rejects.toThrow(/already running/);
      await backfillPositions(db, 1, owner, 1, enqueue);
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith([{ id: a }]);
    expect(await checkpoint(owner)).toHaveLength(1);
    expect(await checkpoint(other)).toHaveLength(1);
    await db.query('DELETE FROM ci.users WHERE id = $1', [other]);
    expect(await checkpoint(other)).toHaveLength(0);
    expect(await checkpoint(owner)).toHaveLength(1);
  });
});
