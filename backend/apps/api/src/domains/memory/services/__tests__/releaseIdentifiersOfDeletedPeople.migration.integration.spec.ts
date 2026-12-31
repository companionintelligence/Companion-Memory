import { readFileSync } from 'node:fs';
import path from 'node:path';

import { DataSource, type QueryRunner } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { insertNode } from '../../../__tests__/support/graphEntityFootprint';

/**
 * 20261230195937_release_identifiers_of_deleted_people: the addresses that
 * people deleted in the app before #3917 still hold are free again, and nobody
 * who exists loses one. Seeded on real Postgres and rolled back. Opt-in: set
 * `MEMORY_TEST_DATABASE_URL` to a migrated database of your own.
 */

const MIGRATION = '20261230195937_release_identifiers_of_deleted_people.sql';
const MIGRATIONS_DIR = path.resolve(__dirname, '../../../../../db/postgres/migrations');

function migrationUpSql(): string {
  const sql = readFileSync(path.join(MIGRATIONS_DIR, MIGRATION), 'utf8');
  const down = sql.indexOf('-- migrate:down');

  return down === -1 ? sql : sql.slice(0, down);
}

const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(
    `[memory/releaseIdentifiersOfDeletedPeople.migration.integration] SKIPPED — ${availability.reason}`,
  );
}

jest.setTimeout(60_000);

describeWithDb(`release_identifiers_of_deleted_people (${availability.target})`, () => {
  let dataSource: DataSource;
  let runner: QueryRunner;
  let userId: string;

  const query = (sql: string, params?: unknown[]) => runner.query(sql, params);

  /** Somebody with an address, a claim of their own to it, and a message that was linked to them by it. */
  async function seed(who: string, entityId: string) {
    const [{ entity_id: messageId }] = await query(
      `INSERT INTO ci.entities (entity_type, owner_user_id, name) VALUES ('Communication', $1, $2) RETURNING entity_id`,
      [userId, `from ${who}`],
    );

    await query(
      `INSERT INTO ci.communications (id, time, user_id, communication_type, direction, content, from_entity_id)
       VALUES ($1, now(), $2, 'email', 'inbound', 'hello', $3)`,
      [messageId, userId, entityId],
    );
    await query(
      `INSERT INTO ci.entity_identifiers (entity_id, owner_user_id, kind, value_normalized)
       VALUES ($1, $2, 'email', $3), ($1, $2, 'name', $4)`,
      [entityId, userId, `${who}@example.invalid`, who],
    );
    await query(
      `INSERT INTO ci.identifier_claims
         (owner_user_id, subject_type, subject_id, role, kind, value_normalized, entity_id, confidence, method,
          disposition, disposed_at)
       VALUES ($1, 'person', $2, 'self', 'email', $4, $2, 1, 'self', NULL, NULL),
              ($1, 'communication', $3, 'from', 'email', $4, $2, 1, 'email_exact', 'confirmed', now())`,
      [userId, entityId, messageId, `${who}@example.invalid`],
    );
  }

  /** Everything the database holds about somebody's address. */
  async function read(who: string) {
    const identifiers = await query(
      `SELECT entity_id, kind, value_normalized FROM ci.entity_identifiers
        WHERE owner_user_id = $1 AND value_normalized IN ($2, $3) ORDER BY kind`,
      [userId, `${who}@example.invalid`, who],
    );
    const claims = await query(
      `SELECT subject_type, entity_id, confidence, method, disposition, disposed_at
         FROM ci.identifier_claims WHERE owner_user_id = $1 AND value_normalized = $2 ORDER BY subject_type`,
      [userId, `${who}@example.invalid`],
    );
    const messages = await query(
      `SELECT c.from_entity_id FROM ci.communications c JOIN ci.entities e ON e.entity_id = c.id
        WHERE c.user_id = $1 AND e.name = $2`,
      [userId, `from ${who}`],
    );

    return { identifiers, claims, messages };
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      synchronize: false,
      logging: false,
      extra: { max: 1 },
    });
    await dataSource.initialize();
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();

    userId = await createSyntheticTestUser((sql, params) => query(sql, params), 'ReleaseIdentifiers');
  });

  afterAll(async () => {
    if (runner != null) {
      await runner.rollbackTransaction();
      await runner.release();
    }

    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('frees what deleted people hold, and leaves everybody who exists alone', async () => {
    const node = (name: string, extra: Parameters<typeof insertNode>[3] = {}, entityType = 'Person') =>
      insertNode(query, () => undefined, { entityType, name, ownerId: userId }, extra);
    const sam = await node('sam');

    const existing = {
      sam,
      'a duplicate of sam': await node('a duplicate of sam', { mergedInto: sam }),
      'a hidden person': await node('a hidden person', { isActive: false }),
      'a place': await node('a place', {}, 'Location'),
    };
    const gone = uuidv7();

    for (const [who, id] of Object.entries({ ...existing, alex: gone })) {
      await seed(who, id);
    }

    const readExisting = async () => {
      const all: Array<Awaited<ReturnType<typeof read>>> = [];

      for (const who of Object.keys(existing)) {
        all.push(await read(who));
      }

      return all;
    };

    const before = await readExisting();

    expect(before.map(({ identifiers, claims }) => [identifiers.length, claims.length])).toEqual(
      before.map(() => [2, 2]),
    );
    expect((await read('alex')).identifiers).toHaveLength(2);

    await query(migrationUpSql());

    const alex = await read('alex');

    expect(alex).toEqual({
      identifiers: [],
      claims: [
        {
          subject_type: 'communication',
          entity_id: null,
          confidence: null,
          method: null,
          disposition: null,
          disposed_at: null,
        },
      ],
      // It is linked again when somebody has the address, and creates nobody until then.
      messages: [{ from_entity_id: gone }],
    });
    expect(await readExisting()).toEqual(before);

    // Safe to run twice.
    await query(migrationUpSql());

    expect(await read('alex')).toEqual(alex);
    expect(await readExisting()).toEqual(before);
  });
});
