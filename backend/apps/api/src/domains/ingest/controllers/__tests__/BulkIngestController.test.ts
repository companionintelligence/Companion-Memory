import { Readable } from 'node:stream';

import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';
import type { DataSource } from 'typeorm';

import type { RequestContext } from '@ci/common/context';
import { RefusedLinksException } from '@ci/common/persistence';
import { ValidationPipe } from '@ci/common/pipes';
import type { BrowserActivityService } from '@ci/domains/browser-activity';
import type {
  CommunicationService,
  ContentService,
  CalendarEventService,
  ItemService,
  ObjectObservationService,
  ProductModelService,
  ReceiptService,
} from '@ci/domains/memory';
import type { NoteService } from '@ci/domains/notes';
import type { PositionService } from '@ci/domains/position';

import {
  ingestBrowserActivitySchema,
  ingestCommunicationsSchema,
  ingestContentsSchema,
  ingestThingsSchema,
  ingestNotesSchema,
  ingestPositionsSchema,
} from '../../types';
import { BulkIngestController } from '../BulkIngestController';

const ctx = { userId: 'user-1' } as RequestContext;

/** Fake request for the JSON-envelope path (only headers are consulted). */
const jsonReq = () => ({ headers: { 'content-type': 'application/json' } }) as unknown as Request;

/** Fake request for the NDJSON path: a real byte stream + the switching header. */
function ndjsonReq(body: string): Request {
  const req = Readable.from([Buffer.from(body, 'utf8')], { objectMode: false });

  return Object.assign(req, { headers: { 'content-type': 'application/x-ndjson' } }) as unknown as Request;
}

/**
 * Mock every bulk service to echo one row per record it was handed. For the
 * events route, `captureInserted` scripts the set-based capture-log INSERT per
 * candidate row (in statement order): true → the row inserted (new capture),
 * false → ON CONFLICT hit (duplicate). The mock reconstructs the RETURNING
 * triple from the statement's flattened 8-params-per-row bind list.
 */
function makeController(opts: { captureInserted?: boolean[]; noteConflicts?: string[] } = {}) {
  const echo = jest.fn(async (_context: unknown, data: unknown[]) =>
    data.map((_, i) => ({ id: `row-${i}` })),
  );

  const communicationService = { createMany: echo } as unknown as CommunicationService;
  const contentService = {
    createMany: jest.fn(async (_context: unknown, data: unknown[]) =>
      data.map((_, i) => ({ id: `row-${i}` })),
    ),
  } as unknown as ContentService;
  const itemService = { createMany: echo } as unknown as ItemService;
  const browserActivityService = { createMany: echo } as unknown as BrowserActivityService;
  const positionService = {
    create: jest.fn(async (_context: unknown, data: unknown[]) => data.map((_, i) => ({ id: `row-${i}` }))),
  } as unknown as PositionService;

  // Batched create: one egress row per input DTO, echoing the triple — the
  // controller's materialized_id backfill matches log rows by triple.
  const eventService = {
    create: jest.fn(async (_context: unknown, data: unknown) =>
      (Array.isArray(data) ? data : [data]).map((d, i) => ({
        id: `event-${i}`,
        sourceType: (d as Record<string, unknown>).source_type,
        sourceSystem: (d as Record<string, unknown>).source_system,
        sourceId: (d as Record<string, unknown>).source_id,
      })),
    ),
  } as unknown as CalendarEventService;

  const dataSource = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (/INSERT INTO\s+ci\.capture_events/.test(sql)) {
        // 9 binds per row: user_id, destination, source_type, source_system,
        // source_id, kind, occurred_at, observed_at, payload.
        const rows: Record<string, unknown>[] = [];
        for (let r = 0; r * 9 < params.length; r++) {
          const isNew = (opts.captureInserted ?? [])[r] ?? true;
          if (!isNew) {
            continue;
          }

          rows.push({
            capture_event_id: `cap-${r}`,
            source_type: params[r * 9 + 2],
            source_system: params[r * 9 + 3],
            source_id: params[r * 9 + 4],
          });
        }

        return rows;
      }

      return []; // UPDATE / DELETE
    }),
  } as unknown as DataSource;

  // Notes are the one kind that does not run captureAndMaterialize (no provenance
  // triple — they dedupe on their client-minted primary key), so the service reports
  // per-id outcomes rather than returning egress rows.
  const noteService = {
    captureMany: jest.fn(async (_context: unknown, data: Array<{ id: string }>) => ({
      created: data.map((note) => note.id),
      updated: [],
      stale: [],
      conflicted: opts.noteConflicts ?? [],
    })),
  } as unknown as NoteService;

  // The object plane. Receipts echo their triple so the materialize->link step
  // has something to stamp; observations report a write RESULT rather than an
  // array, which is the one shape difference among the bulk services.
  const receiptService = {
    refuseForeignLineLinks: jest.fn(async () => undefined),
    createMany: jest.fn(async (_context: unknown, data: Array<Record<string, unknown>>) =>
      data.map((dto, i) => ({
        id: `receipt-${i}`,
        sourceType: dto.sourceType,
        sourceSystem: dto.sourceSystem,
        sourceId: dto.sourceId,
      })),
    ),
    replaceLineItems: jest.fn(async () => []),
  } as unknown as ReceiptService;
  const productModelService = {
    createMany: jest.fn(async (_context: unknown, data: Array<Record<string, unknown>>) =>
      data.map((dto, i) => ({
        id: `product-${i}`,
        sourceType: dto.sourceType,
        sourceSystem: dto.sourceSystem,
        sourceId: dto.sourceId,
      })),
    ),
  } as unknown as ProductModelService;
  const objectObservationService = {
    createMany: jest.fn(async (_context: unknown, data: Array<Record<string, unknown>>) => ({
      written: data.map((dto, i) => ({
        id: `observation-${i}`,
        sourceType: dto.sourceType,
        sourceSystem: dto.sourceSystem,
        sourceId: dto.sourceId,
      })),
      protectedByConfirmation: 0,
      duplicatesInBatch: 0,
      rejectedUnarbitered: 0,
    })),
  } as unknown as ObjectObservationService;

  const controller = new BulkIngestController(
    communicationService,
    contentService,
    itemService,
    browserActivityService,
    positionService,
    eventService,
    noteService,
    receiptService,
    productModelService,
    objectObservationService,
    dataSource,
    { schedule: jest.fn(async () => undefined) } as never,
  );

  return {
    controller,
    communicationService,
    contentService,
    itemService,
    browserActivityService,
    positionService,
    eventService,
    noteService,
    receiptService,
    productModelService,
    objectObservationService,
    dataSource,
  };
}

const communicationRecord = (sourceId: string) => ({
  time: '2026-01-01T00:00:00.000Z',
  communication_type: 'email' as const,
  content: 'hello',
  source_type: 'communication',
  source_system: 'gmail',
  source_id: sourceId,
});

const ev = (id: string) => ({
  source_system: 'gmail',
  source_id: id,
  kind: 'communication.email',
  occurred_at: '2026-01-01T00:00:00.000Z',
  payload: { Subject: 'hi' },
});

describe('BulkIngestController', () => {
  describe('POST /v1/events (G1 capture ingest)', () => {
    it('materializes new captures as ONE batched create and counts them as ingested', async () => {
      const { controller, eventService } = makeController({ captureInserted: [true, true] });
      const res = await controller.ingest(ctx, { events: [ev('a'), ev('b')] });
      expect(res.ingested).toBe(2);
      expect(res.duplicate).toBe(0);
      expect(res.rejected).toEqual([]);
      // The ARRAY form takes CalendarEventService's set-based path, which emits no
      // per-row EventCreatedEvent — bulk loads must not trigger live indexing.
      expect(eventService.create).toHaveBeenCalledTimes(1);
      const dtos = (eventService.create as jest.Mock).mock.calls[0][1];
      expect(Array.isArray(dtos)).toBe(true);
      expect(dtos).toHaveLength(2);
    });

    it('appends the whole envelope to the raw log with ONE multi-row INSERT', async () => {
      const { controller, dataSource } = makeController({ captureInserted: [true, true, true] });
      await controller.ingest(ctx, { events: [ev('a'), ev('b'), ev('c')] });
      const inserts = (dataSource.query as jest.Mock).mock.calls.filter(([sql]) =>
        /INSERT INTO\s+ci\.capture_events/.test(sql),
      );
      expect(inserts).toHaveLength(1);
      expect(inserts[0][1]).toHaveLength(3 * 9); // 9 binds per row, flattened
    });

    it('counts an already-seen (source_type, source_system, source_id) as duplicate, no event created', async () => {
      const { controller, eventService } = makeController({ captureInserted: [false] });
      const res = await controller.ingest(ctx, { events: [ev('a')] });
      expect(res.duplicate).toBe(1);
      expect(res.ingested).toBe(0);
      expect(eventService.create).not.toHaveBeenCalled();
    });

    it('collapses within-request repeats of a source key as duplicates', async () => {
      const { controller, eventService } = makeController({ captureInserted: [true] });
      const res = await controller.ingest(ctx, { events: [ev('a'), ev('a')] });
      expect(res.ingested).toBe(1);
      expect(res.duplicate).toBe(1);
      expect((eventService.create as jest.Mock).mock.calls[0][1]).toHaveLength(1);
    });

    it('routes capture events to CalendarEventService.create with the source triple + kind', async () => {
      const { controller, eventService } = makeController({ captureInserted: [true] });
      await controller.ingest(ctx, { events: [ev('a')] });
      const dto = (eventService.create as jest.Mock).mock.calls[0][1][0];
      expect(dto).toMatchObject({
        source_type: 'capture',
        source_system: 'gmail',
        source_id: 'a',
        event_type: 'communication.email',
      });
    });

    it('materializes ended_at as the event end_time, omitted when absent', async () => {
      const { controller, eventService } = makeController({ captureInserted: [true, true] });
      await controller.ingest(ctx, {
        events: [{ ...ev('a'), ended_at: '2026-01-01T01:30:00.000Z' }, ev('b')],
      });
      const dtos = (eventService.create as jest.Mock).mock.calls[0][1];
      expect(dtos[0].end_time).toEqual(new Date('2026-01-01T01:30:00.000Z'));
      expect(dtos[1]).not.toHaveProperty('end_time');
    });

    it('backfills event_id onto the raw log with ONE set-based UPDATE', async () => {
      const { controller, dataSource } = makeController({ captureInserted: [true, true] });
      await controller.ingest(ctx, { events: [ev('a'), ev('b')] });
      const updates = (dataSource.query as jest.Mock).mock.calls.filter(([sql]) =>
        /UPDATE ci\.capture_events/.test(sql),
      );
      expect(updates).toHaveLength(1);
      // (capture_event_id, event_id) pairs, zipped in input order.
      expect(updates[0][1]).toEqual(['cap-0', 'event-0', 'cap-1', 'event-1']);
    });

    it('passes a client source_type through to the raw log and the materialized event', async () => {
      const { controller, eventService, dataSource } = makeController({ captureInserted: [true] });
      await controller.ingest(ctx, {
        events: [{ ...ev('a'), source_type: 'ci-import-tools' }],
      });

      // Raw log INSERT: the first row's source_type rides as $3 (after
      // user_id and destination).
      const insertCall = (dataSource.query as jest.Mock).mock.calls.find(([sql]) =>
        /INSERT INTO\s+ci\.capture_events/.test(sql),
      );
      expect(insertCall?.[1]?.[2]).toBe('ci-import-tools');

      // Materialized event: the same triple, so it dedups against rows the
      // importer previously created over GraphQL createEvents.
      const dto = (eventService.create as jest.Mock).mock.calls[0][1][0];
      expect(dto).toMatchObject({
        source_type: 'ci-import-tools',
        source_system: 'gmail',
        source_id: 'a',
      });
    });

    it("defaults an absent source_type to 'capture' (pre-passthrough behavior)", async () => {
      const { controller, dataSource } = makeController({ captureInserted: [true] });
      await controller.ingest(ctx, { events: [ev('a')] });
      const insertCall = (dataSource.query as jest.Mock).mock.calls.find(([sql]) =>
        /INSERT INTO\s+ci\.capture_events/.test(sql),
      );
      expect(insertCall?.[1]?.[2]).toBe('capture');
    });

    it('rejects the fresh captures when the batched materialization throws, compensating the raw log', async () => {
      const { controller, eventService, dataSource } = makeController({ captureInserted: [true, true] });
      (eventService.create as jest.Mock).mockImplementation(async () => {
        throw new Error('boom');
      });
      const res = await controller.ingest(ctx, { events: [ev('a'), ev('b')] });
      expect(res.ingested).toBe(0);
      expect(res.rejected).toEqual([
        { index: 0, reason: 'boom' },
        { index: 1, reason: 'boom' },
      ]);
      // The raw-log rows are deleted so a re-send materializes instead of
      // reading its own stranded captures back as duplicates.
      const del = (dataSource.query as jest.Mock).mock.calls.find(([sql]) =>
        /DELETE FROM ci\.capture_events/.test(sql),
      );
      expect(del?.[1]?.[0]).toEqual(['cap-0', 'cap-1']);
    });
  });

  describe('POST /v1/communications', () => {
    it('hands the whole batch to CommunicationService.createMany and reports it ingested', async () => {
      const { controller, communicationService } = makeController();

      const res = await controller.ingestCommunications(ctx, jsonReq(), {
        records: [communicationRecord('a'), communicationRecord('b')],
      });

      expect(res).toEqual({ ingested: 2, duplicate: 0, rejected: [] });
      expect(communicationService.createMany).toHaveBeenCalledTimes(1);
      const [passedContext, passedRecords] = (communicationService.createMany as jest.Mock).mock.calls[0];
      expect(passedContext).toEqual({ userId: 'user-1' });
      expect(passedRecords).toHaveLength(2);
    });

    it('coerces time to Date and defaults direction to inbound (mirroring the GraphQL resolver)', async () => {
      const { controller, communicationService } = makeController();

      await controller.ingestCommunications(ctx, jsonReq(), { records: [communicationRecord('a')] });

      const dto = (communicationService.createMany as jest.Mock).mock.calls[0][1][0];
      expect(dto.time).toEqual(new Date('2026-01-01T00:00:00.000Z'));
      expect(dto.direction).toBe('inbound');
      expect(dto).toMatchObject({
        communication_type: 'email',
        source_type: 'communication',
        source_system: 'gmail',
        source_id: 'a',
      });
    });

    it('keeps an explicit direction', async () => {
      const { controller, communicationService } = makeController();

      await controller.ingestCommunications(ctx, jsonReq(), {
        records: [{ ...communicationRecord('a'), direction: 'outbound' as const }],
      });

      const dto = (communicationService.createMany as jest.Mock).mock.calls[0][1][0];
      expect(dto.direction).toBe('outbound');
    });
  });

  describe('POST /v1/contents', () => {
    it('maps event_id to the event relation and defers indexing (emitCreated: false)', async () => {
      const { controller, contentService } = makeController();

      const res = await controller.ingestContents(ctx, jsonReq(), {
        records: [
          {
            type: 'media',
            title: 'photo',
            event_id: '01936b2a-0000-7000-8000-000000000001',
            source_type: 'content',
            source_system: 'photos',
            source_id: 'p-1',
          },
          { type: 'note', text: 'no event' },
        ],
      });

      expect(res).toEqual({ ingested: 2, duplicate: 0, rejected: [] });
      const [, passedRecords, options] = (contentService.createMany as jest.Mock).mock.calls[0];
      expect(passedRecords[0].event).toEqual({ id: '01936b2a-0000-7000-8000-000000000001' });
      expect(passedRecords[0].event_id).toBeUndefined();
      expect(passedRecords[1].event).toBeUndefined();
      expect(options).toEqual({ emitCreated: false });
    });
  });

  describe('POST /v1/things', () => {
    it('hands the batch to ItemService.createMany, coercing acquiredAt to Date', async () => {
      const { controller, itemService } = makeController();

      const res = await controller.ingestThings(ctx, jsonReq(), {
        records: [
          {
            name: 'Laptop',
            acquiredAt: '2025-05-01T12:00:00.000Z',
            sourceType: 'inventory',
            sourceSystem: 'amazon',
            sourceId: 'order-1',
          },
          { name: 'Desk' },
        ],
      });

      expect(res).toEqual({ ingested: 2, duplicate: 0, rejected: [] });
      const dtos = (itemService.createMany as jest.Mock).mock.calls[0][1];
      expect(dtos[0].acquiredAt).toEqual(new Date('2025-05-01T12:00:00.000Z'));
      expect(dtos[1].acquiredAt).toBeUndefined();
    });

    // The retired inventory feature shipped `/v1/inventory`, and capture
    // clients live in other repos. The alias is one delegating call, so what
    // needs pinning is that it delegates at all — a 404 here is an outbox that
    // retries forever.
    it('still answers on the deprecated /v1/inventory path, through the same handler', async () => {
      const { controller, itemService } = makeController();

      const res = await controller.ingestThingsLegacyAlias(ctx, jsonReq(), {
        records: [{ name: 'Laptop' }],
      });

      expect(res).toEqual({ ingested: 1, duplicate: 0, rejected: [] });
      expect((itemService.createMany as jest.Mock).mock.calls[0][1]).toHaveLength(1);
    });
  });

  describe('POST /v1/browser-activity', () => {
    it('passes records through unchanged (the service coerces time itself)', async () => {
      const { controller, browserActivityService } = makeController();

      const records = [
        {
          time: '2026-01-01T00:00:00.000Z',
          url: 'https://example.com',
          source_type: 'browser_activity',
          source_system: 'chrome',
          source_id: 'v-1',
        },
      ];

      const res = await controller.ingestBrowserActivity(ctx, jsonReq(), { records });

      expect(res).toEqual({ ingested: 1, duplicate: 0, rejected: [] });
      expect((browserActivityService.createMany as jest.Mock).mock.calls[0][1]).toEqual(records);
    });
  });

  describe('POST /v1/positions', () => {
    it('counts a repeated triple as duplicate; triple-less fixes materialize directly', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockResolvedValueOnce([{ id: 'p-1' }, { id: 'p-2' }]);

      const tripled = {
        time: '2026-01-01T00:00:00.000Z',
        source: 'gps' as const,
        source_type: 'ci-import-tools',
        source_system: 'gpx',
        source_id: 'fix-1',
      };
      const bare = { time: '2026-01-01T00:01:00.000Z', source: 'gps' as const };
      const res = await controller.ingestPositions(ctx, jsonReq(), {
        // The same capture key twice → duplicate; the triple-less fix skips the
        // log (no capture identity) and materializes directly.
        records: [tripled, tripled, bare],
      });

      expect(res).toEqual({ ingested: 2, duplicate: 1, rejected: [] });
      expect((positionService.create as jest.Mock).mock.calls[0][1]).toHaveLength(2);
    });

    it('suppresses per-row created events and forwards the provenance triple (#1672)', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockResolvedValueOnce([{ id: 'p-1' }]);

      const record = {
        time: '2026-01-01T00:00:00.000Z',
        source: 'gps' as const,
        source_type: 'ci-import-tools',
        source_system: 'google_photos',
        source_id: 'IMG_1.jpg',
      };
      await controller.ingestPositions(ctx, jsonReq(), { records: [record] });

      const [, records, options] = (positionService.create as jest.Mock).mock.calls[0];
      // The bulk plane must not fan out one PositionCreatedEvent per GPS fix.
      expect(options).toEqual({ emitCreated: false });
      // The triple survives validation instead of being stripped by zod.
      expect(records[0]).toMatchObject({
        source_type: 'ci-import-tools',
        source_system: 'google_photos',
        source_id: 'IMG_1.jpg',
      });
    });
  });

  describe('the reason a batch the database refused is reported with', () => {
    /** What TypeORM throws for a failed statement: the driver's fields copied onto the error. */
    function queryFailed(message: string, fields: { code: string; constraint?: string }): Error {
      return Object.assign(new Error(message), fields, { driverError: { ...fields, message } });
    }

    const fix = { time: '2026-10-23T09:05:00.000Z', source: 'gps' as const };

    it('explains a position with no location instead of echoing the chunk name', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockRejectedValueOnce(
        queryFailed(
          'new row for relation "_hyper_13_2_chunk" violates check constraint "valid_positioning"',
          {
            code: '23514',
            constraint: 'valid_positioning',
          },
        ),
      );

      const res = await controller.ingestPositions(ctx, jsonReq(), { records: [fix] });

      expect(res).toEqual({
        ingested: 0,
        duplicate: 0,
        rejected: [
          {
            index: 0,
            reason:
              'A position in this batch has neither a location nor a reference_entity_id with relative_coordinates that include x.',
          },
        ],
      });
    });

    it('answers any other database error with its SQLSTATE, not the driver text', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockRejectedValueOnce(
        queryFailed(
          'null value in column "source" of relation "_hyper_13_2_chunk" violates not-null constraint',
          {
            code: '23502',
          },
        ),
      );

      const res = await controller.ingestPositions(ctx, jsonReq(), { records: [fix] });

      expect(res).toMatchObject({
        rejected: [{ index: 0, reason: 'The database refused this batch (SQLSTATE 23502).' }],
      });
      expect(JSON.stringify(res)).not.toContain('_hyper_');
    });

    it('carries the same reason down the NDJSON path', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockRejectedValueOnce(
        queryFailed(
          'new row for relation "_hyper_13_2_chunk" violates check constraint "valid_positioning"',
          {
            code: '23514',
            constraint: 'valid_positioning',
          },
        ),
      );

      const res = await controller.ingestPositions(ctx, ndjsonReq(`${JSON.stringify(fix)}\n`), undefined);

      expect(JSON.stringify(res)).toContain('A position in this batch has neither a location');
      expect(JSON.stringify(res)).not.toContain('_hyper_');
    });

    it('says the database was away for a SQLSTATE that means it was restarting', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockRejectedValueOnce(
        queryFailed('the database system is in recovery mode', { code: '57P03' }),
      );

      const res = await controller.ingestPositions(ctx, jsonReq(), { records: [fix] });

      expect(res).toMatchObject({
        rejected: [
          { index: 0, reason: 'The database was unavailable while this batch was written (57P03).' },
        ],
      });
    });

    it('keeps the server address of a refused connection out of the reason', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error('connect ECONNREFUSED 172.18.0.2:5432'), {
          code: 'ECONNREFUSED',
          syscall: 'connect',
        }),
      );

      const res = await controller.ingestPositions(ctx, jsonReq(), { records: [fix] });

      expect(res).toMatchObject({
        rejected: [
          { index: 0, reason: 'The database was unavailable while this batch was written (ECONNREFUSED).' },
        ],
      });
      expect(JSON.stringify(res)).not.toContain('172.18.0.2');
    });

    it('does not read a broken socket (EPIPE) as a SQLSTATE', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockRejectedValueOnce(
        Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' }),
      );

      const res = await controller.ingestPositions(ctx, jsonReq(), { records: [fix] });

      expect(JSON.stringify(res)).not.toContain('SQLSTATE EPIPE');
      expect(JSON.stringify(res)).toContain('The database was unavailable');
    });

    it('swaps the driver text when the capture log INSERT is the statement that failed', async () => {
      const { controller, dataSource } = makeController();
      (dataSource.query as jest.Mock).mockRejectedValueOnce(
        queryFailed('value too long for type character varying(255) in relation "capture_events"', {
          code: '22001',
        }),
      );

      const res = await controller.ingest(ctx, { events: [ev('a')] });

      expect(res).toMatchObject({
        rejected: [{ index: 0, reason: 'The database refused this batch (SQLSTATE 22001).' }],
      });
      expect(JSON.stringify(res)).not.toContain('capture_events');
    });

    it('swaps the driver text when the materialized_id link UPDATE fails', async () => {
      const { controller, dataSource } = makeController({ captureInserted: [true] });
      const query = dataSource.query as jest.Mock;
      const fallback = query.getMockImplementation()!;
      query.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (/^\s*UPDATE ci\.capture_events/.test(sql)) {
          throw queryFailed('deadlock detected on relation "capture_events"', { code: '40P01' });
        }

        return fallback(sql, params);
      });

      await expect(controller.ingest(ctx, { events: [ev('a')] })).rejects.toThrow(
        'The database refused this batch (SQLSTATE 40P01).',
      );
    });
  });

  describe("a record whose link is not one of the caller's rows", () => {
    const theirs =
      'from_entity_id 0193f0aa-0000-7000-8000-000000000001 is not a row of ci.entities in this account, so the message was refused.';

    /** The service refuses the call that carries a refused record and writes the rest when asked again. */
    function refusingCommunications(refusedRows: Map<number, string>) {
      const made = makeController({ captureInserted: [true, true, true] });
      const createMany = made.communicationService.createMany as jest.Mock;
      const echo = createMany.getMockImplementation();
      createMany.mockImplementationOnce(async () => {
        throw new RefusedLinksException(theirs, refusedRows);
      });
      createMany.mockImplementation(echo);

      return made;
    }

    const deletes = (dataSource: DataSource) =>
      (dataSource.query as jest.Mock).mock.calls
        .filter(([sql]) => /DELETE FROM ci\.capture_events/.test(sql))
        .map(([, params]) => params[0]);

    it('sets the refused record aside, writes the rest and drops only its capture', async () => {
      const { controller, communicationService, dataSource } = refusingCommunications(new Map([[1, theirs]]));

      const res = await controller.ingestCommunications(ctx, jsonReq(), {
        records: [communicationRecord('a'), communicationRecord('b'), communicationRecord('c')],
      });

      expect(res).toEqual({ ingested: 2, duplicate: 0, rejected: [{ index: 1, reason: theirs }] });
      const calls = (communicationService.createMany as jest.Mock).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[1][1].map((dto: { source_id: string }) => dto.source_id)).toEqual(['a', 'c']);
      expect(deletes(dataSource)).toEqual([['cap-1']]);
    });

    it('rejects every record of a batch it refuses whole, with no second call', async () => {
      const { controller, communicationService, dataSource } = refusingCommunications(
        new Map([
          [0, theirs],
          [
            1,
            'to_entity_ids 0193f0aa-0000-7000-8000-000000000002 is not a row of ci.entities in this account, so the message was refused.',
          ],
        ]),
      );

      const res = await controller.ingestCommunications(ctx, jsonReq(), {
        records: [communicationRecord('a'), communicationRecord('b')],
      });

      expect(res.ingested).toBe(0);
      expect(res.rejected).toEqual([
        expect.objectContaining({ index: 0 }),
        expect.objectContaining({ index: 1 }),
      ]);
      expect(communicationService.createMany).toHaveBeenCalledTimes(1);
      expect(deletes(dataSource)).toEqual([['cap-0', 'cap-1']]);
    });

    it('keeps the reason of a refused record when the rest of the batch then fails', async () => {
      const { controller, communicationService } = refusingCommunications(new Map([[0, theirs]]));
      (communicationService.createMany as jest.Mock).mockImplementation(async () => {
        throw new Error('boom');
      });

      const res = await controller.ingestCommunications(ctx, jsonReq(), {
        records: [communicationRecord('a'), communicationRecord('b')],
      });

      expect(res).toEqual({
        ingested: 0,
        duplicate: 0,
        rejected: [
          { index: 0, reason: theirs },
          { index: 1, reason: 'boom' },
        ],
      });
    });

    it('keeps the reason of a refused line when the rest of its NDJSON batch then fails', async () => {
      const { controller, communicationService } = refusingCommunications(new Map([[0, theirs]]));
      (communicationService.createMany as jest.Mock).mockImplementation(async () => {
        throw new Error('boom');
      });
      const body = ['a', 'b'].map((id) => JSON.stringify(communicationRecord(id))).join('\n');

      const res = await controller.ingestCommunications(ctx, ndjsonReq(body));

      expect(res).toEqual({
        ingested: 0,
        duplicate: 0,
        rejected: [
          { line: 1, reason: theirs },
          { line: 2, reason: 'batch failed: boom' },
        ],
      });
    });

    it('fails the whole batch, as before, for a plain refusal that names no row', async () => {
      const { controller, communicationService } = makeController();
      (communicationService.createMany as jest.Mock).mockImplementation(async () => {
        throw new BadRequestException(theirs);
      });

      const res = await controller.ingestCommunications(ctx, jsonReq(), {
        records: [communicationRecord('a'), communicationRecord('b')],
      });

      expect(res.rejected).toEqual([
        { index: 0, reason: theirs },
        { index: 1, reason: theirs },
      ]);
      expect(communicationService.createMany).toHaveBeenCalledTimes(1);
    });

    it('rejects the refused record by its line on the NDJSON path', async () => {
      const { controller } = refusingCommunications(new Map([[1, theirs]]));
      const body = ['a', 'b', 'c'].map((id) => JSON.stringify(communicationRecord(id))).join('\n');

      const res = await controller.ingestCommunications(ctx, ndjsonReq(body));

      expect(res).toEqual({ ingested: 2, duplicate: 0, rejected: [{ line: 2, reason: theirs }] });
    });

    it('sets a receipt aside for its lines before any header is written', async () => {
      const { controller, receiptService } = makeController();
      const lines =
        'line_items.product_id 0193f0aa-0000-7000-8000-000000000003 is not a row of ci.product_models in this account, so the receipt was refused.';
      (receiptService.refuseForeignLineLinks as jest.Mock).mockImplementationOnce(async () => {
        throw new RefusedLinksException(lines, new Map([[0, lines]]));
      });
      const receipt = (id: string, productId?: string) => ({
        merchant_name: 'Shop',
        source_type: 'receipt',
        source_system: 'shop',
        source_id: id,
        line_items: [{ line_number: 1, description: 'Kettle', product_id: productId }],
      });

      const res = await controller.ingestReceipts(ctx, jsonReq(), {
        records: [receipt('r1', '0193f0aa-0000-7000-8000-000000000003'), receipt('r2')],
      });

      expect(res).toEqual({ ingested: 1, duplicate: 0, rejected: [{ index: 0, reason: lines }] });
      expect((receiptService.refuseForeignLineLinks as jest.Mock).mock.calls[0][1]).toEqual([
        [{ productId: '0193f0aa-0000-7000-8000-000000000003' }],
        [{ productId: undefined }],
      ]);
      expect(receiptService.createMany).toHaveBeenCalledTimes(1);
      expect((receiptService.createMany as jest.Mock).mock.calls[0][1]).toHaveLength(1);
    });

    it('keeps the reason of a refused line when the link step then fails', async () => {
      const { controller, receiptService, dataSource } = makeController();
      const product = '0193f0aa-0000-7000-8000-000000000003';
      const lines = `line_items.product_id ${product} is not a row of ci.product_models in this account, so the receipt was refused.`;
      (receiptService.refuseForeignLineLinks as jest.Mock).mockImplementationOnce(async () => {
        throw new RefusedLinksException(lines, new Map([[0, lines]]));
      });
      const query = dataSource.query as jest.Mock;
      const fallback = query.getMockImplementation()!;
      query.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (/^\s*UPDATE ci\.capture_events/.test(sql)) {
          throw new Error('link failed');
        }

        return fallback(sql, params);
      });
      const receipt = (id: string, productId?: string) => ({
        merchant_name: 'Shop',
        source_type: 'receipt',
        source_system: 'shop',
        source_id: id,
        line_items: [{ line_number: 1, description: 'Kettle', product_id: productId }],
      });
      const body = [receipt('r1', product), receipt('r2')].map((record) => JSON.stringify(record)).join('\n');

      const res = await controller.ingestReceipts(ctx, ndjsonReq(body));

      expect(res).toEqual({
        ingested: 0,
        duplicate: 0,
        rejected: [
          { line: 1, reason: lines },
          { line: 2, reason: 'batch failed: link failed' },
        ],
      });
    });
  });

  describe('POST /v1/notes (durable capture outbox replay)', () => {
    const note = (id: string, capturedAt = '2026-08-13T10:00:00.000Z') => ({
      id,
      title: 'Groceries',
      content: '<p>Groceries</p>',
      captured_at: capturedAt,
    });

    it('hands the snapshot to captureMany with captured_at coerced to a Date', async () => {
      const { controller, noteService } = makeController();

      const res = await controller.ingestNotes(ctx, {
        records: [note('11111111-1111-7111-8111-111111111111')],
      });

      expect(res).toEqual({ ingested: 1, duplicate: 0, rejected: [] });

      const [, dtos] = (noteService.captureMany as jest.Mock).mock.calls[0];
      expect(dtos).toEqual([
        {
          id: '11111111-1111-7111-8111-111111111111',
          title: 'Groceries',
          content: '<p>Groceries</p>',
          capturedAt: new Date('2026-08-13T10:00:00.000Z'),
        },
      ]);
    });

    it('does NOT touch the capture raw log — notes have no provenance triple to key it on', async () => {
      const { controller, dataSource } = makeController();

      await controller.ingestNotes(ctx, { records: [note('11111111-1111-7111-8111-111111111111')] });

      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('reports an already-stored snapshot as duplicate, so an at-least-once replay is free', async () => {
      const { controller, noteService } = makeController();
      (noteService.captureMany as jest.Mock).mockResolvedValueOnce({
        created: [],
        updated: [],
        stale: ['11111111-1111-7111-8111-111111111111'],
        conflicted: [],
      });

      const res = await controller.ingestNotes(ctx, {
        records: [note('11111111-1111-7111-8111-111111111111')],
      });

      expect(res).toEqual({ ingested: 0, duplicate: 1, rejected: [] });
    });

    it('counts an advanced note as ingested', async () => {
      const { controller, noteService } = makeController();
      (noteService.captureMany as jest.Mock).mockResolvedValueOnce({
        created: [],
        updated: ['11111111-1111-7111-8111-111111111111'],
        stale: [],
        conflicted: [],
      });

      const res = await controller.ingestNotes(ctx, {
        records: [note('11111111-1111-7111-8111-111111111111')],
      });

      expect(res.ingested).toBe(1);
    });

    it('throws 409 on an ownership conflict rather than reporting it inside a 200', async () => {
      // A per-record `rejected` entry rides an HTTP 200, which the client flusher reads
      // as success — it would drop the queued row and lose a note the user wrote. A hard
      // status is classified permanent, so the item is parked in needs_attention instead.
      const { controller } = makeController({ noteConflicts: ['11111111-1111-7111-8111-111111111111'] });

      await expect(
        controller.ingestNotes(ctx, { records: [note('11111111-1111-7111-8111-111111111111')] }),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('requires an id and a captured_at — the two fields that make replay safe', () => {
      const pipe = new ValidationPipe(ingestNotesSchema);

      // No id: a replay would insert a second copy instead of collapsing.
      expect(() =>
        pipe.transform({ records: [{ content: 'a', captured_at: '2026-08-13T10:00:00.000Z' }] }),
      ).toThrow(BadRequestException);

      // No captured_at: nothing to compare against a stored note, so a stale snapshot
      // could clobber newer content.
      expect(() =>
        pipe.transform({ records: [{ id: '11111111-1111-7111-8111-111111111111', content: 'a' }] }),
      ).toThrow(BadRequestException);

      // A non-uuid id would be rejected by Postgres at the cast anyway; catch it here
      // with the shared 400 shape.
      expect(() =>
        pipe.transform({ records: [{ id: 'not-a-uuid', captured_at: '2026-08-13T10:00:00.000Z' }] }),
      ).toThrow(BadRequestException);
    });
  });

  describe('envelope validation inside the handler (moved off the @Body pipe for NDJSON)', () => {
    it('rejects a bad envelope with the same ValidationPipe 400 shape', async () => {
      const { controller, communicationService } = makeController();

      let caught: BadRequestException | undefined;
      try {
        await controller.ingestCommunications(ctx, jsonReq(), { records: 'not-an-array' });
      } catch (err) {
        caught = err as BadRequestException;
      }

      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught!.getResponse() as { message: string }).message).toBe('Validation failed');
      expect(communicationService.createMany).not.toHaveBeenCalled();
    });

    it('rejects a missing body (e.g. no content-type, so no parser ran) with a 400', async () => {
      const { controller, communicationService } = makeController();

      await expect(
        controller.ingestCommunications(ctx, { headers: {} } as never, undefined),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(communicationService.createMany).not.toHaveBeenCalled();
    });
  });

  describe('NDJSON streaming path (Content-Type: application/x-ndjson)', () => {
    it('streams communications lines through the SAME mapping as the envelope path', async () => {
      const { controller, communicationService } = makeController();

      const body = [
        JSON.stringify(communicationRecord('a')),
        JSON.stringify({ ...communicationRecord('b'), direction: 'outbound' }),
      ].join('\n');

      const res = await controller.ingestCommunications(ctx, ndjsonReq(body), undefined);

      expect(res).toEqual({ ingested: 2, duplicate: 0, rejected: [] });
      const dtos = (communicationService.createMany as jest.Mock).mock.calls[0][1];
      expect(dtos[0].time).toEqual(new Date('2026-01-01T00:00:00.000Z'));
      expect(dtos[0].direction).toBe('inbound');
      expect(dtos[1].direction).toBe('outbound');
    });

    it('streams contents lines with event_id mapping and emitCreated: false per batch', async () => {
      const { controller, contentService } = makeController();

      const body = [
        JSON.stringify({ type: 'media', event_id: '01936b2a-0000-7000-8000-000000000001' }),
        JSON.stringify({ type: 'note', text: 'plain' }),
      ].join('\n');

      const res = await controller.ingestContents(ctx, ndjsonReq(body), undefined);

      expect(res).toEqual({ ingested: 2, duplicate: 0, rejected: [] });
      const [, passedRecords, options] = (contentService.createMany as jest.Mock).mock.calls[0];
      expect(passedRecords[0].event).toEqual({ id: '01936b2a-0000-7000-8000-000000000001' });
      expect(passedRecords[0].event_id).toBeUndefined();
      expect(options).toEqual({ emitCreated: false });
    });

    it('rejects invalid lines with 1-based line numbers and keeps streaming', async () => {
      const { controller, itemService } = makeController();

      const body = [
        JSON.stringify({ name: 'Laptop' }),
        'this is not json',
        JSON.stringify({ description: 'missing required name' }),
        JSON.stringify({ name: 'Desk' }),
      ].join('\n');

      const res = await controller.ingestThings(ctx, ndjsonReq(body), undefined);

      expect(res.ingested).toBe(2);
      expect(res.rejected).toEqual([
        { line: 2, reason: expect.stringContaining('invalid JSON') },
        { line: 3, reason: expect.stringContaining('name') },
      ]);
      expect((itemService.createMany as jest.Mock).mock.calls[0][1]).toHaveLength(2);
    });

    it('rejects an off-the-globe position line with the axis in the reason, and keeps the rest', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockResolvedValueOnce([{ id: 'p-1' }]);

      const body = [
        JSON.stringify({ time: '2026-01-01T00:00:00.000Z', source: 'gps', location: { x: 500, y: 20 } }),
        JSON.stringify({ time: '2026-01-01T00:01:00.000Z', source: 'gps', location: { x: -122.4, y: 37.8 } }),
      ].join('\n');

      const res = await controller.ingestPositions(ctx, ndjsonReq(body), undefined);

      expect(res.ingested).toBe(1);
      expect(res.rejected).toEqual([
        {
          line: 1,
          reason: expect.stringContaining('location.x is a longitude and must be between -180 and 180'),
        },
      ]);
      expect((positionService.create as jest.Mock).mock.calls[0][1]).toEqual([
        expect.objectContaining({ location: { x: -122.4, y: 37.8 } }),
      ]);
    });

    it('reports a repeated capture key as duplicate (positions, same as the envelope path)', async () => {
      const { controller, positionService } = makeController();
      (positionService.create as jest.Mock).mockResolvedValueOnce([{ id: 'p-1' }]);

      const record = {
        time: '2026-01-01T00:00:00.000Z',
        source: 'gps',
        source_type: 'ci-import-tools',
        source_system: 'gpx',
        source_id: 'fix-1',
      };
      const res = await controller.ingestPositions(
        ctx,
        ndjsonReq(`${JSON.stringify(record)}\n${JSON.stringify(record)}\n`),
        undefined,
      );

      expect(res).toEqual({ ingested: 1, duplicate: 1, rejected: [] });
      expect((positionService.create as jest.Mock).mock.calls[0][1]).toHaveLength(1);
    });
  });
});

describe('bulk envelope validation (the shapes the route ValidationPipes enforce)', () => {
  const schemas = [
    ['communications', ingestCommunicationsSchema, communicationRecord('a')],
    ['contents', ingestContentsSchema, { type: 'note', text: 'x' }],
    ['things', ingestThingsSchema, { name: 'Lamp' }],
    [
      'browser-activity',
      ingestBrowserActivitySchema,
      { time: '2026-01-01T00:00:00.000Z', url: 'https://example.com' },
    ],
    ['positions', ingestPositionsSchema, { time: '2026-01-01T00:00:00.000Z', source: 'gps' }],
  ] as const;

  it.each(schemas)('%s: rejects a batch over the 10,000-record cap with a 400', (_kind, schema, record) => {
    const pipe = new ValidationPipe(schema);
    const records = Array.from({ length: 10001 }, () => record);

    expect(() => pipe.transform({ records })).toThrow(BadRequestException);
    // 10,000 exactly is allowed.
    expect(schema.safeParse({ records: records.slice(0, 10000) }).success).toBe(true);
  });

  it.each(schemas)('%s: rejects an empty batch', (_kind, schema) => {
    expect(schema.safeParse({ records: [] }).success).toBe(false);
  });

  it('rejects a record failing its kind schema, reporting the zod issue path', () => {
    const pipe = new ValidationPipe(ingestCommunicationsSchema);

    let caught: BadRequestException | undefined;
    try {
      pipe.transform({ records: [{ ...communicationRecord('a'), communication_type: 'letter' }] });
    } catch (err) {
      caught = err as BadRequestException;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    const body = caught!.getResponse() as { message: string; errors: Array<{ path: (string | number)[] }> };
    expect(body.message).toBe('Validation failed');
    expect(body.errors[0].path).toEqual(['records', 0, 'communication_type']);
  });

  /**
   * `ci.position.location` is geography(Point, 4326), and PostGIS wraps an
   * out-of-range point instead of refusing it: `{x: 500, y: 200}` was stored as
   * `POINT(140 -20)` and answered `ingested 1` (RC2 QA, D5).
   */
  it('refuses a position whose coordinates are off the globe, naming the axis', () => {
    const pipe = new ValidationPipe(ingestPositionsSchema);
    const fix = (location: { x: number; y: number }) => ({
      records: [{ time: '2026-01-01T00:00:00.000Z', source: 'gps', location }],
    });
    const issues = (location: { x: number; y: number }) => {
      try {
        pipe.transform(fix(location));
      } catch (err) {
        return (
          (err as BadRequestException).getResponse() as { errors: Array<{ path: unknown; message: string }> }
        ).errors;
      }

      return [];
    };

    expect(issues({ x: 500, y: 200 })).toEqual([
      expect.objectContaining({
        path: ['records', 0, 'location', 'x'],
        message: 'location.x is a longitude and must be between -180 and 180',
      }),
      expect.objectContaining({
        path: ['records', 0, 'location', 'y'],
        message: 'location.y is a latitude and must be between -90 and 90',
      }),
    ]);
    expect(issues({ x: -122.4, y: 91 })).toEqual([
      expect.objectContaining({ message: 'location.y is a latitude and must be between -90 and 90' }),
    ]);
    expect(issues({ x: -180.0001, y: 0 })).toHaveLength(1);

    // The edges of the range are real places.
    for (const location of [
      { x: 180, y: 90 },
      { x: -180, y: -90 },
      { x: -122.4, y: 37.8 },
    ]) {
      expect(issues(location)).toEqual([]);
    }
  });
});
