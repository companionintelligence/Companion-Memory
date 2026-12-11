import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { LoggerService } from '@ci/common/logging';

import { createSyntheticTestUser } from '../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../__tests__/support/schemaLock';
import { EntityIdentifierEntity } from '../entities/EntityIdentifierEntity';

import { EntityIdentifierService } from './EntityIdentifierService';

/**
 * `addForEntity` (the addPersonIdentifier mutation) adds an address to one of the owner's own people only,
 * in Postgres.
 *
 * The link-communications backfill points the owner's messages at the entity an identifier row names, so that
 * entity has to be one of the owner's own.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database of your OWN, or run
 * `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[graph/EntityIdentifierService.addForEntity.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

const refused = (id: string) =>
  `personId ${id} is not a row of ci.entities in this account, so the identifier was refused.`;

describeWithDb(`addForEntity against Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: EntityIdentifierService;

  const ownerId = uuidv7();
  const otherId = uuidv7();
  const myPerson = uuidv7();
  const theirPerson = uuidv7();

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [EntityIdentifierEntity],
      synchronize: false,
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'graph/EntityIdentifierService.addForEntity');

    for (const userId of [ownerId, otherId]) {
      await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'AddIdentifier', userId);
    }

    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name)
       VALUES ($1, 'Person', $2, 'Me'), ($3, 'Person', $4, 'Them')`,
      [myPerson, ownerId, theirPerson, otherId],
    );

    service = new EntityIdentifierService(dataSource.getRepository(EntityIdentifierEntity), logger());
  });

  afterEach(async () => {
    await dataSource.query('DELETE FROM ci.entity_identifiers WHERE owner_user_id = ANY($1::uuid[])', [
      [ownerId, otherId],
    ]);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      const users = [ownerId, otherId];

      await dataSource.query('DELETE FROM ci.entity_identifiers WHERE owner_user_id = ANY($1::uuid[])', [
        users,
      ]);
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [users]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  const identifiers = async (): Promise<Array<{ entity_id: string; value_normalized: string }>> =>
    dataSource.query(
      'SELECT entity_id, value_normalized FROM ci.entity_identifiers WHERE owner_user_id = $1 ORDER BY value_normalized',
      [ownerId],
    );

  it("adds an address to one of the owner's own people", async () => {
    await expect(service.addForEntity(ownerId, myPerson, 'email', 'me@example.com')).resolves.toBe(myPerson);
    expect(await identifiers()).toEqual([{ entity_id: myPerson, value_normalized: 'me@example.com' }]);
  });

  it("refuses an address for another account's person, and stores nothing", async () => {
    await expect(service.addForEntity(ownerId, theirPerson, 'email', 'them@example.com')).rejects.toThrow(
      refused(theirPerson),
    );
    expect(await identifiers()).toEqual([]);
  });

  it("gives a person that does not exist the answer another account's person gets", async () => {
    const nobody = uuidv7();

    await expect(service.addForEntity(ownerId, nobody, 'email', 'nobody@example.com')).rejects.toThrow(
      refused(nobody),
    );
    expect(await identifiers()).toEqual([]);
  });
});
