import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, resolveConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { LifeStatsService } from '../LifeStatsService';

/**
 * Where time goes, for one Google Timeline day trip, AGAINST REAL POSTGRES.
 *
 * A Timeline export writes a day out as visits and the travel legs between them, and a trip summary
 * (`journey`) spanning all of them. The summary has a duration of its own, and `timeBreakdown` keeps any
 * event with a duration, so a ten-hour trip was counted again as ten hours of Other on top of its legs and
 * visits. The SQL contract test sees only the query text; this one shows what the query returns.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database, or run
 * `make test-db ARGS=LifeStatsService.timeBreakdown.integration`. Every fixture belongs to a synthetic user
 * and is deleted in `afterAll`.
 */
const availability = databaseAvailability({ urlEnvVar: 'MEMORY_TEST_DATABASE_URL' });
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[memory/LifeStatsService.timeBreakdown.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const MINUTE_MS = 60_000;
const TRIP_START = Date.parse('2026-07-11T08:00:00Z');

describeWithDb(`LifeStatsService.timeBreakdown against Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: LifeStatsService;
  let userId: string;

  const query = (sql: string, params?: unknown[]): Promise<unknown> => dataSource.query(sql, params);

  /** One event of `userId`'s, `minutes` long from `startOffset` minutes into the trip. */
  async function seedEvent(
    eventType: string,
    title: string,
    startOffset: number,
    minutes: number,
    sourceSystem = 'google_timeline',
  ): Promise<void> {
    const id = uuidv7();
    const start = new Date(TRIP_START + startOffset * MINUTE_MS);
    const end = new Date(start.getTime() + minutes * MINUTE_MS);

    await query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
       VALUES ($1, 'Event', $2, '{}'::jsonb, $3, 'events', $1)`,
      [id, title, userId],
    );
    // `duration_minutes` is generated from the two times, as it is for every imported event.
    await query(
      `INSERT INTO ci.events
         (event_id, user_id, event_type, start_time, end_time, source_system,
          is_deleted, is_predicted, status, metadata)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, false, false, 'confirmed', '{}'::jsonb)`,
      [id, userId, eventType, start.toISOString(), end.toISOString(), sourceSystem],
    );
  }

  beforeAll(async () => {
    const connection = resolveConnection({ urlEnvVar: 'MEMORY_TEST_DATABASE_URL' });

    if (connection == null) {
      throw new Error('databaseAvailability passed but no connection resolved');
    }

    dataSource = new DataSource({
      type: 'postgres',
      ...(connection.url != null
        ? { url: connection.url }
        : {
            host: connection.host,
            port: connection.port,
            username: connection.username,
            password: connection.password,
            database: connection.database,
          }),
    });
    await dataSource.initialize();

    schemaLock = await acquireSchemaWriteLock(
      dataSource,
      'memory/LifeStatsService.timeBreakdown.integration',
    );

    userId = await createSyntheticTestUser(query, 'LifeStatsTimeBreakdown');

    // `timeBreakdown` only reads, through the repository's manager.
    service = new LifeStatsService(
      { manager: dataSource.manager } as never,
      { setContext: jest.fn(), warn: jest.fn() } as never,
    );

    // A day trip from Lisbon to Sintra and back: 10 hours, under a day, so not a span.
    await seedEvent('journey', 'Trip', 0, 600);
    await seedEvent('travel', 'Train, 24 km', 0, 45);
    await seedEvent('visit', 'Visit', 45, 480);
    await seedEvent('travel', 'Train, 24 km', 525, 75);
    // A timed event of a type no bucket names still counts under Other.
    await seedEvent('workout', 'Run', 700, 30, 'strava');
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await query('DELETE FROM ci.events WHERE user_id = $1', [userId]);
      await query('DELETE FROM ci.entities WHERE owner_user_id = $1', [userId]);
      await query('DELETE FROM ci.users WHERE id = $1', [userId]);

      // Before `destroy()`: the lock is held on a connection from this pool.
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('counts a trip summary under no bucket, and its visits and legs once', async () => {
    const result = await service.timeBreakdown(userId, {
      from: new Date('2026-07-01T00:00:00Z'),
      to: new Date('2026-08-01T00:00:00Z'),
    });

    const byBucket = Object.fromEntries(result.rows.map((row) => [row.bucket, [row.minutes, row.count]]));
    expect(byBucket).toEqual({
      places: [480, 1],
      travel: [120, 2],
      other: [30, 1],
    });
    expect(result.coverage).toEqual({ timedEvents: 4, consideredEvents: 4 });
  });
});
