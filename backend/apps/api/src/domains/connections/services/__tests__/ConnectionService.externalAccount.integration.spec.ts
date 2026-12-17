import { DataSource, type QueryRunner } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, resolveConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { ConnectionEntity } from '../../entities/ConnectionEntity';
import { ProviderEntity } from '../../entities/ProviderEntity';
import { ConnectionService } from '../ConnectionService';

/**
 * `externalAccountHeldByAnotherUser` — REAL POSTGRES.
 *
 * Connecting Signal refuses a number another account on the appliance already connected, so two
 * accounts never pull (and split) one person's messages. The check is the one query in the
 * connections service that deliberately looks past the caller, so its shape is pinned against
 * the real schema: another account's row counts, active or not; the caller's own does not; a
 * different number or provider does not.
 *
 * Coverage must stay on the caller's side of this boundary even when a source or sync
 * job row points at a connection belonging to the other user.
 *
 * Every test runs in one transaction on one connection and rolls back.
 */
const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[ConnectionService.externalAccount.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const NUMBER = '+15550001111';

describeWithDb(`ConnectionService account boundaries (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let runner: QueryRunner;
  let service: ConnectionService;
  let owner: string;
  let member: string;
  let signal: string;
  let other: string;

  const connect = async (userId: string, providerId: string, externalId: string, active = true) => {
    const id = uuidv7();
    await runner.query(
      `INSERT INTO ci.connections (id, user_id, provider_id, name, active, external_id)
       VALUES ($1, $2, $3, 'Signal', $4, $5)`,
      [id, userId, providerId, active, externalId],
    );

    return id;
  };

  beforeAll(async () => {
    const resolved = resolveConnection(ENV);

    if (resolved == null) {
      throw new Error('availability said yes but no connection resolved');
    }

    dataSource = new DataSource({
      type: 'postgres',
      ...(resolved.url != null
        ? { url: resolved.url }
        : {
            host: resolved.host,
            port: resolved.port,
            username: resolved.username,
            password: resolved.password,
            database: resolved.database,
          }),
      entities: [ConnectionEntity, ProviderEntity, UserEntity],
      synchronize: false,
    });
    await dataSource.initialize();

    schemaLock = await acquireSchemaWriteLock(dataSource, 'ConnectionService.externalAccount');
  });

  afterAll(async () => {
    await schemaLock?.release();
    await dataSource?.destroy();
  });

  beforeEach(async () => {
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();

    owner = await createSyntheticTestUser(
      (sql, params) => runner.query(sql, params),
      'external-account-owner',
    );
    member = await createSyntheticTestUser(
      (sql, params) => runner.query(sql, params),
      'external-account-member',
    );
    signal = uuidv7();
    other = uuidv7();
    await runner.query(`INSERT INTO ci.providers (id, name) VALUES ($1, 'signal'), ($2, 'other')`, [
      signal,
      other,
    ]);

    service = new ConnectionService(runner.manager.getRepository(ConnectionEntity));
  });

  afterEach(async () => {
    await runner.rollbackTransaction();
    await runner.release();
  });

  it("sees another account's connection to the number, active or not", async () => {
    await connect(owner, signal, NUMBER, false);

    expect(await service.externalAccountHeldByAnotherUser(member, signal, NUMBER)).toBe(true);
  });

  it("does not count the caller's own connection", async () => {
    await connect(member, signal, NUMBER);

    expect(await service.externalAccountHeldByAnotherUser(member, signal, NUMBER)).toBe(false);
  });

  it('does not count a different number or a different provider', async () => {
    await connect(owner, signal, '+15550002222');
    await connect(owner, other, NUMBER);

    expect(await service.externalAccountHeldByAnotherUser(member, signal, NUMBER)).toBe(false);
  });

  it('counts each live record once per active account, including a second arrival of an import', async () => {
    const first = await connect(owner, signal, 'first');
    const second = await connect(owner, signal, 'second');
    await connect(owner, signal, 'paused', false);
    await connect(member, signal, 'theirs');
    const content = uuidv7();
    const imported = uuidv7();
    const foreign = uuidv7();
    await runner.query(
      `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name) VALUES
         ($1, 'Content', $4, 'from sync'), ($2, 'Content', $4, 'from import'), ($3, 'Content', $5, 'foreign')`,
      [content, imported, foreign, owner, member],
    );
    await runner.query(
      `INSERT INTO ci.content (id, user_id, connection_id) VALUES
         ($1, $4, $6), ($2, $4, NULL), ($3, $5, $6)`,
      [content, imported, foreign, owner, member, first],
    );
    await runner.query(
      `INSERT INTO ci.record_sources
         (user_id, record_table, record_id, connection_id, source_type, source_system, source_id) VALUES
         ($1, 'content', $2, $5, 'ETL', 'coverage', 'direct'),
         ($1, 'content', $3, $5, 'ETL', 'coverage', 'arrival'),
         ($1, 'content', $3, $5, 'ETL', 'coverage', 'another'),
         ($1, 'content', $4, $5, 'ETL', 'coverage', 'wrong-owner'),
         ($1, 'content', $7, $5, 'ETL', 'coverage', 'stale'),
         ($8, 'content', $3, $6, 'ETL', 'coverage', 'foreign-arrival')`,
      [owner, content, imported, foreign, first, second, uuidv7(), member],
    );
    await runner.query(
      `INSERT INTO ci.files (user_id, connection_id, content_type, deleted_at) VALUES
         ($1, $2, 'text/plain', NULL), ($1, $2, 'text/plain', now()), ($3, $2, 'text/plain', NULL)`,
      [owner, first, member],
    );

    const accounts = await service.coverage({ userId: owner });

    expect(accounts).toHaveLength(2);
    expect(accounts.find((a) => a.connectionId === first)).toMatchObject({
      total: 3,
      records: [
        { kind: 'content', count: 2 },
        { kind: 'files', count: 1 },
      ],
    });
    expect(accounts.find((a) => a.connectionId === second)).toMatchObject({ total: 0, records: [] });
  });

  it('scopes cloud transfer bytes to downloaded revisions for the current owner', async () => {
    const id = await connect(owner, signal, 'files');
    await runner.query(
      `INSERT INTO ci_etl.cloud_file_ingests
    (user_id,connection_id,provider,external_file_id,revision,byte_size,status)
    VALUES ($1,$2,'google_drive','a','1',32768,'downloaded'),
           ($1,$2,'google_drive','b','2',1234,'failed'),
           ($3,$2,'google_drive','c','1',1234,'downloaded')`,
      [owner, id, member],
    );
    expect(await service.coverage({ userId: owner })).toMatchObject([
      { connectionId: id, downloads: { files: 1, bytes: 32768, failed: 1, stagedBytes: 0 } },
    ]);
  });

  it('counts cloud import runs separately by owner and origin, including queued and running runs', async () => {
    const first = await connect(owner, signal, 'first');
    const second = await connect(owner, signal, 'second');
    const paused = await connect(owner, signal, 'paused', false);
    const theirs = await connect(member, signal, 'theirs');
    await runner.query(
      `INSERT INTO ci_import.import_runs (user_id, origin_connection_id, source, status) VALUES
         ($1, $2, 'connections', 'completed'), ($1, $2, 'connections', 'completed'),
         ($1, $2, 'connections', 'partial'), ($1, $2, 'connections', 'failed'),
         ($1, $2, 'connections', 'cancelled'), ($1, $2, 'connections', 'queued'),
         ($1, $2, 'connections', 'running'), ($1, $3, 'connections', 'failed'),
         ($1, $4, 'connections', 'failed'), ($1, $5, 'connections', 'failed'),
         ($6, $2, 'connections', 'failed'), ($1, NULL, 'wizard', 'completed')`,
      [owner, first, second, paused, theirs, member],
    );

    const accounts = await service.coverage({ userId: owner });

    expect(accounts).toHaveLength(2);
    expect(accounts.find((a) => a.connectionId === first)).toMatchObject({
      total: 0,
      records: [],
      imports: { total: 7, completed: 2, partial: 1, failed: 1, cancelled: 1 },
    });
    expect(accounts.find((a) => a.connectionId === second)).toMatchObject({
      total: 0,
      imports: { total: 1, completed: 0, partial: 0, failed: 1, cancelled: 0 },
    });
  });

  it('keeps pending transforms and failed backfills distinct from a successful poll', async () => {
    const id = await connect(owner, signal, 'first');
    await runner.query(
      `UPDATE ci.connections SET active_endpoints = '["Mail","Contacts","Files","Posts"]' WHERE id = $1`,
      [id],
    );
    await runner.query(
      `INSERT INTO ci_etl.connection_sync_jobs
         (user_id, connection_id, endpoint_name, type, status, completed_at, fetched_by_executor, last_transformed, error)
       VALUES
         ($1, $2, 'Mail', 'historical', 'failed', now() - interval '1 day', false, NULL, NULL),
         ($1, $2, 'Mail', 'incremental', 'success', now(), true, now(), NULL),
         ($1, $2, 'Posts', 'incremental', 'failed', now() - interval '1 day', false, NULL, NULL),
         ($1, $2, 'Posts', 'incremental', 'success', now(), true, now(), NULL),
         ($1, $2, 'Contacts', 'incremental', 'success', now(), true, NULL, '{"transformDeferred":true}'),
         ($1, $2, 'Files', 'incremental', 'success', now(), true, now(), '{"transformError":"private"}'),
         ($1, $2, 'Disabled', 'incremental', 'failed', now(), false, NULL, NULL),
         ($3, $2, 'Posts', 'historical', 'failed', now(), false, NULL, NULL)`,
      [owner, id, member],
    );

    expect(await service.coverage({ userId: owner })).toEqual([
      {
        connectionId: id,
        total: 0,
        records: [],
        imports: { total: 0, completed: 0, partial: 0, failed: 0, cancelled: 0 },
        lastSyncedAt: expect.any(String),
        lastFailureAt: expect.any(String),
        syncing: true,
        deferred: 1,
        downloads: null,
        failedEndpoints: ['Files', 'Mail'],
      },
    ]);
  });

  it('clears a transport warning on a newer fetch without advancing the stored sync time', async () => {
    const id = await connect(owner, signal, 'fetch-recovered');
    await runner.query(`UPDATE ci.connections SET active_endpoints = '["Drive"]' WHERE id = $1`, [id]);
    const synced = new Date('2026-01-01T10:00:00Z');
    const failed = new Date('2026-01-01T11:00:00Z');
    await runner.query(
      `INSERT INTO ci_etl.connection_sync_jobs
         (user_id, connection_id, endpoint_name, type, status, completed_at, fetched_by_executor, last_transformed, error)
       VALUES
         ($1, $2, 'Drive', 'historical', 'success', $3, true, $3, NULL),
         ($1, $2, 'Drive', 'historical', 'failed', $3, false, NULL, '{"error":"terminated"}'),
         ($1, $2, 'Drive', 'historical', 'failed', $4, false, NULL, '{"error":"fetch failed"}'),
         ($1, $2, 'Drive', 'historical', 'success', $5, true, NULL, '{"transformDeferred":true}')`,
      [owner, id, synced, failed, new Date('2026-01-01T12:00:00Z')],
    );

    expect(await service.coverage({ userId: owner })).toMatchObject([
      {
        failedEndpoints: [],
        syncing: true,
        deferred: 1,
        lastFailureAt: failed.toISOString(),
        lastSyncedAt: synced.toISOString(),
      },
    ]);
  });

  it('keeps unresolved errors when later pending fetches cannot prove recovery', async () => {
    const id = await connect(owner, signal, 'pending');
    await runner.query(
      `UPDATE ci.connections SET active_endpoints = '["Drive","Files","Mail","Posts","Contacts"]' WHERE id = $1`,
      [id],
    );
    await runner.query(
      `INSERT INTO ci_etl.connection_sync_jobs
         (user_id, connection_id, endpoint_name, type, status, completed_at, fetched_by_executor, last_transformed, error)
       VALUES
         ($1, $2, 'Drive', 'historical', 'failed', $3, false, NULL, '{"error":"HTTP 403"}'),
         ($1, $2, 'Drive', 'historical', 'failed', $4, false, NULL, '{"error":"fetch failed"}'),
         ($1, $2, 'Drive', 'historical', 'success', $5, true, NULL, NULL),
         ($1, $2, 'Files', 'historical', 'success', $3, true, $3, '{"transformError":"failed"}'),
         ($1, $2, 'Files', 'historical', 'success', $5, true, NULL, NULL),
         ($1, $2, 'Mail', 'historical', 'failed', $4, false, NULL, '{"error":"fetch failed"}'),
         ($1, $2, 'Mail', 'incremental', 'success', $5, true, NULL, NULL),
         ($1, $2, 'Posts', 'historical', 'failed', $4, false, NULL, '{"error":"fetch failed"}'),
         ($1, $2, 'Posts', 'historical', 'success', $5, false, NULL, NULL),
         ($1, $2, 'Contacts', 'historical', 'failed', $4, false, NULL, '{"error":"fetch failed"}'),
         ($1, $2, 'Contacts', 'historical', 'success', $4, true, NULL, NULL)`,
      [
        owner,
        id,
        new Date('2026-01-01T10:00:00Z'),
        new Date('2026-01-01T11:00:00Z'),
        new Date('2026-01-01T12:00:00Z'),
      ],
    );

    expect(await service.coverage({ userId: owner })).toMatchObject([
      {
        failedEndpoints: ['Contacts', 'Drive', 'Files', 'Mail', 'Posts'],
        syncing: true,
        lastSyncedAt: null,
      },
    ]);
  });

  it('retains only explicit pauses and resumes only the owner’s same authorized grant', async () => {
    const id = await connect(owner, other, 'account');
    await connect(owner, other, 'abandoned', false);
    await runner.query("UPDATE ci.providers SET auth_type='oauth2' WHERE id=$1", [other]);
    await runner.query(
      `UPDATE ci.connections SET needs_reauth=false, access_token='test-access',
                       refresh_token='test-refresh', sync_state='{"cursor":"kept"}', account_label='saved@example.invalid'
                       WHERE provider_id=$1`,
      [other],
    );
    expect(await service.syncControls({ userId: owner })).toEqual({ pausable: [id], paused: [] });
    await expect(service.setSyncPaused({ userId: member }, id, true)).rejects.toThrow();
    await service.setSyncPaused({ userId: owner }, id, true);
    const controls = await service.syncControls({ userId: owner });
    expect(controls).toEqual({
      pausable: [],
      paused: [
        expect.objectContaining({
          id,
          canResume: true,
          accountLabel: 'saved@example.invalid',
        }),
      ],
    });
    expect(JSON.stringify(controls)).not.toContain('test-access');
    expect(await service.coverage({ userId: owner })).toMatchObject([{ connectionId: id }]);
    await expect(service.setSyncPaused({ userId: member }, id, false)).rejects.toThrow();
    await runner.query('UPDATE ci.connections SET needs_reauth=true WHERE id=$1', [id]);
    await expect(service.setSyncPaused({ userId: owner }, id, false)).rejects.toThrow();
    await runner.query(
      'UPDATE ci.connections SET needs_reauth=false,revocation_pending_at=now() WHERE id=$1',
      [id],
    );
    expect(await service.syncControls({ userId: owner })).toEqual({ pausable: [], paused: [] });
    await expect(service.setSyncPaused({ userId: owner }, id, false)).rejects.toThrow();
    await runner.query('UPDATE ci.connections SET revocation_pending_at=NULL WHERE id=$1', [id]);
    await service.setSyncPaused({ userId: owner }, id, false);
    expect(
      await runner.query(
        'SELECT active,sync_paused_at,sync_state,refresh_token FROM ci.connections WHERE id=$1',
        [id],
      ),
    ).toEqual([
      { active: true, sync_paused_at: null, sync_state: { cursor: 'kept' }, refresh_token: 'test-refresh' },
    ]);
  });
});
