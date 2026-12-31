import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { DataSource, type QueryRunner } from 'typeorm';

import { buildVectorUpsertStatement } from '@ci/domains/search-ingress';
import { DEVICE_RECORD_VERSION } from '@ci/domains/search-next';

import { createSyntheticTestUser } from '../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { insertNode } from '../../__tests__/support/graphEntityFootprint';

import { IMPORT_DATABASE_ENV } from './support/stagingHarness';

/**
 * 20261230195951_repair_outgoing_calls_filed_as_from_the_contact: a call the
 * owner made, imported from an SMS Backup & Restore file or from Google Voice, is
 * from the owner to the person they called. Every other call is left as it is. Seeded on real
 * Postgres and rolled back.
 */

const MIGRATION = '20261230195951_repair_outgoing_calls_filed_as_from_the_contact.sql';
const MIGRATIONS_DIR = path.resolve(__dirname, '../../../../db/postgres/migrations');

function migrationUpSql(): string {
  const sql = readFileSync(path.join(MIGRATIONS_DIR, MIGRATION), 'utf8');
  const down = sql.indexOf('-- migrate:down');

  return down === -1 ? sql : sql.slice(0, down);
}

const availability = databaseAvailability(IMPORT_DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[import/repairOutgoingCalls.migration.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const SAM = 'Sam Doe';

describeWithDb(`repair_outgoing_calls_filed_as_from_the_contact (${availability.target})`, () => {
  let dataSource: DataSource;
  let runner: QueryRunner;
  let userId: string;
  let self: string;
  let sam: string;
  const calls: Record<string, string> = {};

  const query = (sql: string, params?: unknown[]) => runner.query(sql, params);

  /** A call as an earlier version stored it, linked to `from` by the stages after the import. */
  async function call(
    label: string,
    from: string | null,
    {
      direction = 'outbound',
      sourceSystem = 'sms_backup_restore',
      metadata = { Contact: SAM, Number: '+12125550188', Direction: 'sent' } as Record<string, unknown>,
      sender = SAM,
      owner = userId,
    } = {},
  ): Promise<void> {
    const id = await insertNode(query, () => undefined, {
      entityType: 'Communication',
      name: label,
      ownerId: owner,
    });

    await query(
      `INSERT INTO ci.communications (id, time, user_id, communication_type, direction, content, from_entity_id,
                                      to_entity_ids, participants_metadata, metadata, source_system, source_id)
       VALUES ($1, now(), $2, 'call', $3, 'a call', $4, '{}', $5::jsonb, $6::jsonb, $7, $8)`,
      [
        id,
        owner,
        direction,
        from,
        JSON.stringify({ from: sender }),
        JSON.stringify(metadata),
        sourceSystem,
        randomUUID(),
      ],
    );

    if (from != null) {
      await query(
        `INSERT INTO ci.relationships (from_entity_id, to_entity_id, relationship_type, owner_user_id, properties)
         VALUES ($1, $2, 'SENT', $3, '{"rule": "communication.sent"}')`,
        [from, id, owner],
      );
    }

    await query(
      `INSERT INTO ci.identifier_claims
         (owner_user_id, subject_type, subject_id, role, kind, value_normalized, entity_id, confidence, method)
       VALUES ($1, 'communication', $2, 'from', 'name', 'sam doe', $3::uuid,
               CASE WHEN $3::uuid IS NULL THEN NULL ELSE 0.5 END, 'name')`,
      [owner, id, from === sam ? sam : null],
    );
    await query(
      `INSERT INTO ci.pipeline_state (entity_type, entity_id, stage, status, user_id)
       VALUES ('communication', $1, 'enrich.person_link', 'done', $2),
              ('communication', $1, 'promote.edge_communication', 'done', $2),
              ('communication', $1, 'index.vector_communication', 'done', $2)`,
      [id, owner],
    );

    // Indexed as the row stood, which writes the phones' copy.
    const { sql, params } = buildVectorUpsertStatement([{ text: label, weight: 10 }], {
      id: randomUUID(),
      entityType: 'communication',
      entityId: id,
      userId: owner,
    });

    await query(sql, params);
    calls[label] = id;
  }

  /** Everything the database says about who a call is from and to. */
  async function read(label: string) {
    const [row] = await query(
      `SELECT c.participants_metadata AS participants, c.metadata, c.from_entity_id AS "from",
              c.to_entity_ids::text[] AS "to",
              ARRAY(SELECT r.from_entity_id::text FROM ci.relationships r
                     WHERE r.to_entity_id = c.id AND r.relationship_type = 'SENT') AS "sentBy",
              ARRAY(SELECT cl.role FROM ci.identifier_claims cl WHERE cl.subject_id = c.id) AS claims,
              ARRAY(SELECT ps.stage FROM ci.pipeline_state ps WHERE ps.entity_id = c.id ORDER BY ps.stage) AS stages,
              (SELECT d.detail_version FROM ci_search.mobile_search_documents d
                WHERE d.entity_type = 'communication' AND d.entity_id = c.id) AS "deviceVersion"
         FROM ci.communications c WHERE c.id = $1`,
      [calls[label]],
    );

    return row;
  }

  async function readAll(): Promise<Record<string, Awaited<ReturnType<typeof read>>>> {
    const all: Awaited<ReturnType<typeof readAll>> = {};

    for (const label of Object.keys(calls)) {
      all[label] = await read(label);
    }

    return all;
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(IMPORT_DATABASE_ENV),
      synchronize: false,
      logging: false,
      extra: { max: 1 },
    });
    await dataSource.initialize();
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();

    userId = await createSyntheticTestUser((sql, params) => query(sql, params), 'RepairOutgoingCalls');

    const person = (name: string) =>
      insertNode(query, () => undefined, { entityType: 'Person', name, ownerId: userId });

    self = await person('The owner');
    sam = await person(SAM);
    await query(`UPDATE ci.users SET entity_id = $1 WHERE id = $2`, [self, userId]);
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

  it('makes the owner the caller, and changes no other call', async () => {
    const withoutPerson = await createSyntheticTestUser(
      (sql, params) => query(sql, params),
      'RepairOutgoingCallsNoPerson',
    );

    await call('linked to the person called', sam);
    await call('not linked to them', self);
    await call('without details', sam, { metadata: {} });
    await call('of an account without a person', null, { owner: withoutPerson });
    await call('received', sam, { direction: 'inbound' });
    await call('made with Google Voice', sam, { sourceSystem: 'google_voice' });
    await call('from another app', sam, { sourceSystem: 'another_app' });
    // As the importer writes one without a name or a number now.
    await call('to nobody known', self, { sender: 'Me', metadata: { Sender: 'Me', Direction: 'sent' } });

    const before = await readAll();

    expect(before['linked to the person called']).toMatchObject({ from: sam, sentBy: [sam] });

    await query(migrationUpSql());

    const after = await readAll();
    const repaired = {
      participants: { from: 'Me', to: [SAM] },
      metadata: { Sender: 'Me', To: [SAM], Number: '+12125550188', Direction: 'sent' },
      from: self,
      to: [sam],
      sentBy: [],
      claims: ['to'],
      // The two stages that link people decide the call again.
      stages: ['index.vector_communication'],
      deviceVersion: 0,
    };

    expect(after).toEqual({
      'linked to the person called': repaired,
      'not linked to them': { ...repaired, to: [], sentBy: [self] },
      'without details': { ...repaired, metadata: {} },
      'of an account without a person': { ...repaired, from: null, to: [] },
      // As that importer writes a message the owner sent: nobody is named as the sender.
      'made with Google Voice': {
        ...repaired,
        participants: { to: [SAM] },
        metadata: { To: [SAM], Number: '+12125550188', Direction: 'sent' },
      },
      received: before.received,
      'from another app': before['from another app'],
      'to nobody known': before['to nobody known'],
    });
    expect(before.received.deviceVersion).toBe(DEVICE_RECORD_VERSION);

    // Safe to run twice.
    await query(migrationUpSql());

    expect(await readAll()).toEqual(after);
  });
});
