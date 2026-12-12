import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { LoggerService } from '@ci/common/logging';

import { databaseAvailability, dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../__tests__/support/schemaLock';
import { DailyMetricEntity } from '../entities/DailyMetricEntity';
import { DailyMetricsService } from '../services/DailyMetricsService';

/**
 * Time at home reads the home spot from the account's own home Location, else from the spot
 * stored with the LIVES_IN relationship. A relationship written before KnownPlacesService checked
 * the Location can end at one that is not the account's; only the stored spot counts then.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database of your OWN,
 * or run `make test-db ARGS=timeAtHome.integration`. Every fixture belongs to a synthetic user and
 * is deleted in `afterAll`.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[daily-metrics/timeAtHome.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const DAY = '2026-10-01';
const HOME = { lat: 34.0522, lng: -118.2437 };
const SOURCE_SYSTEM = 'time_at_home_spec';

function logger(): LoggerService {
  return {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  } as unknown as LoggerService;
}

describeWithDb(`Time at home and whose home Location it reads (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | undefined;
  let service: DailyMetricsService;

  const users: string[] = [];

  /** A user with a self node and two hours of fixes at HOME on DAY. */
  async function userAtHome(): Promise<string> {
    const userId = uuidv7();
    const selfId = uuidv7();
    users.push(userId);

    await dataSource.query(`INSERT INTO ci.users (id, name, email) VALUES ($1, $2, $3)`, [
      userId,
      'Time at home fixture',
      `timeathome.${userId}@example.invalid`,
    ]);
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id)
       VALUES ($1, 'Person', 'Self', '{"is_self": true}'::jsonb, $2)`,
      [selfId, userId],
    );
    await dataSource.query(`UPDATE ci.users SET entity_id = $2 WHERE id = $1`, [userId, selfId]);
    await dataSource.query(
      `INSERT INTO ci.position (time, user_id, location, accuracy_meters, source, source_system)
       SELECT t, $1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, 10, 'gps', $4
         FROM generate_series('${DAY}T09:00:00Z'::timestamptz, '${DAY}T11:00:00Z'::timestamptz,
                              interval '5 minutes') AS t`,
      [userId, HOME.lng, HOME.lat, SOURCE_SYSTEM],
    );

    return userId;
  }

  async function location(ownerUserId: string): Promise<string> {
    const id = uuidv7();
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, location_point)
       VALUES ($1, 'Location', 'Flat', '{}'::jsonb, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography)`,
      [id, ownerUserId, HOME.lng, HOME.lat],
    );

    return id;
  }

  async function livesIn(userId: string, locationId: string, properties: Record<string, unknown>) {
    await dataSource.query(
      `INSERT INTO ci.relationships
         (from_entity_id, to_entity_id, relationship_type, strength, properties, owner_user_id,
          from_entity_type, to_entity_type)
       SELECT u.entity_id, $2, 'LIVES_IN', 0.9, $3::jsonb, u.id, 'Person', 'Location'
         FROM ci.users u
        WHERE u.id = $1`,
      [userId, locationId, JSON.stringify(properties)],
    );
  }

  async function minutesAtHome(userId: string): Promise<number | null> {
    const day = await service.computeForDay({ userId }, DAY, 'UTC');

    return day.metrics.time_at_home ?? null;
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [DailyMetricEntity],
      synchronize: false,
    });
    await dataSource.initialize();
    service = new DailyMetricsService(dataSource.getRepository(DailyMetricEntity), logger(), {} as never);
    schemaLock = await acquireSchemaWriteLock(dataSource, 'daily-metrics/timeAtHome.integration');
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.position WHERE user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.relationships WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [users]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('counts the time at its own home Location', async () => {
    const userId = await userAtHome();
    await livesIn(userId, await location(userId), { kind: 'home' });

    expect(await minutesAtHome(userId)).toBeGreaterThan(0);
  });

  it("reads no spot from a home Location that is not the account's", async () => {
    const otherId = await userAtHome();
    const userId = await userAtHome();
    await livesIn(userId, await location(otherId), { kind: 'home' });

    expect(await minutesAtHome(userId)).toBeNull();
  });

  it('gives no minutes, not 0, for a home with no spot at all', async () => {
    const userId = await userAtHome();
    const pointless = await location(userId);
    await dataSource.query(`UPDATE ci.entities SET location_point = NULL WHERE entity_id = $1`, [pointless]);
    await livesIn(userId, pointless, { kind: 'home' });

    expect(await minutesAtHome(userId)).toBeNull();
  });

  it('still reads the spot stored with that relationship', async () => {
    const otherId = await userAtHome();
    const userId = await userAtHome();
    await livesIn(userId, await location(otherId), { kind: 'home', coordinates: [HOME.lng, HOME.lat] });

    expect(await minutesAtHome(userId)).toBeGreaterThan(0);
  });
});
