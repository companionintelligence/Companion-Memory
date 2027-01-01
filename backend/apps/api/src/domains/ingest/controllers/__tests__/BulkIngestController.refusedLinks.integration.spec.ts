import { Readable } from 'node:stream';

import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { RequestContext } from '@ci/common/context';
import type { HbpeNotifyService } from '@ci/common/hbpe';
import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import {
  BaseEntity,
  CommunicationBaseEntity,
  CommunicationEntity,
  CommunicationService,
  CommunicationType,
  ContentBaseEntity,
  ContentEntity,
  ContentService,
  EventBaseEntity,
  EventEntity,
  GraphDeltaWriter,
  ReceiptEntity,
  ReceiptLineItemEntity,
  ReceiptService,
} from '@ci/domains/memory';
import { adoptIngestIdentity } from '@ci/domains/memory/identity';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { BulkIngestController } from '../BulkIngestController';

/**
 * A `/v1` record that links to anything but the caller's own rows is refused on its own, in Postgres.
 *
 * The services refuse a batch whose links name another account's row or no row at all. They write
 * none of it. The bulk routes write for many records at once, so they set the refused records
 * aside with the service's reason and write the rest: one sender that was deleted must not cost the
 * other 999 lines of an NDJSON batch. The refused records leave nothing behind, not even their
 * capture log row, so a corrected re-send is written instead of counted as a duplicate.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database of your OWN, or
 * run `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[ingest/BulkIngestController.refusedLinks.integration] SKIPPED — ${availability.reason}`);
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

const refused = (field: string, id: string, table: string, what: string) =>
  `${field} ${id} is not a row of ${table} in this account, so the ${what} was refused.`;

function ndjsonRequest(records: unknown[]): Request {
  const req = Readable.from(
    [Buffer.from(records.map((record) => JSON.stringify(record)).join('\n'), 'utf8')],
    {
      objectMode: false,
    },
  );

  return Object.assign(req, { headers: { 'content-type': 'application/x-ndjson' } }) as unknown as Request;
}

describeWithDb(
  `/v1 records with a link that is not the caller's row, in Postgres (${availability.target})`,
  () => {
    let dataSource: DataSource;
    let schemaLock: SchemaLock | null = null;
    let controller: BulkIngestController;
    let communications: CommunicationService;

    const ownerId = uuidv7();
    const otherId = uuidv7();
    const context = { userId: ownerId } as RequestContext;
    const json = { headers: { 'content-type': 'application/json' } } as Request;

    const myPerson = uuidv7();
    const theirPerson = uuidv7();
    const theirPlace = uuidv7();
    const theirFile = uuidv7();
    // Deleted before the batch arrives: an id that names no row at all.
    const deletedPerson = uuidv7();
    const missingProduct = uuidv7();

    const signalling = { send: jest.fn(async () => []) } as unknown as EventService;
    const hbpe = {
      notifyCommunications: jest.fn(async () => undefined),
      notifyEvents: jest.fn(async () => undefined),
    } as unknown as HbpeNotifyService;

    beforeAll(async () => {
      dataSource = new DataSource({
        type: 'postgres',
        ...dataSourceConnection(DATABASE_ENV),
        entities: [
          BaseEntity,
          UserEntity,
          CommunicationBaseEntity,
          CommunicationEntity,
          ContentBaseEntity,
          ContentEntity,
          EventBaseEntity,
          EventEntity,
          ReceiptEntity,
          ReceiptLineItemEntity,
        ],
        synchronize: false,
        extra: { options: '-c search_path=ci,public' },
      });
      await dataSource.initialize();
      schemaLock = await acquireSchemaWriteLock(dataSource, 'ingest/BulkIngestController.refusedLinks');

      for (const userId of [ownerId, otherId]) {
        await createSyntheticTestUser(
          (sql, params) => dataSource.query(sql, params),
          'IngestRefused',
          userId,
        );
      }

      await dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name)
       VALUES ($1, 'Person', $2, 'Me'), ($3, 'Person', $4, 'Them'), ($5, 'Location', $4, 'Their home'),
              ($6, 'Person', $2, 'Gone')`,
        [myPerson, ownerId, theirPerson, otherId, theirPlace, deletedPerson],
      );
      await dataSource.query('DELETE FROM ci.entities WHERE entity_id = $1', [deletedPerson]);
      await dataSource.query(
        `INSERT INTO ci.files (id, filename, content_type, variant, bucket, key, hash, user_id)
       VALUES ($1, 'their.jpg', 'image/jpeg', 'ORIGINAL', 'static', gen_random_uuid(), $3, $2)`,
        [theirFile, otherId, `hash-${theirFile}`],
      );

      communications = new CommunicationService(
        dataSource.getRepository(CommunicationEntity),
        signalling,
        logger(),
        dataSource,
        new GraphDeltaWriter(dataSource, logger()),
        hbpe,
      );
      const contents = new ContentService(
        dataSource.getRepository(ContentEntity),
        dataSource.getRepository(ContentBaseEntity),
        dataSource.getRepository(EventEntity),
        signalling,
        new GraphDeltaWriter(dataSource, logger()),
      );
      const receipts = new ReceiptService(
        dataSource.getRepository(ReceiptEntity),
        dataSource.getRepository(ReceiptLineItemEntity),
        { findOrCreateByBrandModel: async () => null } as never,
        { resolve: async () => null, upsertForSubjects: async () => 0 } as never,
        { mintFromLines: async () => [] } as never,
        { send: async () => [] } as never,
        logger(),
      );

      controller = new BulkIngestController(
        communications,
        contents,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        receipts,
        {} as never,
        {} as never,
        dataSource,
        { schedule: jest.fn(async () => undefined) } as never,
      );
    });

    afterEach(async () => {
      for (const sql of [
        'DELETE FROM ci.capture_events WHERE user_id = $1',
        'DELETE FROM ci.graph_deltas WHERE owner_user_id = $1',
        'DELETE FROM ci.relationships WHERE owner_user_id = $1',
        'DELETE FROM ci.record_sources WHERE user_id = $1',
        'DELETE FROM ci.receipt_line_items WHERE user_id = $1',
        'DELETE FROM ci.receipts WHERE user_id = $1',
        'DELETE FROM ci.content WHERE user_id = $1',
        'DELETE FROM ci.forgotten_communication_sources WHERE owner_user_id = $1',
        'DELETE FROM ci.communications WHERE user_id = $1',
      ]) {
        await dataSource.query(sql, [ownerId]);
        await dataSource.query(sql, [otherId]);
      }

      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = $1 AND entity_id <> $2', [
        ownerId,
        myPerson,
      ]);
    });

    afterAll(async () => {
      if (dataSource?.isInitialized) {
        const users = [ownerId, otherId];

        await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = ANY($1::uuid[])', [users]);
        await dataSource.query('DELETE FROM ci.files WHERE user_id = ANY($1::uuid[])', [users]);
        await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [users]);
        await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [users]);
        await schemaLock?.release();
        await dataSource.destroy();
      }
    });

    const column = async (sql: string): Promise<unknown[]> =>
      ((await dataSource.query(sql, [ownerId])) as Array<{ v: unknown }>).map(({ v }) => v);

    const message = (n: number, link: Record<string, unknown> = {}) => ({
      time: `2026-12-04T09:0${n}:00Z`,
      communication_type: 'email' as const,
      subject: `message ${n}`,
      content: `message ${n} body`,
      source_type: 'api',
      source_system: 'refused-links',
      source_id: `message-${n}`,
      ...link,
    });

    const storedSubjects = () =>
      column('SELECT subject AS v FROM ci.communications WHERE user_id = $1 ORDER BY subject');
    const capturedIds = () =>
      column('SELECT source_id AS v FROM ci.capture_events WHERE user_id = $1 ORDER BY source_id');

    describe('messages', () => {
      const batch = () => [
        message(1, { from_entity_id: deletedPerson }),
        message(2),
        message(3, { to_entity_ids: [myPerson, theirPerson] }),
        message(4, { from_entity_id: myPerson }),
      ];

      it('compensates the capture of a forgotten source and still writes the surrounding messages', async () => {
        const owner = { userId: ownerId };
        const previous = message(2);
        const identity = adoptIngestIdentity(previous.source_system, previous.source_id);
        const old = await communications.create(owner, {
          ...previous,
          source_system: identity.system,
          source_id: identity.id,
          time: new Date(previous.time),
          communication_type: CommunicationType.EMAIL,
          direction: 'inbound',
        });
        await communications.purge(owner, [old.id]);

        const response = await controller.ingestCommunications(context, json, {
          records: [message(1), message(2), message(3)],
        });
        expect(response).toEqual({
          ingested: 2,
          duplicate: 0,
          rejected: [{ index: 1, reason: 'This message source was previously forgotten.' }],
        });
        expect(await storedSubjects()).toEqual(['message 1', 'message 3']);
        expect(await capturedIds()).toEqual(['message-1', 'message-3']);
      });

      it('recovers a capture after a lost acknowledgement exactly once per account', async () => {
        const records = [message(2)];
        const otherContext = { userId: otherId } as RequestContext;
        // The caller loses the first reply after the server commits the capture.
        await expect(controller.ingestCommunications(context, json, { records })).resolves.toEqual({
          ingested: 1,
          duplicate: 0,
          rejected: [],
        });
        await expect(controller.ingestCommunications(context, json, { records })).resolves.toEqual({
          ingested: 0,
          duplicate: 1,
          rejected: [],
        });
        await expect(controller.ingestCommunications(otherContext, json, { records })).resolves.toEqual({
          ingested: 1,
          duplicate: 0,
          rejected: [],
        });
        await expect(controller.ingestCommunications(otherContext, json, { records })).resolves.toEqual({
          ingested: 0,
          duplicate: 1,
          rejected: [],
        });

        for (const userId of [ownerId, otherId]) {
          expect(
            await dataSource.query('SELECT subject FROM ci.communications WHERE user_id = $1', [userId]),
          ).toEqual([{ subject: 'message 2' }]);
          expect(
            await dataSource.query('SELECT source_id FROM ci.capture_events WHERE user_id = $1', [userId]),
          ).toEqual([{ source_id: 'message-2' }]);
        }
      });

      it("writes the messages whose links are the account's own and refuses the others one by one", async () => {
        const res = await controller.ingestCommunications(context, json, { records: batch() });

        expect(res).toEqual({
          ingested: 2,
          duplicate: 0,
          rejected: [
            { index: 0, reason: refused('from_entity_id', deletedPerson, 'ci.entities', 'message') },
            { index: 2, reason: refused('to_entity_ids', theirPerson, 'ci.entities', 'message') },
          ],
        });
        expect(await storedSubjects()).toEqual(['message 2', 'message 4']);
        // Nothing of a refused record stays, so a corrected re-send is written and not read as a duplicate.
        expect(await capturedIds()).toEqual(['message-2', 'message-4']);

        const resent = await controller.ingestCommunications(context, json, { records: [message(1)] });

        expect(resent).toEqual({ ingested: 1, duplicate: 0, rejected: [] });
        expect(await storedSubjects()).toEqual(['message 1', 'message 2', 'message 4']);
      });

      it('refuses the same records by line in an NDJSON stream and writes the rest', async () => {
        const res = await controller.ingestCommunications(context, ndjsonRequest(batch()));

        expect(res).toEqual({
          ingested: 2,
          duplicate: 0,
          rejected: [
            { line: 1, reason: refused('from_entity_id', deletedPerson, 'ci.entities', 'message') },
            { line: 3, reason: refused('to_entity_ids', theirPerson, 'ci.entities', 'message') },
          ],
        });
        expect(await storedSubjects()).toEqual(['message 2', 'message 4']);
        expect(await capturedIds()).toEqual(['message-2', 'message-4']);
      });

      it('names each refused record by its place in the request when duplicates and records with no triple go first', async () => {
        await controller.ingestCommunications(context, json, { records: [message(2)] });

        const { source_type: _type, source_system: _system, source_id: _id, ...untracked } = message(5);
        const res = await controller.ingestCommunications(context, json, {
          records: [
            message(2),
            { ...untracked, from_entity_id: theirPerson },
            message(1, { from_entity_id: deletedPerson }),
            message(4),
            {
              ...message(6),
              subject: 'no triple, own sender',
              source_id: undefined,
              from_entity_id: myPerson,
            },
          ],
        });

        expect(res).toEqual({
          ingested: 2,
          duplicate: 1,
          rejected: [
            { index: 1, reason: refused('from_entity_id', theirPerson, 'ci.entities', 'message') },
            { index: 2, reason: refused('from_entity_id', deletedPerson, 'ci.entities', 'message') },
          ],
        });
        expect(await storedSubjects()).toEqual(['message 2', 'message 4', 'no triple, own sender']);
        expect(await capturedIds()).toEqual(['message-2', 'message-4']);
      });

      it('names refused lines across the 1,000-line batch boundary, next to a line that fails validation', async () => {
        const lines: unknown[] = [];
        for (let n = 1; n <= 1003; n++) {
          const record = {
            ...message(0),
            subject: `line ${n}`,
            source_id: `line-${n}`,
          };
          lines.push(
            n === 3
              ? { ...record, communication_type: 'carrier pigeon' }
              : n === 1 || n === 1001
                ? { ...record, from_entity_id: deletedPerson }
                : n === 1002
                  ? { ...record, to_entity_ids: [theirPerson] }
                  : record,
          );
        }

        const res = (await controller.ingestCommunications(context, ndjsonRequest(lines))) as {
          ingested: number;
          rejected: Array<{ line: number; reason: string }>;
        };

        expect(res.ingested).toBe(999);
        expect(res.rejected.map(({ line }) => line)).toEqual([3, 1, 1001, 1002]);
        expect(res.rejected[0].reason).toMatch(/^validation failed: communication_type/);
        expect(res.rejected.slice(1).map(({ reason }) => reason)).toEqual([
          refused('from_entity_id', deletedPerson, 'ci.entities', 'message'),
          refused('from_entity_id', deletedPerson, 'ci.entities', 'message'),
          refused('to_entity_ids', theirPerson, 'ci.entities', 'message'),
        ]);

        const stored = await column(
          `SELECT count(*)::int AS v FROM ci.communications WHERE user_id = $1 AND subject IN ('line 1000', 'line 1003')`,
        );
        expect(stored).toEqual([2]);
        expect(
          await column(
            `SELECT count(*)::int AS v FROM ci.communications WHERE user_id = $1 AND subject IN ('line 1', 'line 3', 'line 1001', 'line 1002')`,
          ),
        ).toEqual([0]);
      });

      it('answers a batch whose every record is refused with each one in rejected and writes nothing', async () => {
        const res = await controller.ingestCommunications(context, json, {
          records: [
            message(1, { from_entity_id: deletedPerson }),
            message(2, { from_entity_id: theirPerson }),
          ],
        });

        expect(res).toEqual({
          ingested: 0,
          duplicate: 0,
          rejected: [
            { index: 0, reason: refused('from_entity_id', deletedPerson, 'ci.entities', 'message') },
            { index: 1, reason: refused('from_entity_id', theirPerson, 'ci.entities', 'message') },
          ],
        });
        expect(await storedSubjects()).toEqual([]);
        expect(await capturedIds()).toEqual([]);
      });
    });

    describe('content', () => {
      it("refuses content that wraps another account's file and takes a uuid external_id that names no file", async () => {
        const nowhere = uuidv7();
        const res = await controller.ingestContents(context, json, {
          records: [
            {
              type: 'photo',
              title: 'theirs',
              external_id: theirFile,
              source_type: 'api',
              source_system: 'refused-links',
              source_id: 'content-1',
            },
            {
              type: 'photo',
              title: 'remote',
              external_id: nowhere,
              source_type: 'api',
              source_system: 'refused-links',
              source_id: 'content-2',
            },
          ],
        });

        expect(res).toEqual({
          ingested: 1,
          duplicate: 0,
          rejected: [{ index: 0, reason: refused('external_id', theirFile, 'ci.files', 'content') }],
        });
        expect(await column('SELECT external_id AS v FROM ci.content WHERE user_id = $1')).toEqual([nowhere]);
      });
    });

    describe('receipts', () => {
      const receipt = (n: number, fields: Record<string, unknown> = {}) => ({
        merchant_name: `Shop ${n}`,
        source_type: 'receipt',
        source_system: 'refused-links',
        source_id: `receipt-${n}`,
        ...fields,
      });

      it('refuses a receipt by its own header or line links, before any header of the batch is written', async () => {
        const res = await controller.ingestReceipts(context, json, {
          records: [
            receipt(1, {
              line_items: [{ line_number: 1, description: 'Kettle', product_id: missingProduct }],
            }),
            receipt(2, { place_entity_id: theirPlace }),
            receipt(3, { line_items: [{ line_number: 1, description: 'Tea' }] }),
          ],
        });

        expect(res).toEqual({
          ingested: 1,
          duplicate: 0,
          rejected: [
            {
              index: 0,
              reason: refused('line_items.product_id', missingProduct, 'ci.product_models', 'receipt'),
            },
            { index: 1, reason: refused('place_entity_id', theirPlace, 'ci.entities', 'receipt') },
          ],
        });
        expect(await column('SELECT merchant_name AS v FROM ci.receipts WHERE user_id = $1')).toEqual([
          'Shop 3',
        ]);
        expect(await column('SELECT description AS v FROM ci.receipt_line_items WHERE user_id = $1')).toEqual(
          ['Tea'],
        );
        expect(await capturedIds()).toEqual(['receipt-3']);
      });
    });
  },
);
