import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import { BaseEntity, PersonEntity } from '@ci/domains/memory';

import { createSyntheticTestUser } from '../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../__tests__/support/schemaLock';
import { RelationshipEntity } from '../entities/RelationshipEntity';

import { RelationshipService } from './RelationshipService';

/**
 * A relationship's start and end days through TypeORM into the `date` columns, with the API
 * process west of UTC. The GraphQL scalar hands the service UTC midnight of the picked day.
 * Given that Date, TypeORM writes the process's local day, which in Los Angeles is the day
 * before. What a mock cannot show is what lands in the column.
 *
 * Opt-in like its neighbours: `make test-db` provides the database.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[graph/RelationshipService.dates.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

// Restored by assignment: deleting `TZ` leaves Node on the last zone set, and the worker runs other files.
const SYSTEM_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

describeWithDb(`RelationshipService dates west of UTC against Postgres (${availability.target})`, () => {
  const previousTimeZone = process.env.TZ;
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: RelationshipService;
  let owner: string;
  let aliceId: string;
  let bobId: string;

  const context = () => ({ userId: owner }) as UserServiceContext;

  beforeAll(async () => {
    process.env.TZ = 'America/Los_Angeles';

    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [BaseEntity, PersonEntity, RelationshipEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'graph/RelationshipService.dates');

    owner = await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'RelDates');

    const repo = dataSource.getRepository(PersonEntity);
    const person = async (name: string) =>
      (await repo.save(repo.create({ id: uuidv7(), name, userId: owner, properties: {} }))).id;

    aliceId = await person('Alice');
    bobId = await person('Bob');

    // create() looks both people up; nothing else is reached.
    const stub = {} as never;
    const people = { findById: async (_context: unknown, id: string) => ({ id }) } as never;
    service = new RelationshipService(
      dataSource.getRepository(RelationshipEntity),
      stub,
      stub,
      stub,
      stub,
      stub,
      stub,
      people,
      stub,
      stub,
      logger(),
    );
  });

  afterEach(async () => {
    await dataSource.query('DELETE FROM ci.relationships WHERE owner_user_id = $1', [owner]);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = $1', [owner]);
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [owner]);
      await schemaLock?.release();
      await dataSource.destroy();
    }

    process.env.TZ = previousTimeZone ?? SYSTEM_TIME_ZONE;
  });

  const storedDays = async (id: string) =>
    (
      await dataSource.query<Array<{ start_date: string | null; end_date: string | null }>>(
        'SELECT start_date::text AS start_date, end_date::text AS end_date FROM ci.relationships WHERE relationship_id = $1',
        [id],
      )
    )[0];

  it('saves the days picked when a link is made', async () => {
    const made = await service.create(context(), {
      fromNodeId: aliceId,
      fromNodeType: 'person',
      toNodeId: bobId,
      toNodeType: 'person',
      type: 'FRIENDS_WITH',
      startDate: new Date('2026-12-10T00:00:00Z'),
      endDate: new Date('2026-12-20T00:00:00Z'),
    });

    expect(await storedDays(made!.id)).toEqual({ start_date: '2026-12-10', end_date: '2026-12-20' });
  });

  it('saves the day picked on an edit and clears a date sent as null', async () => {
    const made = await service.create(context(), {
      fromNodeId: aliceId,
      fromNodeType: 'person',
      toNodeId: bobId,
      toNodeType: 'person',
      type: 'FRIENDS_WITH',
      startDate: new Date('2026-12-10T00:00:00Z'),
      endDate: new Date('2026-12-20T00:00:00Z'),
    });

    await service.update(context(), made!.id, { startDate: new Date('2026-03-08T00:00:00Z'), endDate: null });

    expect(await storedDays(made!.id)).toEqual({ start_date: '2026-03-08', end_date: null });
  });
});
