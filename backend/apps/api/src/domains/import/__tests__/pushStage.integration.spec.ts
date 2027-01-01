import { OWNED_TABLES, refuseForeignLinks } from '@ci/common/persistence';
import {
  EntityIdentifierEntity,
  EntityIdentifierService,
  GraphIngestService,
  NodeEntity,
  RelationshipEntity,
} from '@ci/domains/graph';
import {
  GRAPH_EDGE_BACKFILL_QUEUE,
  GraphEdgeBackfillRequestEvent,
  PERSON_STUB_BACKFILL_QUEUE,
  PersonStubBackfillRequestEvent,
  SEARCH_INDEX_BACKFILL_QUEUE,
  SearchIndexBackfillRequestEvent,
} from '@ci/domains/maintenance/events';
import { GraphDeltaWriter } from '@ci/domains/memory';
import {
  ESTIMATE_LOCATION_REOPEN_QUEUE,
  EstimateLocationReopenRequestEvent,
} from '@ci/domains/memory/events';

import { createSyntheticTestUser } from '../../__tests__/support/applianceUser';
import { buildContact, parseContentLine, unfoldContentLines, type ContentLine } from '../datasources/vcard';
import { PushStage } from '../stages/PushStage';
import { CONTACT_IDENTIFIER_KEYS, CONTACT_NAMES_KEY, markSharedContactHandles } from '../staging/identity';
import { StagedWriter } from '../staging/StagedWriter';
import type { StageRunContext } from '../types';

import { createStagingHarness, importDatabase, type StagingHarness } from './support/stagingHarness';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * THE PUSH LEDGER, AGAINST REAL POSTGRES.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * The destinations themselves are mocked here — what they do with a record is
 * their own domain's business, tested there. What is NOT mocked is the part this
 * stage owns and only a database can show:
 *
 *  - `push_status` moves per ROW, so one poisoned record sits at `failed` while
 *    its 499 neighbours land. A cursor would have stranded all of them;
 *  - `entity_mappings` remembers what each staged entity resolved to, and the
 *    participants of a message are read back through it — the join that turns a
 *    staged edge into a real sender;
 *  - a resumed push reads `push_status = 'pending'`, so it costs O(remaining)
 *    and does not re-send what already went.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/pushStage.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(60_000);

describeWithDatabase(`the push stage (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());
  });

  afterAll(async () => {
    await teardown();
  });

  /** A stage wired to recording doubles for every destination. */
  function makeStage(
    overrides: {
      communicationCreate?: jest.Mock;
      contentCreate?: jest.Mock;
      graph?: GraphIngestService;
    } = {},
  ) {
    const sent: Array<{ destination: string; input: Record<string, unknown> }> = [];
    // Every destination takes an ARRAY and reports `inserted` per row — that is
    // the upserting path, and the flag is how the stage tells a row it WROTE
    // from one the destination already had. `inserted: false` is what a real
    // service returns when the provenance triple is already present.
    const record = (destination: string, inserted = true) =>
      jest.fn(async (_ctx: unknown, inputs: Array<Record<string, unknown>>) => {
        for (const input of inputs) {
          sent.push({ destination, input });
        }

        return inputs.map(() => ({ entity: { id: `${destination}-row` }, inserted }));
      });

    // The entity lane runs against the REAL GraphIngestService, not a double.
    //
    // It was a double once, and the double accepted a normalized handle in
    // `linkedId` — a `uuid` column — so every entity that had a handle failed
    // against the actual database and every entity without one was skipped.
    // Nothing resolved, and because `entity_mappings` stayed empty the
    // participant join silently produced nothing for any record. The mock
    // agreed with the code at every step.
    const logger = {
      setContext: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    const graph =
      overrides.graph ??
      new GraphIngestService(
        harness.dataSource.getRepository(NodeEntity),
        harness.dataSource.getRepository(RelationshipEntity),
        new EntityIdentifierService(
          harness.dataSource.getRepository(EntityIdentifierEntity),
          logger as never,
        ),
        logger as never,
        // Real, for the same reason the ingest service is: `ci.graph_deltas` is
        // written by the application now (the triggers were dropped), so a
        // doubled writer would let the entity lane resolve rows while recording
        // nothing — and the delta is what the insight summaries read.
        new GraphDeltaWriter(harness.dataSource, logger as never),
      );

    const communications = { createManyDetailed: overrides.communicationCreate ?? record('communications') };
    const positions = { create: record('position') };
    const receipts = {
      upsertFromExtraction: jest.fn(async (_ctx: unknown, input: Record<string, unknown>) => {
        sent.push({ destination: 'receipts', input });

        return {
          receipt: { id: 'receipt-row' },
          lines: [],
          productsResolved: 0,
          identifiersPromoted: 0,
          mints: [],
        };
      }),
    };
    const observations = {
      createMany: jest.fn(async (_ctx: unknown, inputs: Array<Record<string, unknown>>) => {
        for (const input of inputs) {
          sent.push({ destination: 'observations', input });
        }

        return { written: [], protectedByConfirmation: 0, duplicatesInBatch: 0, rejectedUnarbitered: 0 };
      }),
    };
    const objectIdentifiers = { upsertForSubjects: jest.fn(async () => 0) };

    // The post-push kicks ride pg-boss to the maintenance domain's sweeps,
    // tested in their own specs; here they only need to record what was
    // requested. There is more than one of them and they fail independently, so
    // the parameters are spelled out rather than elided — a test that wants to
    // poison one kick has to be able to tell them apart.
    const signals = {
      send: jest.fn(async (_event: string, _payload: unknown, _options: unknown) => ['job-1']),
    };

    const stage = new PushStage(
      harness.dataSource,
      communications as never,
      { createManyDetailed: overrides.contentCreate ?? record('content') } as never,
      { createDetailed: record('events') } as never,
      { createManyDetailed: record('things') } as never,
      // The commerce plane. `upsertFromExtraction` is one call per receipt and
      // `createMany` reports batch totals, so neither returns the per-input
      // result shape `record()` builds — they get their own doubles.
      receipts as never,
      { createManyDetailed: record('product_models') } as never,
      observations as never,
      objectIdentifiers as never,
      // Positions carry no provenance triple, so this one never reports.
      positions as never,
      { createManyDetailed: record('browser_activity') } as never,
      graph as never,
      signals as never,
      logger as never,
    );

    return {
      stage,
      sent,
      graph,
      communications,
      positions,
      receipts,
      observations,
      objectIdentifiers,
      signals,
    };
  }

  /**
   * What the stage requested for ONE event, selected by name rather than by
   * position in the call log.
   *
   * The search assertion used to read `mock.calls[0]` behind a
   * `toHaveBeenCalledTimes(1)`, which quietly encoded "search is the only thing
   * a push kicks" into a test about what search is *asked for*. That stopped
   * being true when the graph-edge projection got its own sibling kick, and
   * this spec then failed for a reason it does not describe — while the
   * behaviour it names was working. Selecting by event id keeps each kick's
   * test about that kick and leaves the next sibling additive, without giving
   * up the assertion that matters: each event is requested exactly ONCE. The
   * sweeps are idempotent, but a duplicate request is a duplicate full pass.
   */
  function kicksFor<TPayload>(
    signals: { send: jest.Mock },
    event: string,
  ): Array<{ payload: TPayload; options: unknown }> {
    return signals.send.mock.calls
      .filter((call: unknown[]) => call[0] === event)
      .map((call: unknown[]) => ({ payload: call[1] as TPayload, options: call[2] }));
  }

  function contextFor(runId: string): StageRunContext {
    return {
      userId: harness.userId,
      runId,
      stageId: '44444444-4444-4444-8444-444444444444',
      scratchDir: '/var/tmp/ci-import/test',
      progress: async () => undefined,
    };
  }

  /**
   * Stage one email with a sender and two recipients, the shape gmail emits, or with
   * the edges and headers a case asks for.
   */
  async function stageEmailWithParticipants(
    participants: ReadonlyArray<readonly [handle: string, relation: string]> = [
      ['alice@example.com', 'from'],
      ['bob@example.com', 'to'],
      ['carol@example.com', 'cc'],
    ],
    metadata: Record<string, unknown> = { Subject: 'Hello' },
  ): Promise<string> {
    const runId = await harness.startRun();
    const { dataSource, userId } = harness;

    const [item] = await dataSource.query<Array<{ id: string }>>(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, metadata)
       VALUES ($1::uuid, $2::uuid, 'gmail', 'email', 'msg-1', now(), $3::jsonb)
       RETURNING id`,
      [runId, userId, JSON.stringify(metadata)],
    );

    for (const [handle, relation] of participants) {
      const [entity] = await dataSource.query<Array<{ id: string }>>(
        `INSERT INTO ci_import.staged_entities
           (run_id, user_id, type, name, metadata, identity_key, data_source)
              VALUES ($1::uuid, $2::uuid, 'contact', $3, '{}'::jsonb, $3, 'gmail')
           RETURNING id`,
        [runId, userId, handle],
      );

      await dataSource.query(
        `INSERT INTO ci_import.staged_relationships (run_id, item_id, entity_id, relation, metadata)
              VALUES ($1::uuid, $2::uuid, $3::uuid, $4, '{}'::jsonb)`,
        [runId, item.id, entity.id, relation],
      );
    }

    return runId;
  }

  it('resolves staged entities before the records that name them, and records the mapping', async () => {
    const runId = await stageEmailWithParticipants();
    const { stage } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    expect(outcome.detail.entities).toMatchObject({ resolved: 3, skipped: 0, failed: 0 });

    const mappings = await harness.dataSource.query<Array<{ server_entity_id: string }>>(
      `SELECT m.server_entity_id
         FROM ci_import.entity_mappings m
         JOIN ci_import.staged_entities e ON e.id = m.staged_entity_id
        WHERE e.run_id = $1::uuid`,
      [runId],
    );

    expect(mappings).toHaveLength(3);
  });

  it('counts a row whose destinations all already had it as deduped, not as a write', async () => {
    // The reason the services report `inserted` at all. Every destination
    // upserts, so a collision is absorbed silently — a re-push used to count as
    // 10,808 writes and report `deduped: 0` on an archive that was mostly
    // repeats, and the destination breakdown claimed 7,339 content records
    // where 2,354 rows existed.
    const runId = await stageEmailWithParticipants();
    const { stage, sent } = makeStage({
      communicationCreate: jest.fn(async (_ctx: unknown, inputs: Array<Record<string, unknown>>) => {
        for (const input of inputs) {
          sent.push({ destination: 'communications', input });
        }

        return inputs.map(() => ({ entity: { id: 'communication-row' }, inserted: false }));
      }),
    });

    const outcome = await stage.run(contextFor(runId));

    expect(outcome.detail).toMatchObject({ pushed: 0, deduped: 1, failed: 0 });
    // The record was still SENT — it just wrote nothing, so it must not inflate
    // the destination breakdown.
    expect(sent.filter((entry) => entry.destination === 'communications')).toHaveLength(1);
    expect(outcome.detail.destinations).not.toHaveProperty('communications');
  });

  it('requests a search-index backfill scoped to what it wrote, plus person for the entity lane', async () => {
    const runId = await stageEmailWithParticipants();
    const { stage, signals } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    const kicks = kicksFor<{ userId: string; entityTypes: string[]; requestedBy: string }>(
      signals,
      SearchIndexBackfillRequestEvent,
    );
    expect(kicks).toHaveLength(1);
    const [{ payload, options }] = kicks;
    expect(options).toEqual({ queue: SEARCH_INDEX_BACKFILL_QUEUE });
    const { userId, entityTypes, requestedBy } = payload;
    // One email pushed to communications + three contacts resolved: the kick
    // asks for exactly those types, never the server's full default sweep.
    expect(new Set(entityTypes)).toEqual(new Set(['communication', 'person']));
    expect(requestedBy).toBe(`import-run:${runId}`);
    // The pipeline sweeps the listener starts are user-scoped; the request
    // carries the import's owner.
    expect(userId).toBe(harness.userId);
    expect(outcome.detail.searchIndex).toMatchObject({
      requested: expect.arrayContaining(['communication', 'person']),
    });
  });

  it('requests the people-stub pass when it wrote communications, so their participants get people without an operator', async () => {
    const runId = await stageEmailWithParticipants();
    const { stage, signals } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    const kicks = kicksFor<{ userId: string; requestedBy: string }>(signals, PersonStubBackfillRequestEvent);

    expect(kicks).toHaveLength(1);
    const [{ payload, options }] = kicks;

    expect(options).toEqual({
      queue: PERSON_STUB_BACKFILL_QUEUE,
      singletonKey: `person-stubs:${harness.userId}`,
    });
    expect(payload).toEqual({ userId: harness.userId, requestedBy: `import-run:${runId}` });
    expect(outcome.detail.personStubs).toEqual({ requested: true });
  });

  it('requests a graph-edge projection for what it wrote, so pushed rows are reachable and not merely findable', async () => {
    // Searchable and reachable are different properties with different writers,
    // and for a long time a push kicked only the first: the QA corpus came out
    // fully searchable and 0.29% connected, so the graph view rendered a dust
    // cloud. `edgeProjectionSourcesFor` is unit-tested next door; what only a
    // real push can show is that this stage kicks it at all, scoped to the
    // destinations the push actually reached.
    const runId = await stageEmailWithParticipants();
    const { stage, signals } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    const kicks = kicksFor<{ userId: string; sources: string[]; requestedBy: string }>(
      signals,
      GraphEdgeBackfillRequestEvent,
    );
    expect(kicks).toHaveLength(1);
    const [{ payload, options }] = kicks;
    // Its own queue, not the search one: an event id is a wire contract, and a
    // `search-index-backfill` carrying graph work lies to whoever greps for it.
    expect(options).toEqual({ queue: GRAPH_EDGE_BACKFILL_QUEUE });
    const { userId, sources, requestedBy } = payload;
    // The email landed in communications and nowhere else, so that is the whole
    // request — never every source the matrix knows, which would turn a narrow
    // import into a full-corpus pass.
    expect(sources).toEqual(['communications']);
    expect(requestedBy).toBe(`import-run:${runId}`);
    expect(userId).toBe(harness.userId);
    expect(outcome.detail.graphEdges).toMatchObject({ requested: ['communications'] });
  });

  it('reports a search-index request failure in detail without failing the push — the rows are already in ci.*', async () => {
    const runId = await stageEmailWithParticipants();
    const { stage, signals } = makeStage();
    // Poisoned by EVENT rather than by call order: `mockRejectedValueOnce`
    // fails whichever kick the stage happens to send first, which makes this
    // spec depend on that order instead of on the kick it names.
    signals.send.mockImplementation(async (event: string) => {
      if (event === SearchIndexBackfillRequestEvent) {
        throw new Error('pgboss down');
      }

      return ['job-1'];
    });

    const outcome = await stage.run(contextFor(runId));

    expect(outcome.partial).toBe(false);
    expect(outcome.detail.searchIndex).toMatchObject({ error: 'pgboss down' });
    // And the sibling is not collateral damage. They are two requests on two
    // queues answering two questions; a queue that dropped the search request
    // still gets asked for the edges.
    expect(outcome.detail.graphEdges).toMatchObject({ requested: ['communications'] });
    expect(outcome.detail.graphEdges).not.toHaveProperty('error');
  });

  it('reports a graph-edge request failure the same way, with the search kick unaffected', async () => {
    const runId = await stageEmailWithParticipants();
    const { stage, signals } = makeStage();
    signals.send.mockImplementation(async (event: string) => {
      if (event === GraphEdgeBackfillRequestEvent) {
        throw new Error('pgboss down');
      }

      return ['job-1'];
    });

    const outcome = await stage.run(contextFor(runId));

    // Same fail-soft policy as its sibling, and for the same reason: the rows
    // are already in `ci.*` and the sweep is idempotent, so a failure to enqueue
    // is reported in the detail — never retried, and never a failed push.
    expect(outcome.partial).toBe(false);
    expect(outcome.detail.graphEdges).toMatchObject({ error: 'pgboss down' });
    expect(outcome.detail.searchIndex).not.toHaveProperty('error');
  });

  it('asks for a location-estimate re-open over the span of the locations it wrote', async () => {
    // A GPX track and a mail in one run. The track's fixes go to `position`,
    // the mail to `communications`; only the fixes can lend a photo a
    // coordinate, so the span is theirs and the mail's later date is not in it.
    const runId = await stageEmailWithParticipants();
    const { dataSource, userId } = harness;
    // Microseconds on the first, which a JS Date would have dropped.
    const fixes = [
      '2024-03-10T09:00:00.123456Z',
      '2024-03-10T10:00:00.000000Z',
      '2024-03-10T11:00:00.000000Z',
    ];

    for (const [index, at] of fixes.entries()) {
      await dataSource.query(
        `INSERT INTO ci_import.staged_items
           (run_id, user_id, data_source, classification, content_hash, occurred_at, latitude, longitude, metadata)
         VALUES ($1::uuid, $2::uuid, 'gpx', 'location', $3, $4::timestamptz, 38.7139, -9.1335, '{}'::jsonb)`,
        [runId, userId, `trkpt-${index}`, at],
      );
    }

    const { stage, signals } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    const kicks = kicksFor<{ userId: string; from: string; to: string; requestedBy: string }>(
      signals,
      EstimateLocationReopenRequestEvent,
    );
    expect(kicks).toHaveLength(1);
    const [{ payload, options }] = kicks;
    // No singletonKey: two runs pushing at once carry two different spans.
    expect(options).toEqual({ queue: ESTIMATE_LOCATION_REOPEN_QUEUE });
    expect(payload).toEqual({
      userId,
      from: fixes[0],
      to: fixes[2],
      requestedBy: `import-run:${runId}`,
    });
    expect(outcome.detail.locationEstimates).toEqual({ requested: { from: fixes[0], to: fixes[2] } });
  });

  it('asks for no location-estimate re-open when nothing it wrote carries a location', async () => {
    const runId = await stageEmailWithParticipants();
    const { stage, signals } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    expect(kicksFor(signals, EstimateLocationReopenRequestEvent)).toHaveLength(0);
    expect(outcome.detail).not.toHaveProperty('locationEstimates');
  });

  it('reports a location-estimate request failure in detail without failing the push', async () => {
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, latitude, longitude, metadata)
       VALUES ($1::uuid, $2::uuid, 'gpx', 'location', 'trkpt-0', '2024-03-10T09:00:00Z', 38.7139, -9.1335, '{}'::jsonb)`,
      [runId, harness.userId],
    );

    const { stage, signals } = makeStage();
    signals.send.mockImplementation(async (event: string) => {
      if (event === EstimateLocationReopenRequestEvent) {
        throw new Error('pgboss down');
      }

      return ['job-1'];
    });

    const outcome = await stage.run(contextFor(runId));

    expect(outcome.partial).toBe(false);
    expect(outcome.detail.locationEstimates).toMatchObject({ error: 'pgboss down' });
  });

  /** Stage one row with a coordinate. `occurredAt` null is a record its source gave no time. */
  async function stageLocated(
    runId: string,
    row: { dataSource: string; classification: string; hash: string; occurredAt: string | null },
  ): Promise<string> {
    const [item] = await harness.dataSource.query<Array<{ id: string }>>(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, latitude, longitude, metadata)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::timestamptz, 38.7139, -9.1335, '{}'::jsonb)
       RETURNING id`,
      [runId, harness.userId, row.dataSource, row.classification, row.hash, row.occurredAt],
    );

    return item.id;
  }

  function reopenKicks(signals: { send: jest.Mock }) {
    return kicksFor<{ userId: string; from: string; to: string; requestedBy: string }>(
      signals,
      EstimateLocationReopenRequestEvent,
    );
  }

  it('leaves an undated labeled place out of the span, though it reaches events with its pin', async () => {
    // A Takeout "Labeled places" entry has a coordinate and no time. It still
    // gets its events row, dated the import moment (`toCanonical`), so a span
    // that counted it would run from the track to today.
    const runId = await harness.startRun();
    const fixes = ['2024-03-10T09:00:00.000000Z', '2024-03-10T11:00:00.000000Z'];

    for (const [index, at] of fixes.entries()) {
      await stageLocated(runId, {
        dataSource: 'gpx',
        classification: 'location',
        hash: `trkpt-${index}`,
        occurredAt: at,
      });
    }

    await stageLocated(runId, {
      dataSource: 'google_maps_places',
      classification: 'place',
      hash: 'labeled-gym',
      occurredAt: null,
    });

    const { stage, signals, sent } = makeStage();

    await stage.run(contextFor(runId));

    expect(sent.filter(({ destination }) => destination === 'events')).toHaveLength(1);
    expect(reopenKicks(signals).map(({ payload }) => [payload.from, payload.to])).toEqual([
      [fixes[0], fixes[1]],
    ]);
  });

  it('asks for no re-open when the only location it wrote has no time', async () => {
    const runId = await harness.startRun();

    await stageLocated(runId, {
      dataSource: 'google_maps_places',
      classification: 'place',
      hash: 'labeled-home',
      occurredAt: null,
    });

    const { stage, signals, sent } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    expect(sent.filter(({ destination }) => destination === 'events')).toHaveLength(1);
    expect(reopenKicks(signals)).toHaveLength(0);
    expect(outcome.detail).not.toHaveProperty('locationEstimates');
  });

  it('counts a located photo whose event was written before its content row failed', async () => {
    // `events` comes before `content` in DESTINATION_ORDER and each
    // destination is its own write, so the event stays when the content write
    // refuses the row. The row ends `failed` with no `pushed_ref`.
    const runId = await harness.startRun();
    const takenAt = '2024-03-10T10:10:00.000000Z';
    const photoId = await stageLocated(runId, {
      dataSource: 'google_photos',
      classification: 'photo',
      hash: 'img-1010',
      occurredAt: takenAt,
    });

    const { stage, signals, sent } = makeStage({
      contentCreate: jest.fn(async () => {
        throw new Error('content rejected this record');
      }),
    });

    await stage.run(contextFor(runId));

    const [row] = await harness.dataSource.query<Array<{ push_status: string; pushed_ref: unknown }>>(
      `SELECT push_status, pushed_ref FROM ci_import.staged_items WHERE id = $1::uuid`,
      [photoId],
    );
    expect(row).toEqual({ push_status: 'failed', pushed_ref: null });
    expect(sent.filter(({ destination }) => destination === 'events')).toHaveLength(1);
    expect(sent.filter(({ destination }) => destination === 'position')).toHaveLength(0);
    expect(reopenKicks(signals).map(({ payload }) => [payload.from, payload.to])).toEqual([
      [takenAt, takenAt],
    ]);
  });

  it('counts a located row an earlier attempt left failed when this attempt writes nothing', async () => {
    // The stage can fail after marking rows and before its kicks. The
    // re-driven push then finds nothing pending. What the earlier attempt settled
    // still has to reach the request.
    const runId = await harness.startRun();
    const takenAt = '2024-03-10T10:10:00.000000Z';
    const photoId = await stageLocated(runId, {
      dataSource: 'google_photos',
      classification: 'photo',
      hash: 'img-1010',
      occurredAt: takenAt,
    });

    await harness.dataSource.query(
      `UPDATE ci_import.staged_items
          SET push_status = 'failed', push_error = 'content rejected this record'
        WHERE id = $1::uuid`,
      [photoId],
    );

    const { stage, signals, sent } = makeStage();

    await stage.run(contextFor(runId));

    expect(sent).toHaveLength(0);
    expect(reopenKicks(signals).map(({ payload }) => [payload.from, payload.to])).toEqual([
      [takenAt, takenAt],
    ]);
  });

  it('counts entities in its own total, so Read and Save agree on one import', async () => {
    // A real Amazon archive read 10,890 and saved 10,808. Nothing was lost: the
    // parse stage counts items AND entities, while this stage's denominator was
    // items alone, so the two steps described the same import with different
    // numbers and the 82 missing rows read as a silent drop.
    const runId = await stageEmailWithParticipants();
    const { stage } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    const [{ items }] = await harness.dataSource.query<Array<{ items: string }>>(
      `SELECT count(*) AS items FROM ci_import.staged_items WHERE run_id = $1::uuid`,
      [runId],
    );

    // One email, three contacts.
    expect(outcome.total).toBe(Number(items) + 3);
    expect(outcome.processed).toBe(outcome.total);
  });

  it('writes real ci.entities rows, with a linked id a uuid column accepts', async () => {
    // The bug in one test. `linked_id` is a uuid; the handle used to be written
    // into it directly, so this INSERT failed for every entity that had one.
    const runId = await stageEmailWithParticipants();
    const { stage } = makeStage();

    await stage.run(contextFor(runId));

    const rows = await harness.dataSource.query<Array<{ entity_type: string; linked_table: string }>>(
      `SELECT e.entity_type, e.linked_table
         FROM ci.entities e
         JOIN ci_import.entity_mappings m ON m.server_entity_id = e.entity_id
         JOIN ci_import.staged_entities s ON s.id = m.staged_entity_id
        WHERE s.run_id = $1::uuid`,
      [runId],
    );

    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.entity_type === 'Person')).toBe(true);
    // Namespaced by the parser that produced them, per GraphIngestService.
    expect(rows.every((row) => row.linked_table === 'import:gmail')).toBe(true);
  });

  it('indexes each handle in ci.entity_identifiers, which is what links people later', async () => {
    // Without these rows a person imported from one export can never be matched
    // to the same person in another — the table was empty on a real import.
    const runId = await stageEmailWithParticipants();
    const { stage } = makeStage();

    await stage.run(contextFor(runId));

    const identifiers = await harness.dataSource.query<Array<{ value_normalized: string }>>(
      `SELECT i.value_normalized
         FROM ci.entity_identifiers i
         JOIN ci_import.entity_mappings m ON m.server_entity_id = i.entity_id
         JOIN ci_import.staged_entities s ON s.id = m.staged_entity_id
        WHERE s.run_id = $1::uuid AND i.kind = 'email'
        ORDER BY i.value_normalized`,
      [runId],
    );

    expect(identifiers.map((row) => row.value_normalized)).toEqual([
      'alice@example.com',
      'bob@example.com',
      'carol@example.com',
    ]);
  });

  it('resolves the same handle to the same row on a re-import', async () => {
    // Idempotency is the reason the identity is a natural key rather than a
    // fresh uuid: a second import of the same archive must not double everyone.
    const { stage } = makeStage();

    const first = await stageEmailWithParticipants();
    await stage.run(contextFor(first));

    const second = await stageEmailWithParticipants();
    await stage.run(contextFor(second));

    const [{ count }] = await harness.dataSource.query<Array<{ count: string }>>(
      `SELECT count(DISTINCT m.server_entity_id) AS count
         FROM ci_import.entity_mappings m
         JOIN ci_import.staged_entities s ON s.id = m.staged_entity_id
        WHERE s.run_id IN ($1::uuid, $2::uuid)`,
      [first, second],
    );

    expect(Number(count)).toBe(3);
  });

  it('grows a person on a later export instead of replacing it, and keeps what a merge added', async () => {
    // Two exports of one address book. The parser declares URLs and Phones as
    // accumulating; the staged row carries that declaration to the push, and
    // the push unions those keys into the person rather than replacing them.
    // Between the exports a merge folded a duplicate's number into him — which
    // the second export's refresh used to erase.
    const card = (url: string) => ({
      entity: {
        type: 'contact',
        name: 'Gus Oduya',
        attributes: [{ name: 'phone', value: '(202) 555-0173', identity: true }],
        metadata: { Source: 'vCard', Phones: ['(202) 555-0173'], URLs: [url] },
        accumulate: ['Phones', 'URLs'],
      },
    });
    const personFor = async (runId: string) => {
      const [mapped] = await harness.dataSource.query<Array<{ server_entity_id: string }>>(
        `SELECT m.server_entity_id
           FROM ci_import.entity_mappings m
           JOIN ci_import.staged_entities s ON s.id = m.staged_entity_id
          WHERE s.run_id = $1::uuid`,
        [runId],
      );

      return mapped.server_entity_id;
    };

    const { stage } = makeStage();

    const first = await harness.writerFor('vcard');
    first.writer.push(card('https://gus.example/a'));
    await first.writer.settled();

    const [staged] = await harness.dataSource.query<Array<{ accumulate: string[] }>>(
      `SELECT accumulate FROM ci_import.staged_entities WHERE run_id = $1::uuid`,
      [first.runId],
    );
    // The parser's own keys, then the ones staging accumulates for every contact.
    expect(staged.accumulate).toEqual(['Phones', 'URLs', ...CONTACT_IDENTIFIER_KEYS, CONTACT_NAMES_KEY]);

    await stage.run(contextFor(first.runId));
    const gus = await personFor(first.runId);

    // PersonMergeService's fold, in effect: a duplicate's number unioned in.
    await harness.dataSource.query(
      `UPDATE ci.entities SET properties = properties || '{"phones": ["2025550173", "2025550188"]}'::jsonb
        WHERE entity_id = $1`,
      [gus],
    );

    const second = await harness.writerFor('vcard');
    second.writer.push(card('https://gus.example/b'));
    await second.writer.settled();
    await stage.run(contextFor(second.runId));

    expect(await personFor(second.runId)).toBe(gus);

    const [after] = await harness.dataSource.query<Array<{ properties: Record<string, unknown> }>>(
      `SELECT properties FROM ci.entities WHERE entity_id = $1`,
      [gus],
    );

    expect(after.properties).toMatchObject({
      URLs: ['https://gus.example/a', 'https://gus.example/b'],
      Phones: ['(202) 555-0173'],
      phones: ['2025550173', '2025550188'],
    });
  });

  it('attaches the sender and recipients to the communication it pushes', async () => {
    const runId = await stageEmailWithParticipants();
    const { stage, sent } = makeStage();

    await stage.run(contextFor(runId));

    const communication = sent.find((entry) => entry.destination === 'communications');

    // Read back through the mapping table rather than from a mock's memory: the
    // participant ids are only correct if the join the stage itself uses agrees.
    const resolved = new Map(
      (
        await harness.dataSource.query<Array<{ identity_key: string; server_entity_id: string }>>(
          `SELECT s.identity_key, m.server_entity_id
             FROM ci_import.entity_mappings m
             JOIN ci_import.staged_entities s ON s.id = m.staged_entity_id
            WHERE s.run_id = $1::uuid`,
          [runId],
        )
      ).map((row) => [row.identity_key, row.server_entity_id]),
    );

    // The regression this closes: a full-mbox import once recorded 15,434 items
    // and ZERO relationships, so every message arrived with no sender at all.
    expect(communication?.input.from_entity_id).toBe(resolved.get('alice@example.com'));
    expect(communication?.input.to_entity_ids).toEqual([
      resolved.get('bob@example.com'),
      resolved.get('carol@example.com'),
    ]);
  });

  /**
   * Run the push once with a messages service that cannot write. That first attempt
   * resolves the people and leaves the message failed. Returns what each staged
   * handle resolved to.
   */
  async function resolveAndFailTheMessage(runId: string): Promise<Map<string, string>> {
    const first = makeStage({
      communicationCreate: jest.fn(async () => {
        throw new Error('communications rejected this record');
      }),
    });

    await first.stage.run(contextFor(runId));

    return new Map(
      (
        await harness.dataSource.query<Array<{ identity_key: string; server_entity_id: string }>>(
          `SELECT s.identity_key, m.server_entity_id
             FROM ci_import.entity_mappings m
             JOIN ci_import.staged_entities s ON s.id = m.staged_entity_id
            WHERE s.run_id = $1::uuid`,
          [runId],
        )
      ).map((row) => [row.identity_key, row.server_entity_id]),
    );
  }

  /** What Retry does to the run's failed rows (`ImportRunService.resetFailedRows`). */
  async function requeueFailedRows(runId: string): Promise<void> {
    await harness.dataSource.query(
      `UPDATE ci_import.staged_items
          SET push_status = 'pending', push_error = NULL, pushed_at = NULL
        WHERE run_id = $1::uuid AND push_status = 'failed'`,
      [runId],
    );
  }

  /**
   * A run's entities are resolved once and the mapping outlives the row it names. A
   * person deleted while the push runs on or before Retry re-sends the rows an earlier
   * attempt could not write is still in `entity_mappings`. Retry only re-resolves the
   * entities that FAILED. The messages service takes only the owner's own rows as a
   * sender or recipient (`refuseForeignLinks`), so a message that still named the
   * deleted person was refused. It was refused again on every retry.
   */
  it('leaves off a sender whose person was deleted after the entities were resolved', async () => {
    const runId = await stageEmailWithParticipants();
    const { dataSource, userId } = harness;
    const resolved = await resolveAndFailTheMessage(runId);

    // The owner deletes the sender before retrying, as deleting a person does.
    await dataSource.query(
      `DELETE FROM ci.entities WHERE entity_id = $1::uuid AND owner_user_id = $2::uuid`,
      [resolved.get('alice@example.com'), userId],
    );
    await requeueFailedRows(runId);

    const second = makeStage();
    const outcome = await second.stage.run(contextFor(runId));
    const communication = second.sent.find((entry) => entry.destination === 'communications');
    const from = communication?.input.from_entity_id as string | undefined;
    const to = communication?.input.to_entity_ids as string[] | undefined;

    expect(outcome.detail).toMatchObject({ failed: 0 });
    expect(from).toBeUndefined();
    expect(to).toEqual([resolved.get('bob@example.com'), resolved.get('carol@example.com')]);
    // The check the messages service runs before it writes.
    await expect(
      refuseForeignLinks(
        dataSource,
        userId,
        [
          { field: 'from_entity_id', ...OWNED_TABLES.entities, ids: [from] },
          { field: 'to_entity_ids', ...OWNED_TABLES.entities, ids: to ?? [] },
        ],
        'message',
      ),
    ).resolves.toBeUndefined();
  });

  /**
   * A row that exists is not enough: it has to be the run owner's, as the services
   * ask. The push never maps a staged entity onto another account's row, so this
   * pins the owner half of the lookup rather than a path the push takes.
   */
  it("leaves off a mapped person whose row is another account's", async () => {
    const runId = await stageEmailWithParticipants();
    const { dataSource } = harness;
    const strangerId = await createSyntheticTestUser(
      (sql, params) => dataSource.query(sql, params),
      'PushStageStranger',
    );

    try {
      const [theirs] = await dataSource.query<Array<{ entity_id: string }>>(
        `INSERT INTO ci.entities (entity_type, name, owner_user_id)
              VALUES ('Person', 'Bob', $1::uuid)
           RETURNING entity_id`,
        [strangerId],
      );
      const resolved = await resolveAndFailTheMessage(runId);

      await dataSource.query(
        `UPDATE ci_import.entity_mappings m
            SET server_entity_id = $2::uuid
           FROM ci_import.staged_entities s
          WHERE s.id = m.staged_entity_id AND s.run_id = $1::uuid AND s.identity_key = 'bob@example.com'`,
        [runId, theirs.entity_id],
      );
      await requeueFailedRows(runId);

      const second = makeStage();
      const outcome = await second.stage.run(contextFor(runId));
      const communication = second.sent.find((entry) => entry.destination === 'communications');

      expect(outcome.detail).toMatchObject({ failed: 0 });
      expect(communication?.input.from_entity_id).toBe(resolved.get('alice@example.com'));
      expect(communication?.input.to_entity_ids).toEqual([resolved.get('carol@example.com')]);
    } finally {
      await dataSource.query(`DELETE FROM ci.entities WHERE owner_user_id = $1::uuid`, [strangerId]);
      await dataSource.query(`DELETE FROM ci.users WHERE id = $1::uuid`, [strangerId]);
    }
  });

  /**
   * Mail with no delivery headers reads as the owner's sent copy until the push knows
   * the sender is somebody else (`directionAfterSender`). A sender deleted before
   * Retry still says so. The mail stays inbound and nobody is made its sender.
   */
  it('keeps a header-less mail to the owner inbound when its sender was deleted before Retry', async () => {
    const { dataSource, userId } = harness;
    const [{ email }] = await dataSource.query<Array<{ email: string }>>(
      `SELECT email FROM ci.users WHERE id = $1::uuid`,
      [userId],
    );
    const runId = await stageEmailWithParticipants(
      [
        ['alice@example.com', 'from'],
        [email, 'to'],
      ],
      {
        Subject: 'Lunch',
        From: 'Alice <alice@example.com>',
        To: email,
        Direction: 'outbound',
        DirectionBasis: 'no_delivery_trace',
      },
    );
    const resolved = await resolveAndFailTheMessage(runId);
    const [{ entity_id: selfId }] = await dataSource.query<Array<{ entity_id: string }>>(
      `SELECT entity_id FROM ci.users WHERE id = $1::uuid`,
      [userId],
    );

    // The owner's own address went to their self Person, as it does for real mail.
    expect(resolved.get(email)).toBe(selfId);

    await dataSource.query(
      `DELETE FROM ci.entities WHERE entity_id = $1::uuid AND owner_user_id = $2::uuid`,
      [resolved.get('alice@example.com'), userId],
    );
    await requeueFailedRows(runId);

    const second = makeStage();
    const outcome = await second.stage.run(contextFor(runId));
    const communication = second.sent.find((entry) => entry.destination === 'communications');

    expect(outcome.detail).toMatchObject({ failed: 0 });
    expect(communication?.input.direction).toBe('inbound');
    expect(communication?.input.from_entity_id).toBeUndefined();
  });

  it('resolves a handle-less entity by name, without filing it as a contact', async () => {
    // Handle-less entities used to be skipped outright, on the grounds that a
    // null key would mint a duplicate every run. That cost a real Amazon import
    // all 69 of its artists and 12 of its genres. A name IS a stable key for the
    // things that have no handle by nature, so they resolve — as a Concept, not
    // as a person, which is the part that actually mattered.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_entities
         (run_id, user_id, type, name, metadata, identity_key, data_source)
            VALUES ($1::uuid, $2::uuid, 'album', 'European Vacation', '{}'::jsonb, NULL, 'google_photos')`,
      [runId, harness.userId],
    );

    const { stage } = makeStage();
    const outcome = await stage.run(contextFor(runId));

    expect(outcome.detail.entities).toMatchObject({ resolved: 1, skipped: 0, failed: 0 });

    const [row] = await harness.dataSource.query<Array<{ entity_type: string }>>(
      `SELECT e.entity_type
         FROM ci.entities e
         JOIN ci_import.entity_mappings m ON m.server_entity_id = e.entity_id
         JOIN ci_import.staged_entities s ON s.id = m.staged_entity_id
        WHERE s.run_id = $1::uuid`,
      [runId],
    );

    expect(row.entity_type).toBe('Concept');
  });

  it('skips only an entity with nothing at all to key on', async () => {
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_entities (run_id, user_id, type, name, metadata, identity_key)
            VALUES ($1::uuid, $2::uuid, 'album', NULL, '{}'::jsonb, NULL)`,
      [runId, harness.userId],
    );

    const { stage } = makeStage();
    const outcome = await stage.run(contextFor(runId));

    expect(outcome.detail.entities).toMatchObject({ resolved: 0, skipped: 1 });
    // `skipped` is a decision, not an absence — a resumed push must not
    // reconsider it.
    const [row] = await harness.dataSource.query<Array<{ push_status: string }>>(
      `SELECT push_status FROM ci_import.staged_entities WHERE run_id = $1::uuid`,
      [runId],
    );

    expect(row.push_status).toBe('skipped');
    // Skipped, counted, NAMED — and not `partial`. Nothing about this row can
    // change on a retry or on a re-import of the same export: the record it was
    // built from carries no name and no handle. See the `partial` computation
    // in PushStage; the loss is reported instead of being made into a badge
    // that a corpus with one such row would wear forever.
    expect(outcome.partial).toBe(false);
    expect(outcome.detail.entities).toMatchObject({
      unresolved: 1,
      unresolvedDetail: {
        reason: 'entity_unresolved',
        message: 'no stable name or handle to resolve by',
        count: 1,
        // NULL data_source and empty metadata: the fallback that at least makes
        // the row itself reachable.
        examples: [expect.stringContaining('unknown: staged row ')],
      },
    });
  });

  it('says nothing about unresolved entities when there are none', async () => {
    // `unresolvedDetail` is absent, not an empty shell: every ordinary run
    // would otherwise carry a report of nothing having gone wrong.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_entities (run_id, user_id, type, name, metadata, identity_key)
            VALUES ($1::uuid, $2::uuid, 'contact', 'Alice', '{}'::jsonb, 'alice@example.com')`,
      [runId, harness.userId],
    );

    const outcome = await makeStage().stage.run(contextFor(runId));

    expect(outcome.detail.entities).not.toHaveProperty('unresolvedDetail');
  });

  it('does not report partial for a bookkeeping-type entity, even though it is skipped', async () => {
    // `email_thread` is deliberately excluded from the graph (isGraphExcluded)
    // — gmail stages one per thread, so if this counted toward `partial` the
    // same way an unresolvable entity does, an ordinary Gmail import would
    // report `partial` on every single run. The regression this guards: the
    // two skip reasons used to be indistinguishable, and wiring `partial`
    // straight off `entities.skipped > 0` would have made that true.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_entities (run_id, user_id, type, name, metadata, identity_key)
            VALUES ($1::uuid, $2::uuid, 'email_thread', NULL, '{}'::jsonb, NULL)`,
      [runId, harness.userId],
    );

    const { stage } = makeStage();
    const outcome = await stage.run(contextFor(runId));

    expect(outcome.detail.entities).toMatchObject({ resolved: 0, skipped: 1, unresolved: 0, failed: 0 });

    const [row] = await harness.dataSource.query<Array<{ push_status: string }>>(
      `SELECT push_status FROM ci_import.staged_entities WHERE run_id = $1::uuid`,
      [runId],
    );

    expect(row.push_status).toBe('skipped');
    expect(outcome.partial).toBe(false);
  });

  it('still reports an unresolvable entity, and its reason, across a resume', async () => {
    // A resumed push re-derives its counters from the ledger (`settledCounts`)
    // rather than the in-memory attempt, so the "genuinely unresolvable" signal
    // has to survive that round trip too — not just the first attempt. The
    // report is read from the same ledger for exactly this reason: the second
    // attempt has no rows of its own to count, and reporting the loss only on
    // the attempt that happened to see it first is how it went missing before.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_entities (run_id, user_id, type, name, metadata, identity_key)
            VALUES ($1::uuid, $2::uuid, 'album', NULL, '{}'::jsonb, NULL)`,
      [runId, harness.userId],
    );

    const first = await makeStage().stage.run(contextFor(runId));

    expect(first.partial).toBe(false);

    const second = await makeStage().stage.run(contextFor(runId));

    expect(second.detail.entities).toMatchObject({
      resolved: 0,
      skipped: 1,
      unresolved: 1,
      failed: 0,
      unresolvedDetail: { reason: 'entity_unresolved', count: 1 },
    });
    expect(second.partial).toBe(false);
  });

  it('keeps a bookkeeping exclusion non-partial across a resume', async () => {
    // The other half of the resume regression: settledCounts must not mistake
    // an already-skipped bookkeeping row for an unresolved one either.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_entities (run_id, user_id, type, name, metadata, identity_key)
            VALUES ($1::uuid, $2::uuid, 'email_thread', NULL, '{}'::jsonb, NULL)`,
      [runId, harness.userId],
    );

    const first = await makeStage().stage.run(contextFor(runId));

    expect(first.partial).toBe(false);

    const second = await makeStage().stage.run(contextFor(runId));

    expect(second.detail.entities).toMatchObject({ resolved: 0, skipped: 1, unresolved: 0, failed: 0 });
    expect(second.partial).toBe(false);
  });

  it('fails one poisoned row without stranding the rest', async () => {
    const runId = await harness.startRun();
    const { dataSource, userId } = harness;

    for (const hash of ['good-1', 'poison', 'good-2']) {
      await dataSource.query(
        `INSERT INTO ci_import.staged_items
           (run_id, user_id, data_source, classification, content_hash, occurred_at, metadata)
         VALUES ($1::uuid, $2::uuid, 'gmail', 'email', $3, now(), '{}'::jsonb)`,
        [runId, userId, hash],
      );
    }

    const communicationCreate = jest.fn(async (_ctx: unknown, inputs: Array<{ source_id?: string }>) => {
      if (inputs.some((input) => input.source_id === 'poison')) {
        throw new Error('communications rejected this record');
      }

      return inputs.map(() => ({ entity: { id: 'communication-row' }, inserted: true }));
    });

    const { stage } = makeStage({ communicationCreate });
    const outcome = await stage.run(contextFor(runId));

    // All three rows were resolved, so the bar reaches its total; the breakdown
    // is what says two landed and one did not. Counting only successes made a
    // stage that examined everything report as half finished.
    expect(outcome.processed).toBe(3);
    expect(outcome.detail).toMatchObject({ pushed: 2, failed: 1 });
    // A partly-pushed run is not a failed one: two records are in ci.* and useful.
    expect(outcome.partial).toBe(true);

    const rows = await dataSource.query<
      Array<{ content_hash: string; push_status: string; push_error: string }>
    >(
      `SELECT content_hash, push_status, push_error FROM ci_import.staged_items
        WHERE run_id = $1::uuid ORDER BY content_hash`,
      [runId],
    );

    expect(rows.map((row) => [row.content_hash, row.push_status])).toEqual([
      ['good-1', 'pushed'],
      ['good-2', 'pushed'],
      ['poison', 'failed'],
    ]);
    expect(rows[2].push_error).toMatch(/rejected this record/);
  });

  /**
   * Out of disk is the one error the per-row quarantine gets wrong. Nothing
   * about the record caused it and nothing about the next one avoids it, so
   * marking it `failed` and carrying on wrote the same failure into every
   * remaining row — hammering a full database on the way — and then reported
   * `partial` over an import that had simply run out of room. The real incident
   * surfaced as an OCI error from the container runtime; the import itself said
   * nothing about disk at all.
   */
  it('aborts the whole stage on a full database instead of failing every remaining row', async () => {
    const runId = await harness.startRun();
    const { dataSource, userId } = harness;

    for (const hash of ['nospc-1', 'nospc-2', 'nospc-3']) {
      await dataSource.query(
        `INSERT INTO ci_import.staged_items
           (run_id, user_id, data_source, classification, content_hash, occurred_at, metadata)
         VALUES ($1::uuid, $2::uuid, 'gmail', 'email', $3, now(), '{}'::jsonb)`,
        [runId, userId, hash],
      );
    }

    // Exactly what node-postgres hands back when Postgres cannot extend a file.
    const communicationCreate = jest.fn(async () => {
      throw Object.assign(new Error('could not extend file "base/16384/2619": No space left on device'), {
        code: '53100',
      });
    });

    const { stage } = makeStage({ communicationCreate });

    await expect(stage.run(contextFor(runId))).rejects.toThrow(/database volume/);

    const rows = await dataSource.query<Array<{ push_status: string }>>(
      `SELECT push_status FROM ci_import.staged_items WHERE run_id = $1::uuid`,
      [runId],
    );

    // NOT three `failed` rows with no route back. The stage stopped at the
    // first one, and everything it never reached is still `pending` — which is
    // exactly the state the push resumes from once space is freed.
    expect(rows.filter((row) => row.push_status === 'failed')).toHaveLength(0);
    expect(rows.filter((row) => row.push_status === 'pending')).toHaveLength(3);

    // One attempt, then stop — not one per remaining row.
    expect(communicationCreate).toHaveBeenCalledTimes(1);
  });

  it('reports both the database size and its remaining room on every push', async () => {
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, metadata)
       VALUES ($1::uuid, $2::uuid, 'gmail', 'email', 'storage-1', now(), '{}'::jsonb)`,
      [runId, harness.userId],
    );

    const { stage } = makeStage();
    const outcome = await stage.run(contextFor(runId));

    // "How much room did the last import leave?" is the number that says
    // whether the next one fits, and nothing recorded it before.
    expect(outcome.detail.storage).toMatchObject({ databaseBytes: expect.any(Number) });
  });

  it('resumes over what is left rather than re-sending what already went', async () => {
    const runId = await stageEmailWithParticipants();
    const first = makeStage();

    const firstOutcome = await first.stage.run(contextFor(runId));

    expect(first.sent.length).toBeGreaterThan(0);

    // A second run of the same stage — what a redelivered job looks like. The
    // query IS the resume point, so there is nothing pending left to send. The
    // counters are seeded from the ledger, though, so the outcome still
    // describes the run — not an import that apparently vanished.
    const second = makeStage();
    const outcome = await second.stage.run(contextFor(runId));

    expect(second.sent).toHaveLength(0);
    expect(outcome.processed).toBe(firstOutcome.processed);
    expect(outcome.total).toBe(firstOutcome.total);
  });

  it("counts a dead attempt's settled rows when it resumes mid-run", async () => {
    // A push killed mid-run leaves the ledger half settled. The resumed attempt
    // sends only the remainder, but its numbers must not restart the arithmetic
    // against the remainder: a run killed at 50k/305k resumes at 50k/305k, not
    // 0/255k.
    const runId = await harness.startRun();

    for (const hash of ['settled-by-dead-attempt', 'left-1', 'left-2']) {
      await harness.dataSource.query(
        `INSERT INTO ci_import.staged_items
           (run_id, user_id, data_source, classification, content_hash, occurred_at, metadata)
         VALUES ($1::uuid, $2::uuid, 'gmail', 'email', $3, now(), '{}'::jsonb)`,
        [runId, harness.userId, hash],
      );
    }

    await harness.dataSource.query(
      `UPDATE ci_import.staged_items
          SET push_status = 'pushed', pushed_at = now()
        WHERE run_id = $1::uuid AND content_hash = 'settled-by-dead-attempt'`,
      [runId],
    );

    const ticks: Array<{ processed: number; total?: number | null; phase?: string }> = [];
    const { stage, sent } = makeStage();
    const outcome = await stage.run({
      ...contextFor(runId),
      progress: async (update) => {
        ticks.push(update);
      },
    });

    expect(sent).toHaveLength(2);

    expect(outcome.processed).toBe(3);
    expect(outcome.total).toBe(3);
    expect(outcome.detail).toMatchObject({ pushed: 3, deduped: 0, failed: 0 });

    // The very first tick of the resumed attempt already stands on the dead
    // attempt's work — the bar never dips below where the run died.
    const firstPushing = ticks.find((tick) => tick.phase === 'pushing');

    expect(firstPushing).toMatchObject({ processed: 1, total: 3 });
  });

  it('sends every destination a batch, which is the path that upserts', async () => {
    // `create` with one row inserts and throws on a duplicate; only the batch
    // method is an upsert on the provenance triple. Two audiobook listens are
    // two events but ONE content row, because content is keyed on the work's
    // URI — so the single-row path raised
    // "duplicate key value violates content_source_identity_uniq" on the second.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, metadata)
       VALUES ($1::uuid, $2::uuid, 'audible', 'listen', 'listen-1', now(), '{}'::jsonb)`,
      [runId, harness.userId],
    );

    const { stage, sent } = makeStage();

    await stage.run(contextFor(runId));

    // media.listen fans out to events and content; both must have been handed
    // an array, or the mock would not have recorded anything.
    expect(sent.map((entry) => entry.destination).sort()).toEqual(['content', 'events']);
  });

  it('counts a duplicate as deduped, not as a failure', async () => {
    // The record is in ci.* — it just arrived earlier. Reporting that as failure
    // makes a re-import look broken and marks rows for a retry that can never
    // succeed.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, metadata)
       VALUES ($1::uuid, $2::uuid, 'audible', 'email', 'dupe-1', now(), '{}'::jsonb)`,
      [runId, harness.userId],
    );

    const duplicate = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
    });
    const { stage } = makeStage({
      communicationCreate: jest.fn(async () => {
        throw duplicate;
      }),
    });

    const outcome = await stage.run(contextFor(runId));

    expect(outcome.detail).toMatchObject({ pushed: 0, deduped: 1, failed: 0 });
    // A run that deduped everything still finished its work.
    expect(outcome.processed).toBe(outcome.total);

    const [row] = await harness.dataSource.query<Array<{ push_status: string; push_error: string | null }>>(
      `SELECT push_status, push_error FROM ci_import.staged_items WHERE run_id = $1::uuid`,
      [runId],
    );

    // `skipped`, so a resumed push does not reconsider it forever.
    expect(row.push_status).toBe('skipped');
    expect(row.push_error).toBeNull();
  });

  it('records which destinations a row reached', async () => {
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, latitude, longitude, metadata)
       VALUES ($1::uuid, $2::uuid, 'twitter', 'message', 'geo-1', now(), 37.79, -122.39, '{}'::jsonb)`,
      [runId, harness.userId],
    );

    const { stage } = makeStage();

    await stage.run(contextFor(runId));

    const [row] = await harness.dataSource.query<Array<{ pushed_ref: { destinations: string[] } }>>(
      `SELECT pushed_ref FROM ci_import.staged_items WHERE run_id = $1::uuid`,
      [runId],
    );

    // A geotagged message is both a communication and a GPS donor.
    expect(row.pushed_ref.destinations).toEqual(['communications', 'position']);
  });

  it('puts a place shared on WhatsApp in the conversation, and never in the positions', async () => {
    // The first row is what the importer stages now. The second is what it staged before, which a
    // later push or a retry can still meet.
    const runId = await harness.startRun();
    const text = 'location: https://maps.google.com/?q=37.7749,-122.4194';
    const metadata = {
      Sender: 'Alice',
      Conversation: 'Family',
      Source: 'WhatsApp',
      Text: text,
      Location: '37.7749, -122.4194',
    };

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, latitude, longitude, metadata)
       VALUES ($1::uuid, $2::uuid, 'whatsapp', 'message', 'pin-now', now(), NULL, NULL, $3::jsonb),
              ($1::uuid, $2::uuid, 'whatsapp', 'location', 'pin-before', now(), 37.7749, -122.4194, $3::jsonb)`,
      [runId, harness.userId, JSON.stringify(metadata)],
    );

    const { stage, sent, positions } = makeStage();

    const outcome = await stage.run(contextFor(runId));

    expect(outcome.detail).toMatchObject({ pushed: 2, failed: 0 });
    expect(positions.create).not.toHaveBeenCalled();
    expect(
      sent.map(({ destination, input }) => [destination, input.source_id, input.content]).sort(),
    ).toEqual([
      ['communications', 'pin-before', text],
      ['communications', 'pin-now', text],
    ]);
    expect(sent.map(({ input }) => input.metadata)).toEqual([
      expect.objectContaining({ Sender: 'Alice', Location: '37.7749, -122.4194' }),
      expect.objectContaining({ Sender: 'Alice', Location: '37.7749, -122.4194' }),
    ]);
  });

  it('pushes positions without emitting position.created per point', async () => {
    // Every other destination's batch path already defers indexing to the
    // post-load machinery; PositionService defers only when ASKED
    // (emitCreated:false). Without it a Location History import emits one
    // event per GPS point — hundreds of thousands of warnings when nothing
    // listens on that queue.
    const runId = await harness.startRun();

    await harness.dataSource.query(
      `INSERT INTO ci_import.staged_items
         (run_id, user_id, data_source, classification, content_hash, occurred_at, latitude, longitude, metadata)
       VALUES ($1::uuid, $2::uuid, 'google_location', 'location', 'geo-quiet-1', now(), 37.79, -122.39, '{}'::jsonb)`,
      [runId, harness.userId],
    );

    const { stage, positions } = makeStage();

    await stage.run(contextFor(runId));

    expect(positions.create).toHaveBeenCalledTimes(1);

    // The mock's declared signature stops at the inputs array, so the options
    // argument is read past the tuple deliberately.
    const options = (positions.create.mock.calls[0] as unknown[])[2];

    expect(options).toEqual({ emitCreated: false });
  });

  /**
   * The whole chain a contact card takes — the real vCard parser, the real
   * writer and the real push into Postgres — because the handles this is about
   * exist only as parser ATTRIBUTES, and are gone from the staged row unless
   * staging records them.
   *
   * The card is keyed on its office FAX, exactly as a real one was: the
   * extension line truncates to 5550110229, the cell number sorts after the
   * fax, and digits sort before every email. Before, that fax was the one
   * identifier the card had: its own email and cell number never reached
   * `ci.entity_identifiers`, and the fax was indexed as its phone. Invented
   * throughout: 555-01XX numbers, `.example` mail.
   */
  it('indexes every email and phone a contact card states, and never its office fax', async () => {
    const card = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'N:Quill;Ada;;;',
      'FN:Ada Quill',
      'EMAIL;type=INTERNET;type=pref:ada@quill-legal.example',
      'EMAIL;type=INTERNET:info@quill-legal.example',
      'TEL;type=pref:(212) 555-0110\\;229',
      'TEL;type=OTHER;type=FAX:(212) 555-0118',
      'TEL;type=CELL:(646) 555-0142',
      'END:VCARD',
    ].join('\r\n');
    const lines = unfoldContentLines(card)
      .filter((line) => !/^(BEGIN|END):VCARD$/i.test(line.trim()))
      .map((line) => parseContentLine(line))
      .filter((line): line is ContentLine => line != null);
    const contact = buildContact(lines, 'contacts.vcf');

    const runId = await harness.startRun();
    const writer = new StagedWriter(harness.dataSource.manager, {
      userId: harness.userId,
      runId,
      dataSource: 'vcard',
    });
    writer.push({ item: contact!.item, edges: [{ relation: 'contact', to: { entity: contact!.entity } }] });
    await writer.settled();

    const { stage } = makeStage();
    await stage.run(contextFor(runId));

    const [person] = await harness.dataSource.query<
      Array<{ entity_id: string; linked_id: string; properties: Record<string, unknown> }>
    >(
      `SELECT entity_id, linked_id, properties FROM ci.entities
        WHERE owner_user_id = $1::uuid AND entity_type = 'Person' AND name = 'Ada Quill'`,
      [harness.userId],
    );

    expect(person.properties).toMatchObject({
      email: 'ada@quill-legal.example',
      emails: ['ada@quill-legal.example'],
      phone: '6465550142',
      phones: ['6465550142'],
      Faxes: ['(212) 555-0118'],
    });

    const indexed = await harness.dataSource.query<Array<{ kind: string; value_normalized: string }>>(
      `SELECT kind, value_normalized FROM ci.entity_identifiers
        WHERE owner_user_id = $1::uuid AND entity_id = $2::uuid
        ORDER BY kind, value_normalized`,
      [harness.userId, person.entity_id],
    );

    expect(indexed).toEqual([
      { kind: 'email', value_normalized: 'ada@quill-legal.example' },
      { kind: 'name', value_normalized: 'ada quill' },
      { kind: 'phone', value_normalized: '6465550142' },
    ]);

    // `buildContact` alone marks nothing shared — the importer's file-level
    // pass does (`markSharedContactHandles`) — so here the key is still the
    // smallest handle, the fax. What is indexed does not depend on the key.
    const [staged] = await harness.dataSource.query<Array<{ identity_key: string }>>(
      `SELECT identity_key FROM ci_import.staged_entities WHERE run_id = $1::uuid`,
      [runId],
    );
    expect(staged.identity_key).toBe('2125550118');
  });

  /**
   * A household on one home line, through the importer's own file-level pass:
   * "Ana Ruiz" and "Luis Ruiz" share a surname, which #2795 deliberately
   * cannot tell from a nickname, so the line is not marked shared, both cards
   * key on it, and staging collapses them onto ONE row that accumulates both
   * people's addresses. Indexed whole, Luis's mail would resolve to "Ana Ruiz",
   * and the email tier would fold Ana into any Luis it met. The row is
   * indexed on its handle alone. Invented throughout.
   */
  it("never indexes one household member's address as another's", async () => {
    const parse = (raw: string[]) => {
      const lines = unfoldContentLines(raw.join('\r\n'))
        .filter((line) => !/^(BEGIN|END):VCARD$/i.test(line.trim()))
        .map((line) => parseContentLine(line))
        .filter((line): line is ContentLine => line != null);

      return buildContact(lines, 'contacts.vcf')!;
    };

    const ana = parse([
      'BEGIN:VCARD',
      'FN:Ana Ruiz',
      'EMAIL;type=INTERNET:ana.ruiz@example.com',
      'TEL;type=HOME:(415) 555-0100',
      'TEL;type=CELL:(415) 555-0111',
      'END:VCARD',
    ]);
    const luis = parse([
      'BEGIN:VCARD',
      'FN:Luis Ruiz',
      'EMAIL;type=INTERNET:luis.ruiz@example.org',
      'TEL;type=HOME:(415) 555-0100',
      'TEL;type=CELL:(415) 555-0122',
      'END:VCARD',
    ]);
    const entities = markSharedContactHandles([ana.entity, luis.entity]);

    const runId = await harness.startRun();
    const writer = new StagedWriter(harness.dataSource.manager, {
      userId: harness.userId,
      runId,
      dataSource: 'vcard',
    });
    writer.push({ item: ana.item, edges: [{ relation: 'contact', to: { entity: entities[0] } }] });
    writer.push({ item: luis.item, edges: [{ relation: 'contact', to: { entity: entities[1] } }] });
    await writer.settled();

    const staged = await harness.dataSource.query<
      Array<{ identity_key: string; metadata: Record<string, unknown> }>
    >(`SELECT identity_key, metadata FROM ci_import.staged_entities WHERE run_id = $1::uuid`, [runId]);
    expect(staged).toHaveLength(1);
    expect(staged[0].metadata).toMatchObject({
      contactNames: ['Ana Ruiz', 'Luis Ruiz'],
      emails: ['ana.ruiz@example.com', 'luis.ruiz@example.org'],
    });

    const { stage } = makeStage();
    await stage.run(contextFor(runId));

    const [person] = await harness.dataSource.query<
      Array<{ entity_id: string; properties: Record<string, unknown> }>
    >(
      `SELECT entity_id, properties FROM ci.entities
        WHERE owner_user_id = $1::uuid AND entity_type = 'Person' AND name = 'Ana Ruiz'`,
      [harness.userId],
    );
    expect(person.properties).toMatchObject({ phones: ['4155550100'], phone: '4155550100' });
    expect(person.properties).not.toHaveProperty('emails');
    expect(person.properties).not.toHaveProperty('contactNames');

    const emailsIndexed = await harness.dataSource.query<Array<{ value_normalized: string }>>(
      `SELECT value_normalized FROM ci.entity_identifiers
        WHERE owner_user_id = $1::uuid AND kind = 'email'`,
      [harness.userId],
    );
    expect(emailsIndexed.map((row) => row.value_normalized)).not.toContain('luis.ruiz@example.org');
  });
});
