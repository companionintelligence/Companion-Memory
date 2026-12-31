import { randomUUID } from 'node:crypto';

import { NotFoundException } from '@nestjs/common';
import { DataSource, type QueryRunner, type Repository } from 'typeorm';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { DataDeletionAuditEntity } from '../../entities/DataDeletionAuditEntity';
import { DataDeletionService } from '../DataDeletionService';

const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[privacy/disconnect.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

describeWithDb(`Connection evidence and ownership (${availability.target})`, () => {
  let db: DataSource;
  let lock: SchemaLock | null = null;
  let runner: QueryRunner;
  let audit: Repository<DataDeletionAuditEntity>;
  let service: DataDeletionService;
  let owner: string;
  let other: string;
  const first = randomUUID();
  const second = randomUUID();
  const cleanOrphans = jest.fn();
  const cancelForConnection = jest.fn(async () => undefined);

  beforeAll(async () => {
    db = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(ENV),
      entities: [DataDeletionAuditEntity],
      synchronize: false,
    });
    await db.initialize();
    lock = await acquireSchemaWriteLock(db, 'privacy/disconnect.integration');
  });

  afterAll(async () => {
    await lock?.release();
    await db?.destroy();
  });

  beforeEach(async () => {
    runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
    owner = await createSyntheticTestUser((sql, params) => runner.query(sql, params), 'disconnect-owner');
    other = await createSyntheticTestUser((sql, params) => runner.query(sql, params), 'disconnect-other');
    const provider = randomUUID();
    await runner.query("INSERT INTO ci.providers (id, name) VALUES ($1, 'disconnect-spec')", [provider]);
    await runner.query(
      `INSERT INTO ci.connections (id, user_id, provider_id, name, active, external_id)
       VALUES ($1, $3, $4, 'First', true, 'first'), ($2, $3, $4, 'Second', true, 'second')`,
      [first, second, owner, provider],
    );

    // The service's transaction becomes a savepoint under the fixture. No
    // provider client or global orphan sweep ever touches a real account.
    cleanOrphans.mockReset();
    audit = runner.manager.getRepository(DataDeletionAuditEntity);
    service = new DataDeletionService(
      {
        transaction: runner.manager.transaction.bind(runner.manager),
        query: runner.query.bind(runner),
      } as unknown as DataSource,
      {
        findOne: async ({ where }: { where: { id: string; userId: string } }) => {
          const [row] = await runner.query(
            'SELECT id, provider_id AS "providerId" FROM ci.connections WHERE id = $1 AND user_id = $2',
            [where.id, where.userId],
          );

          return row;
        },
      } as never,
      audit,
      { getClientByProviderId: () => null } as never,
      { cleanOrphans } as never,
      {} as never,
      {} as never,
      { setContext: jest.fn(), log: jest.fn(), error: jest.fn() } as never,
      {} as never,
      {} as never,
      { cancelForConnection } as never,
    );
  });

  afterEach(async () => {
    await runner.rollbackTransaction();
    await runner.release();
  });

  const disconnect = (id: string = first) => service.disconnectConnection({ userId: owner }, id);
  const node = async (kind: string, userId: string, connection: string | null) => {
    const id = randomUUID();
    await runner.query(
      `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name, properties)
       VALUES ($1, $2, $3, 'fixture', jsonb_build_object('connection_id', $4::text))`,
      [id, kind, userId, connection],
    );

    return id;
  };

  const content = async (connection: string | null, user = owner, event: string | null = null) => {
    const id = await node('Content', user, connection);
    await runner.query(
      'INSERT INTO ci.content (id, user_id, connection_id, event_id) VALUES ($1, $2, $3, $4)',
      [id, user, connection, event],
    );

    return id;
  };

  const event = async (at: string, connection = first, user = owner) => {
    const id = await node('Event', user, connection);
    await runner.query(
      'INSERT INTO ci.events (event_id, user_id, start_time, connection_id) VALUES ($1, $2, $3, $4)',
      [id, user, at, connection],
    );

    return id;
  };

  const arrive = async (id: string, connection: string | null, table = 'content', user = owner) => {
    await runner.query(
      `INSERT INTO ci.record_sources
         (user_id, record_table, record_id, connection_id, source_type, source_system, source_id)
       VALUES ($1, $2, $3, $4, $5, 'fixture', $6)`,
      [user, table, id, connection, connection == null ? 'IMPORT' : 'ETL', randomUUID()],
    );
  };

  it('keeps other evidence and deletes the canonical row only after its final arrival leaves', async () => {
    const shared = await content(first);
    const imported = await content(first);
    const unlinked = await content(null);
    const unrelated = await content(null);
    const conflict = await content(second);
    await arrive(shared, first);
    await arrive(shared, second);
    await arrive(shared, second);
    await arrive(imported, first);
    await arrive(imported, null);
    await arrive(unlinked, first);
    await arrive(conflict, first);

    const a = await disconnect();
    expect(a.deletedCounts['ci.content']).toBe(1);
    expect(a.deletedCounts['ci.record_sources']).toBe(4);
    expect(a.retainedCounts['ci.content']).toBe(3);
    const remaining = () =>
      runner.query('SELECT id, connection_id FROM ci.content WHERE user_id = $1', [owner]);
    expect(await remaining()).toEqual(
      expect.arrayContaining([
        { id: shared, connection_id: null },
        { id: imported, connection_id: null },
        { id: unrelated, connection_id: null },
        { id: conflict, connection_id: second },
      ]),
    );
    expect(await runner.query('SELECT entity_id FROM ci.entities WHERE entity_id = $1', [unlinked])).toEqual(
      [],
    );

    const b = await disconnect(second);
    expect(b.deletedCounts['ci.content']).toBe(2);
    expect(b.deletedCounts['ci.record_sources']).toBe(2);
    expect(await remaining()).toHaveLength(2);
    expect(await runner.query('SELECT entity_id FROM ci.entities WHERE entity_id = $1', [shared])).toEqual(
      [],
    );
    expect(await runner.query('SELECT record_id FROM ci.record_sources WHERE user_id = $1', [owner])).toEqual(
      [{ record_id: imported }],
    );
    expect(
      await runner.query(
        'SELECT deleted_counts, total_deleted FROM ci.data_deletion_audit WHERE id = $1 AND subject_user_id = $2',
        [b.auditId, owner],
      ),
    ).toEqual([{ deleted_counts: b.deletedCounts, total_deleted: b.totalDeleted }]);
    await expect(disconnect(second)).rejects.toBeInstanceOf(NotFoundException);
    expect(cleanOrphans).toHaveBeenCalledTimes(2);
  });

  it('scopes both direct and ledger-only records even with malformed cross-account references', async () => {
    const owned = await content(first);
    const foreign = await content(first, other);
    await arrive(owned, null, 'content', other);
    await arrive(foreign, first, 'content', other);
    await arrive(foreign, first);
    await runner.query(
      "INSERT INTO ci.files (user_id, connection_id, content_type) VALUES ($1, $3, 'text/plain'), ($2, $3, 'text/plain')",
      [owner, other, first],
    );
    await runner.query(
      "INSERT INTO ci_etl.connection_sync_jobs (user_id, connection_id, endpoint_name, type) VALUES ($1, $3, 'Files', 'incremental'), ($2, $3, 'Contacts', 'incremental')",
      [owner, other, first],
    );

    await expect(service.disconnectConnection({ userId: other }, first)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const result = await disconnect();
    expect(result.deletedCounts).toMatchObject({
      'ci.content': 1,
      'ci.files': 1,
      'ci_etl.connection_sync_jobs': 1,
      'ci.record_sources': 1,
    });
    for (const table of ['ci.content', 'ci.files', 'ci_etl.connection_sync_jobs']) {
      expect(await runner.query(`SELECT user_id FROM ${table} WHERE connection_id = $1`, [first])).toEqual([
        { user_id: other },
      ]);
    }

    expect(
      await runner.query('SELECT record_id FROM ci.record_sources WHERE user_id = $1', [other]),
    ).toHaveLength(2);
    expect(
      await runner.query('SELECT owner_user_id FROM ci.entities WHERE entity_id = $1', [foreign]),
    ).toEqual([{ owner_user_id: other }]);
  });

  it('removes prior snapshots only for connection-marked graph subjects actually deleted', async () => {
    const removed = await node('Person', owner, first);
    const kept = await node('Concept', owner, second);
    const canonical = await node('Content', owner, first);
    const foreign = await node('Person', other, first);
    const edge = randomUUID();
    const keptEdge = randomUUID();
    await runner.query(
      `INSERT INTO ci.relationships
         (relationship_id, from_entity_id, to_entity_id, relationship_type, owner_user_id, properties)
       VALUES ($1, $3, $4, 'KNOWS', $5, jsonb_build_object('connection_id', $6::text)),
              ($2, $4, $3, 'KNOWS', $5, jsonb_build_object('connection_id', $7::text))`,
      [edge, keptEdge, kept, canonical, owner, first, second],
    );
    // Current installations use GraphDeltaWriter. Seed its history explicitly,
    // including a different owner's row for the very same subject id.
    await runner.query(
      `INSERT INTO ci.graph_deltas
         (node_type, entity_id, relationship_id, owner_user_id, change_type, changed_fields)
       SELECT kind, subject, rel, account, change, '{"properties":{"old":{"fixture":"prior"}}}'::jsonb
         FROM (VALUES
           ('entity', $1::uuid, NULL::uuid, $3::uuid, 'created'),
           ('entity', $1, NULL, $3, 'updated'),
           ('relationship', NULL, $2::uuid, $3, 'created'),
           ('relationship', NULL, $2, $3, 'updated'),
           ('entity', $1, NULL, $4::uuid, 'created'),
           ('entity', $5::uuid, NULL, $3, 'created'),
           ('entity', $6::uuid, NULL, $3, 'created'),
           ('relationship', NULL, $7::uuid, $3, 'created')
         ) AS history(kind, subject, rel, account, change)`,
      [removed, edge, owner, other, kept, canonical, keptEdge],
    );

    const result = await disconnect();

    expect(result.deletedCounts['ci.entities']).toBe(1);
    expect(result.deletedCounts['ci.relationships']).toBe(1);
    expect(result.deletedCounts['ci.graph_deltas']).toBeGreaterThanOrEqual(4);
    expect(
      await runner.query(
        'SELECT delta_id FROM ci.graph_deltas WHERE owner_user_id = $1 AND (entity_id = $2 OR relationship_id = $3)',
        [owner, removed, edge],
      ),
    ).toEqual([]);
    expect(
      await runner.query(
        `SELECT count(*)::int AS n FROM ci.graph_deltas
          WHERE changed_fields->'properties'->'old'->>'fixture' = 'prior'
            AND ((owner_user_id = $1 AND entity_id = $2)
              OR (owner_user_id = $3 AND (entity_id IN ($4, $5) OR relationship_id = $6)))`,
        [other, removed, owner, kept, canonical, keptEdge],
      ),
    ).toEqual([{ n: 4 }]);
    expect(
      await runner.query('SELECT entity_id FROM ci.entities WHERE entity_id = ANY($1::uuid[])', [
        [removed, kept, canonical, foreign],
      ]),
    ).toHaveLength(3);
    expect(
      await runner.query('SELECT relationship_id FROM ci.relationships WHERE relationship_id IN ($1, $2)', [
        edge,
        keptEdge,
      ]),
    ).toEqual([{ relationship_id: keptEdge }]);
  });

  it('visits late pages once, even when earlier rows were unlinked instead of deleted', async () => {
    await runner.query(
      `WITH nodes AS (
        INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name)
        SELECT gen_random_uuid(), 'Content', $1, 'fixture' FROM generate_series(1, 1005)
        RETURNING entity_id
      ), added AS (
        INSERT INTO ci.content (id, user_id, connection_id)
        SELECT entity_id, $1, $2 FROM nodes RETURNING id
      )
      INSERT INTO ci.record_sources
        (user_id, record_table, record_id, source_type, source_system, source_id)
      SELECT $1, 'content', id, 'ci.import', 'fixture', id::text FROM added ORDER BY added.id LIMIT 1001`,
      [owner, first],
    );
    const result = await disconnect();

    expect(result.retainedCounts['ci.content']).toBe(1001);
    expect(result.deletedCounts['ci.content']).toBe(4);
    expect(
      await runner.query(
        'SELECT count(*)::int AS n FROM ci.content WHERE user_id = $1 AND connection_id IS NULL',
        [owner],
      ),
    ).toEqual([{ n: 1001 }]);
  });

  const file = async (userId: string, connection: string | null, parent: string | null = null) => {
    const id = randomUUID();
    await runner.query(
      "INSERT INTO ci.files (id, user_id, connection_id, parent_id, content_type) VALUES ($1, $2, $3, $4, 'text/plain')",
      [id, userId, connection, parent],
    );

    return id;
  };

  const chunk = async (fileId: string, userId: string) => {
    const id = randomUUID();
    await runner.query(
      `INSERT INTO ci.file_chunks (id, file_id, user_id, chunk_index, content, parser_name, parser_version, chunker_version)
       VALUES ($1, $2, $3, 0, 'fixture', 'fixture', 'v1', 'v1')`,
      [id, fileId, userId],
    );
    await runner.query(
      "INSERT INTO ci_search.embeddings (id, entity_type, entity_id, user_id) VALUES (gen_random_uuid(), 'file-chunk', $1, $2)",
      [id, userId],
    );

    await runner.query(
      "INSERT INTO ci_search.index_skips (entity_type, entity_id, reason) VALUES ('file-chunk', $1, 'fixture')",
      [id],
    );

    return id;
  };

  it('removes a pointer and its chunk index but detaches a different source with its subtree intact', async () => {
    const root = await file(owner, first);
    const preview = await file(owner, null, root);
    const kept = await file(owner, second, preview);
    const keptPreview = await file(owner, null, kept);
    await chunk(preview, owner);
    const keptChunk = await chunk(keptPreview, owner);

    const result = await disconnect();

    expect(result.deletedCounts['ci.files']).toBe(2);
    expect(result.deletedCounts['ci.file_chunks']).toBe(1);
    expect(result.deletedCounts['ci_search.embeddings']).toBe(1);
    expect(result.deletedCounts['ci_search.index_skips']).toBe(1);
    expect(
      await runner.query('SELECT entity_id FROM ci_search.index_skips WHERE entity_id = $1', [keptChunk]),
    ).toHaveLength(1);
    expect(await runner.query('SELECT id, parent_id FROM ci.files WHERE user_id = $1', [owner])).toEqual(
      expect.arrayContaining([
        { id: kept, parent_id: null },
        { id: keptPreview, parent_id: kept },
      ]),
    );
    expect(
      await runner.query('SELECT entity_id FROM ci_search.embeddings WHERE user_id = $1', [owner]),
    ).toEqual([{ entity_id: keptChunk }]);
  });

  it.each(['variant', 'chunk'])('aborts before cascading to a different account’s %s', async (kind) => {
    const root = await file(owner, first);
    const preview = await file(owner, null, root);
    if (kind === 'variant') {
      await file(other, null, preview);
    } else {
      await chunk(preview, other);
    }

    await expect(disconnect()).rejects.toThrow('derivatives owned by another account');
    expect(await runner.query('SELECT id FROM ci.files WHERE id = $1', [root])).toHaveLength(1);
    expect(cleanOrphans).not.toHaveBeenCalled();
    // Paused rather than only inactive: a paused connection is still listed, to delete it again.
    expect(
      await runner.query(
        'SELECT active, sync_paused_at IS NOT NULL AS paused FROM ci.connections WHERE id = $1',
        [first],
      ),
    ).toEqual([{ active: false, paused: true }]);
  });

  describe('what a job stores after the connection was deleted', () => {
    const message = async (connection: string) => {
      const id = await node('Communication', owner, connection);
      await runner.query(
        `INSERT INTO ci.communications (id, time, user_id, connection_id, communication_type, direction, content)
         VALUES ($1, now(), $2, $3, 'email', 'inbound', 'fixture')`,
        [id, owner, connection],
      );
      await arrive(id, connection, 'communications');

      return id;
    };

    /** One row in every place that names a connection. */
    const storeEverywhere = async (connection: typeof first) => {
      const person = await node('Person', owner, connection);
      const topic = await node('Concept', owner, null);
      await message(connection);
      await arrive(await content(connection), connection);
      await arrive(await event('2026-12-01T10:00:00Z', connection), connection, 'events');
      await file(owner, connection);
      await runner.query(
        `INSERT INTO ci_etl.connection_sync_jobs (user_id, connection_id, endpoint_name, type)
         VALUES ($1, $2, 'Files', 'incremental')`,
        [owner, connection],
      );
      await runner.query(
        `INSERT INTO ci.relationships
           (relationship_id, from_entity_id, to_entity_id, relationship_type, owner_user_id, properties)
         VALUES (gen_random_uuid(), $1, $2, 'KNOWS', $3, jsonb_build_object('connection_id', $4::text))`,
        [person, topic, owner, connection],
      );
    };

    const PLACES = {
      'ci.communications': 'connection_id',
      'ci.content': 'connection_id',
      'ci.events': 'connection_id',
      'ci.files': 'connection_id',
      'ci.record_sources': 'connection_id',
      'ci_etl.connection_sync_jobs': 'connection_id',
      'ci.entities': "properties->>'connection_id'",
      'ci.relationships': "properties->>'connection_id'",
    };

    /** The places that still name the connection. */
    const naming = async (connection: string) => {
      const found: string[] = [];
      for (const [table, column] of Object.entries(PLACES)) {
        const rows = await runner.query(`SELECT 1 FROM ${table} WHERE ${column} = $1 LIMIT 1`, [connection]);
        if (rows.length > 0) {
          found.push(table);
        }
      }

      return found;
    };

    it('goes when the job asks, by the rules of the deletion', async () => {
      await disconnect();
      await storeEverywhere(first);
      await storeEverywhere(second);
      const shared = await content(first);
      await arrive(shared, first);
      await arrive(shared, null);
      expect(await naming(first)).toEqual(Object.keys(PLACES));

      const deleted = await service.purgeLateRows(owner, first);

      expect(await naming(first)).toEqual([]);
      expect(await naming(second)).toEqual(Object.keys(PLACES));
      expect(await runner.query('SELECT connection_id FROM ci.content WHERE id = $1', [shared])).toEqual([
        { connection_id: null },
      ]);
      expect(cancelForConnection).toHaveBeenLastCalledWith({ userId: owner }, first);
      expect(
        await runner.query(
          `SELECT total_deleted, token_revoked FROM ci.data_deletion_audit
            WHERE connection_id = $1 AND subject_user_id = $2 ORDER BY id DESC LIMIT 1`,
          [first, owner],
        ),
      ).toEqual([{ total_deleted: deleted, token_revoked: null }]);
      expect(await service.purgeLateRows(owner, first)).toBe(0);
    });

    it('is not touched while the connection exists, or once the account has ended', async () => {
      await storeEverywhere(first);
      expect(await service.purgeLateRows(owner, first)).toBe(0);
      expect(await naming(first)).toEqual(Object.keys(PLACES));

      await disconnect();
      await storeEverywhere(first);
      await runner.query('UPDATE ci.users SET deleted_at = now() WHERE id = $1', [owner]);
      expect(await service.purgeLateRows(owner, first)).toBe(0);
      expect(await naming(first)).toEqual(Object.keys(PLACES));
    });

    it('is found by the nightly sweep wherever it is, and an unknown id is left alone', async () => {
      const script = randomUUID();
      await disconnect();
      await storeEverywhere(first);
      await storeEverywhere(second);
      await storeEverywhere(script);

      await service.purgeDeletedConnections();

      expect(await naming(first)).toEqual([]);
      expect(await naming(second)).toEqual(Object.keys(PLACES));
      expect(await naming(script)).toEqual(Object.keys(PLACES));
    });

    it('is found after the deletion of a connection that had nothing yet', async () => {
      const { deletedCounts } = await disconnect();
      expect(deletedCounts).toMatchObject({ 'ci.content': 0, 'ci.events': 0 });
      await storeEverywhere(first);

      await service.purgeDeletedConnections();

      expect(await naming(first)).toEqual([]);
    });

    it('leaves what a deletion by v2026.8.26 had kept, however recent it is', async () => {
      // That release said "Data from this connection will not be deleted", and migration
      // 20260827185926 gave the events and photos it kept the id of the deleted connection.
      // A server that skipped the releases in between can have made it yesterday.
      await disconnect();
      await runner.query(
        `UPDATE ci.data_deletion_audit SET deleted_counts = '{"ci.communications": 2, "ci.connections": 1}'
          WHERE connection_id = $1`,
        [first],
      );
      await storeEverywhere(first);

      await service.purgeDeletedConnections();

      expect(await naming(first)).toEqual(Object.keys(PLACES));
    });
  });

  it('applies the same final-source rule to text connection ids on communications', async () => {
    const id = await node('Communication', owner, first);
    await runner.query(
      `INSERT INTO ci.communications (id, time, user_id, connection_id, communication_type, direction, content)
       VALUES ($1, now(), $2, $3, 'email', 'inbound', 'fixture')`,
      [id, owner, first],
    );
    await runner.query(
      `INSERT INTO ci.graph_deltas (node_type, entity_id, entity_type, change_type, changed_fields, owner_user_id)
       VALUES ('entity', $1, 'Communication', 'created', '{}'::jsonb, $2)`,
      [id, owner],
    );
    await runner.query(
      `INSERT INTO ci_search.vectors (id, entity_type, entity_id, vector, user_id)
       VALUES (gen_random_uuid(), 'communication', $1, to_tsvector('simple', 'fixture'), $2)`,
      [id, owner],
    );
    await runner.query(
      `INSERT INTO ci.identifier_claims (owner_user_id, subject_type, subject_id, role, kind, value_normalized)
       VALUES ($1, 'communication', $2, 'from', 'email', 'sender@example.invalid')`,
      [owner, id],
    );
    await arrive(id, second, 'communications');
    // PostgreSQL accepts equivalent uppercase UUID input, but the legacy direct link is text.
    await disconnect(first.toUpperCase());
    expect(await runner.query('SELECT connection_id FROM ci.communications WHERE id = $1', [id])).toEqual([
      { connection_id: null },
    ]);
    const result = await disconnect(second);

    expect(result.deletedCounts['ci.graph_deltas']).toBeGreaterThanOrEqual(1);
    expect(result.deletedCounts['ci_search.vectors']).toBe(1);
    expect(result.deletedCounts['ci.identifier_claims']).toBe(1);
    expect(await runner.query('SELECT id FROM ci.communications WHERE id = $1', [id])).toEqual([]);
  });

  it('frees the address of a contact that leaves with its connection', async () => {
    const contact = await node('Person', owner, first);
    const keptContact = await node('Person', owner, second);
    for (const [id, mail] of [
      [contact, 'gone@example.invalid'],
      [keptContact, 'kept@example.invalid'],
    ]) {
      await runner.query(
        `INSERT INTO ci.entity_identifiers (entity_id, owner_user_id, kind, value_normalized, raw_value)
         VALUES ($1, $2, 'email', $3, $3)`,
        [id, owner, mail],
      );
    }

    const text = await node('Communication', owner, null);
    await runner.query(
      `INSERT INTO ci.communications (id, time, user_id, communication_type, direction, content, from_entity_id, to_entity_ids)
       VALUES ($1, now(), $2, 'chat', 'inbound', 'fixture', $3, $4::uuid[])`,
      [text, owner, contact, [contact, keptContact]],
    );
    await disconnect();
    const [left] = await runner.query(
      'SELECT from_entity_id AS f, to_entity_ids AS t FROM ci.communications WHERE id = $1',
      [text],
    );
    expect(left).toEqual({ f: null, t: [keptContact] });
    expect(await runner.query('SELECT 1 FROM ci.entities WHERE entity_id = $1', [contact])).toEqual([]);
    const held = await runner.query(
      'SELECT value_normalized AS v FROM ci.entity_identifiers WHERE owner_user_id = $1 ORDER BY 1',
      [owner],
    );
    expect(held).toEqual([{ v: 'kept@example.invalid' }]);
  });

  it('detaches evidenced children, clears HBPE links, and requeues only deleted UTC days', async () => {
    const doomed = await event('2023-01-03T01:00Z');
    await event('2023-01-03T02:00Z');
    const retained = await event('2023-04-07T01:00Z');
    await arrive(retained, second, 'events');
    const child = await content(null, owner, doomed);
    const independent = await content(first, owner, doomed);
    await arrive(independent, null);
    const [{ cluster_id: l1 }] = await runner.query(
      "INSERT INTO hbpe.l1_clusters (user_id, l0_class, label, member_count) VALUES ($1, 'x', 'fixture', 2) RETURNING cluster_id",
      [owner],
    );
    const [{ cluster_id: l2 }] = await runner.query(
      "INSERT INTO hbpe.l2_clusters (user_id, l0_class, l1_cluster_id, label, member_count) VALUES ($1, 'x', $2, 'fixture', 2) RETURNING cluster_id",
      [owner, l1],
    );
    await runner.query(
      'INSERT INTO hbpe.l1_event_cluster (event_id, cluster_id, similarity) VALUES ($1, $3, 0.9), ($2, $3, 0.9)',
      [doomed, retained, l1],
    );
    await runner.query(
      'INSERT INTO hbpe.l2_content_cluster (content_id, cluster_id, similarity) VALUES ($1, $3, 0.9), ($2, $3, 0.9)',
      [child, independent, l2],
    );
    await runner.query(
      "INSERT INTO hbpe.content_context (content_id, user_id, l0_class, l1_cluster_id) VALUES ($1, $2, 'x', $3)",
      [child, owner, l1],
    );
    await runner.query(
      `INSERT INTO hbpe.reserialize_days (user_id, date, reason, queued_at)
       VALUES ($1, '2023-01-03', 'seed', '2099-01-01T00:00Z'), ($2, '2023-01-03', 'other', now())`,
      [owner, other],
    );

    const result = await disconnect();
    expect(result.deletedCounts['ci.events']).toBe(2);
    expect(result.deletedCounts['ci.content']).toBe(1);
    expect(await runner.query('SELECT id, event_id FROM ci.content WHERE user_id = $1', [owner])).toEqual([
      { id: independent, event_id: null },
    ]);
    expect(
      await runner.query('SELECT event_id FROM hbpe.l1_event_cluster WHERE cluster_id = $1', [l1]),
    ).toEqual([{ event_id: retained }]);
    expect(
      await runner.query('SELECT content_id FROM hbpe.l2_content_cluster WHERE cluster_id = $1', [l2]),
    ).toEqual([{ content_id: independent }]);
    const days = () =>
      runner.query(
        "SELECT date::text, reason, queued_at > '2099-01-01T00:00Z' AS bumped FROM hbpe.reserialize_days WHERE user_id = $1 ORDER BY date",
        [owner],
      );
    expect(await days()).toEqual([{ date: '2023-01-03', reason: 'event_changed', bumped: true }]);
    expect(
      await runner.query('SELECT reason FROM hbpe.reserialize_days WHERE user_id = $1', [other]),
    ).toEqual([{ reason: 'other' }]);

    await disconnect(second);
    expect(await days()).toHaveLength(2);
    expect(
      await runner.query('SELECT member_count FROM hbpe.l1_clusters WHERE cluster_id = $1', [l1]),
    ).toEqual([{ member_count: 0 }]);
    expect(
      await runner.query('SELECT member_count FROM hbpe.l2_clusters WHERE cluster_id = $1', [l2]),
    ).toEqual([{ member_count: 1 }]);
  });

  it('invalidates L2 tokens on a surviving event only when its linked content loses final evidence', async () => {
    const parent = await event('2023-05-02T01:00Z', second);
    const unchanged = await event('2023-05-03T01:00Z', second);
    const foreign = await event('2023-05-04T01:00Z', second, other);
    const deleted = await content(first, owner, parent);
    await content(first, owner, parent);
    await content(first, owner, foreign);
    const kept = await content(first, owner, unchanged);
    await arrive(kept, null);
    const [{ cluster_id: l1 }] = await runner.query(
      "INSERT INTO hbpe.l1_clusters (user_id, l0_class, label) VALUES ($1, 'x', 'fixture') RETURNING cluster_id",
      [owner],
    );
    const [{ cluster_id: l2 }] = await runner.query(
      "INSERT INTO hbpe.l2_clusters (user_id, l0_class, l1_cluster_id, label, member_count) VALUES ($1, 'x', $2, 'fixture', 1) RETURNING cluster_id",
      [owner, l1],
    );
    await runner.query(
      'INSERT INTO hbpe.l2_content_cluster (content_id, cluster_id, similarity) VALUES ($1, $2, 0.9)',
      [deleted, l2],
    );
    await runner.query(
      "INSERT INTO hbpe.reserialize_days (user_id, date, reason, queued_at) VALUES ($1, '2023-05-02', 'seed', '2099-01-01T00:00Z')",
      [owner],
    );

    const result = await disconnect();
    expect(result.deletedCounts['ci.content']).toBe(3);
    expect(await runner.query('SELECT event_id FROM ci.events WHERE event_id = $1', [parent])).toHaveLength(
      1,
    );
    expect(await runner.query('SELECT id FROM ci.content WHERE user_id = $1', [owner])).toEqual([
      { id: kept },
    ]);
    expect(
      await runner.query('SELECT content_id FROM hbpe.l2_content_cluster WHERE cluster_id = $1', [l2]),
    ).toEqual([]);
    expect(
      await runner.query(
        "SELECT date::text, user_id, queued_at > '2099-01-01T00:00Z' AS bumped FROM hbpe.reserialize_days WHERE user_id IN ($1, $2)",
        [owner, other],
      ),
    ).toEqual([{ date: '2023-05-02', user_id: owner, bumped: true }]);
  });

  it.each(['event', 'content', 'context'])(
    'refuses a foreign HBPE %s link before changing another account',
    async (kind) => {
      const id = kind === 'event' ? await event('2023-05-02T01:00Z') : await content(first);
      const [{ cluster_id: l1 }] = await runner.query(
        "INSERT INTO hbpe.l1_clusters (user_id, l0_class, label, member_count) VALUES ($1, 'x', 'fixture', 1) RETURNING cluster_id",
        [other],
      );
      if (kind === 'event') {
        await runner.query(
          'INSERT INTO hbpe.l1_event_cluster (event_id, cluster_id, similarity) VALUES ($1, $2, 0.9)',
          [id, l1],
        );
      } else if (kind === 'content') {
        const [{ cluster_id: l2 }] = await runner.query(
          "INSERT INTO hbpe.l2_clusters (user_id, l0_class, l1_cluster_id, label, member_count) VALUES ($1, 'x', $2, 'fixture', 1) RETURNING cluster_id",
          [other, l1],
        );
        await runner.query(
          'INSERT INTO hbpe.l2_content_cluster (content_id, cluster_id, similarity) VALUES ($1, $2, 0.9)',
          [id, l2],
        );
      } else {
        await runner.query(
          "INSERT INTO hbpe.content_context (content_id, user_id, l0_class, l1_cluster_id) VALUES ($1, $2, 'x', $3)",
          [id, other, l1],
        );
      }

      await expect(disconnect()).rejects.toThrow('HBPE links owned by another account');
      expect(
        await runner.query('SELECT member_count FROM hbpe.l1_clusters WHERE cluster_id = $1', [l1]),
      ).toEqual([{ member_count: 1 }]);
      expect(await runner.query('SELECT id FROM ci.connections WHERE id = $1', [first])).toHaveLength(1);
      expect(
        await runner.query('SELECT date FROM hbpe.reserialize_days WHERE user_id = $1', [owner]),
      ).toEqual([]);
      expect(cleanOrphans).not.toHaveBeenCalled();
    },
  );

  it('aborts before cascading across an owner boundary', async () => {
    const parent = await event('2023-03-06T13:00Z');
    const child = await content(null, other, parent);
    await expect(disconnect()).rejects.toThrow('content owned by another account');
    expect(await runner.query('SELECT event_id FROM ci.content WHERE id = $1', [child])).toEqual([
      { event_id: parent },
    ]);
    expect(cleanOrphans).not.toHaveBeenCalled();
  });

  it('rolls back all database work, including the queue, when the audit cannot be saved', async () => {
    const id = await event('2023-03-06T13:00Z');
    await arrive(id, first, 'events');
    const marked = await node('Person', owner, first);
    const [{ delta_id: delta }] = await runner.query(
      `INSERT INTO ci.graph_deltas (node_type, entity_id, owner_user_id, change_type)
       VALUES ('entity', $1, $2, 'created') RETURNING delta_id`,
      [marked, owner],
    );
    jest.spyOn(audit, 'create').mockImplementationOnce(() => {
      throw new Error('audit failure');
    });

    await expect(disconnect()).rejects.toThrow('audit failure');
    expect(await runner.query('SELECT delta_id FROM ci.graph_deltas WHERE delta_id = $1', [delta])).toEqual([
      { delta_id: delta },
    ]);
    expect(
      await runner.query('SELECT entity_id FROM ci.entities WHERE entity_id = $1', [marked]),
    ).toHaveLength(1);
    expect(await runner.query('SELECT id FROM ci.connections WHERE id = $1', [first])).toHaveLength(1);
    expect(await runner.query('SELECT event_id FROM ci.events WHERE event_id = $1', [id])).toHaveLength(1);
    expect(await runner.query('SELECT entity_id FROM ci.entities WHERE entity_id = $1', [id])).toHaveLength(
      1,
    );
    expect(
      await runner.query('SELECT record_id FROM ci.record_sources WHERE record_id = $1', [id]),
    ).toHaveLength(1);
    expect(await runner.query('SELECT date FROM hbpe.reserialize_days WHERE user_id = $1', [owner])).toEqual(
      [],
    );
    expect(cleanOrphans).not.toHaveBeenCalled();
  });
});
