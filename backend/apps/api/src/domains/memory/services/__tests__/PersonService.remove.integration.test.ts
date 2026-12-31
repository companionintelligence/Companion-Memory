import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import { EntityIdentifierEntity, EntityIdentifierService } from '@ci/domains/graph';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { insertNode, wipeGraphEntities } from '../../../__tests__/support/graphEntityFootprint';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { BaseEntity } from '../../entities/BaseEntity';
import { PersonEntity } from '../../entities/PersonEntity';
import { PersonService } from '../PersonService';

/**
 * Deleting a person in the app gives their address back (#3917), in Postgres.
 *
 * `ci.entity_identifiers` names its person with no foreign key, and is unique
 * over (owner, kind, value). A row left behind by the delete therefore kept the
 * address for somebody who no longer existed: nobody else could have it, and
 * every later message from it was linked to the deleted person.
 *
 * What a forget does on top of this is `PersonService.purge.integration.test.ts`.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated
 * database of your OWN, or run `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[memory/PersonService.remove.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(120_000);

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

describeWithDb(`PersonService.remove against Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let people: PersonService;
  let identifiers: EntityIdentifierService;

  const ownerId = uuidv7();
  const strangerId = uuidv7();
  const owner = { userId: ownerId } as UserServiceContext;

  let seeded: string[] = [];

  const query = (sql: string, params?: unknown[]) => dataSource.query(sql, params);

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [BaseEntity, UserEntity, PersonEntity, EntityIdentifierEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'memory/PersonService.remove');

    for (const userId of [ownerId, strangerId]) {
      await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'PersonRemove', userId);
    }

    people = new PersonService(dataSource.getRepository(PersonEntity), logger(), {
      send: jest.fn(async () => []),
    } as unknown as EventService);
    identifiers = new EntityIdentifierService(dataSource.getRepository(EntityIdentifierEntity), logger());
  });

  afterEach(async () => {
    const users = [ownerId, strangerId];

    await wipeGraphEntities(query, users, seeded);
    await query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [users]);
    seeded = [];
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [[ownerId, strangerId]]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  // ── Fixtures ──────────────────────────────────────────────────────────────

  const person = (name: string, forUser = ownerId) =>
    insertNode(query, (id) => seeded.push(id), { entityType: 'Person', name, ownerId: forUser });

  /** A contact with an address, who said so about themselves, and wrote a message the owner confirmed as theirs. */
  async function contact(name: string, forUser = ownerId) {
    const personId = await person(name, forUser);
    const messageId = uuidv7();
    const email = `${personId}@example.invalid`;

    expect(await identifiers.addForEntity(forUser, personId, 'email', email)).toBe(personId);
    await query(
      `INSERT INTO ci.identifier_claims
         (owner_user_id, subject_type, subject_id, role, kind, value_normalized, entity_id, confidence, method,
          spec_version, observed_at, disposition, disposed_at)
       VALUES ($1, 'person', $2, 'self', 'email', $4, $2, 1, 'self', 1, now(), NULL, NULL),
              ($1, 'communication', $3, 'from', 'email', $4, $2, 1, 'email_exact', 2, now(), 'confirmed', now())`,
      [forUser, personId, messageId, email],
    );

    return { personId, messageId, email };
  }

  /** Who holds the address, and what has been claimed about it. */
  async function known(email: string) {
    const holders = await query(
      `SELECT entity_id FROM ci.entity_identifiers WHERE kind = 'email' AND value_normalized = $1`,
      [email],
    );
    const claims = await query(
      `SELECT subject_type, entity_id, confidence, method, disposition, disposed_at IS NOT NULL AS disposed
         FROM ci.identifier_claims WHERE value_normalized = $1 ORDER BY subject_type`,
      [email],
    );

    return { holders: holders.map((row: { entity_id: string }) => row.entity_id), claims };
  }

  // ── Cases ─────────────────────────────────────────────────────────────────

  it('lets another person have the address of a deleted one', async () => {
    const alex = await contact('Alex');
    const newAlex = await person('Alex');

    // First writer wins while the first Alex exists, and the app says so.
    expect(await identifiers.addForEntity(ownerId, newAlex, 'email', alex.email)).toBe(alex.personId);

    expect(await people.remove(owner, alex.personId)).toBe(true);

    expect(await identifiers.addForEntity(ownerId, newAlex, 'email', alex.email)).toBe(newAlex);
  });

  it('leaves the message unclaimed for whoever has the address next, and drops what they said of themselves', async () => {
    const alex = await contact('Alex');
    const sam = await contact('Sam');
    const samBefore = await known(sam.email);

    await people.remove(owner, alex.personId);

    expect(await known(alex.email)).toEqual({
      holders: [],
      claims: [
        {
          subject_type: 'communication',
          entity_id: null,
          confidence: null,
          method: null,
          disposition: null,
          disposed: false,
        },
      ],
    });
    // Sam is as before, and has all of it to lose.
    expect(samBefore).toMatchObject({ holders: [sam.personId], claims: [{}, {}] });
    expect(await known(sam.email)).toEqual(samBefore);
  });

  it('remembers none of it, because a delete is not a forget', async () => {
    const alex = await contact('Alex');

    await people.remove(owner, alex.personId);

    expect(await query('SELECT 1 FROM ci.forgotten_identifiers WHERE owner_user_id = $1', [ownerId])).toEqual(
      [],
    );
  });

  it('frees nothing when the person stays', async () => {
    // The owner's own person cannot be deleted while the account points at it.
    const self = await contact('Owner');
    const theirs = await contact('Their Alex', strangerId);
    const before = [await known(self.email), await known(theirs.email)];

    await query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [self.personId, ownerId]);

    await expect(people.remove(owner, self.personId)).rejects.toThrow(/foreign key/);
    // And somebody else's person is not the owner's to delete.
    expect(await people.remove(owner, theirs.personId)).toBe(false);

    expect([await known(self.email), await known(theirs.email)]).toEqual(before);
  });
});
