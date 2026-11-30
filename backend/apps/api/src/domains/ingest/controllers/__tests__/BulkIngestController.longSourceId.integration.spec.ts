import { randomBytes } from 'node:crypto';

import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { RequestContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import { BrowserActivityEntity, BrowserActivityService } from '@ci/domains/browser-activity';
import type { EventService } from '@ci/domains/events';
import { browserVisitIdentity } from '@ci/domains/memory';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { BulkIngestController } from '../BulkIngestController';

/**
 * `/v1/browser-activity` takes the producer's `source_id` as sent, and a
 * browser's holds the whole URL. The raw log and `ci.browser_activity` both
 * index it, so one long URL failed the whole batch.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated
 * database of your OWN, or run `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[ingest/BulkIngestController.longSourceId.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

describeWithDb(`/v1/browser-activity with a very long URL, in Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let controller: BulkIngestController;

  const userId = uuidv7();
  const context = { userId } as RequestContext;
  const request = { headers: {} } as Request;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [BrowserActivityEntity, UserEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'ingest/BulkIngestController.longSourceId');
    await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'IngestLongId', userId);

    const events = { send: jest.fn(async () => []) } as unknown as EventService;
    const logger = {
      setContext: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    } as unknown as LoggerService;
    const unused = {} as never;

    controller = new BulkIngestController(
      unused,
      unused,
      unused,
      new BrowserActivityService(dataSource.getRepository(BrowserActivityEntity), events, logger, dataSource),
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      dataSource,
      { schedule: jest.fn(async () => undefined) } as never,
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      for (const table of ['capture_events', 'record_sources', 'browser_activity']) {
        await dataSource.query(`DELETE FROM ci.${table} WHERE user_id = $1::uuid`, [userId]);
      }

      await dataSource.query('DELETE FROM ci.users WHERE id = $1::uuid', [userId]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('files the visit once, under the id the importer would give it', async () => {
    // Random, so Postgres cannot compress it under the index limit.
    const url = `https://example.com/redirect?state=${randomBytes(3000).toString('base64url')}`;
    const ms = Date.UTC(2026, 0, 5, 12, 0, 0);
    const record = {
      time: new Date(ms).toISOString(),
      url,
      action_type: 'visit',
      source_type: 'capture',
      source_system: 'chromium',
      // What the browser extension sends: the whole URL, unbounded.
      source_id: `visit:${ms}:${url}`,
    };

    await expect(controller.ingestBrowserActivity(context, request, { records: [record] })).resolves.toEqual(
      expect.objectContaining({ ingested: 1, duplicate: 0 }),
    );
    await expect(controller.ingestBrowserActivity(context, request, { records: [record] })).resolves.toEqual(
      expect.objectContaining({ ingested: 0, duplicate: 1 }),
    );

    const rows = await dataSource.query<Array<{ id: string; url: string; source_id: string }>>(
      'SELECT id, url, source_id FROM ci.browser_activity WHERE user_id = $1::uuid',
      [userId],
    );
    expect(rows).toEqual([
      { id: expect.any(String), url, source_id: browserVisitIdentity('chromium', url, ms).id },
    ]);

    // The raw log carries the same id, so the row it produced is linked to it.
    const log = await dataSource.query<Array<{ source_id: string; materialized_id: string | null }>>(
      'SELECT source_id, materialized_id FROM ci.capture_events WHERE user_id = $1::uuid',
      [userId],
    );
    expect(log).toEqual([{ source_id: rows[0].source_id, materialized_id: rows[0].id }]);
  });
});
