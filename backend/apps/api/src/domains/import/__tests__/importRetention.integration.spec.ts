import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ConflictException } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import config from '@ci/configuration';

import type { ImportStageKindName } from '../constants';
import { ImportRetentionService } from '../services/ImportRetentionService';
import { ImportScratchService } from '../services/ImportScratchService';
import { userInboxDir } from '../sources/importRoots';
import { UnpackStage } from '../stages/UnpackStage';
import { StagedWriter } from '../staging/StagedWriter';

import { createStagingHarness, importDatabase, type StagingHarness } from './support/stagingHarness';
import { acquireStoppedBeforeLastRename } from './support/stoppedAcquire';
import { itOnUnix } from './support/unixOnly';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * IMPORT RETENTION, AGAINST REAL POSTGRES.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Everything this sweep does is a `DELETE` and a foreign-key cascade, so a
 * mocked repository would agree with whatever the spec author believed about
 * both. `staged_relationships` cascades from `staged_items` AND
 * `staged_entities`, `entity_mappings` cascades from `staged_entities`, and
 * `import_stages` cascades from `import_runs` — four cascade edges whose whole
 * value is that the service does not have to name them. Asserting that against
 * a stub is asserting nothing.
 *
 * The two halves under test are the two windows:
 *
 *  - `stagingDays` — the scratchpad goes, the run row and its stages stay, so
 *    the import UI still renders the history.
 *  - `runHistoryDays` — the run row goes and takes everything with it.
 *
 * and, more important than either, the four things the sweep must never take:
 * a live run, a recent run, a run with resumable work (`pending`/`failed`
 * staged rows), and a run whose bytes still exist only on disk.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/importRetention.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(60_000);

type Retention = (typeof config.import)['retention'];

const DAY_MS = 24 * 60 * 60 * 1000;

describeWithDatabase(`import retention (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;
  let dataSource: DataSource;
  let userId: string;
  let retention: ImportRetentionService;
  let scratch: ImportScratchService;
  let scratchRoot: string;
  let originalRetention: Retention;
  let originalScratchDir: string;
  let inboxRoot: string;
  let originalInboxDir: string;
  /**
   * The sweep's own logger, kept rather than discarded: the skip REASONS are
   * reported per run only in these calls (the result carries bare counts), and
   * counts cannot be asserted on here — the sweep is global, and sibling suites
   * running against the same database contribute immortal runs of their own.
   */
  let sweepLog: { warn: jest.Mock };

  const stubLogger = () => ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  });

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());
    ({ dataSource, userId } = harness);

    scratchRoot = await mkdtemp(path.join(os.tmpdir(), 'ci-import-retention-'));

    originalRetention = config.import.retention;
    originalScratchDir = config.import.scratchDir;
    // A real directory this spec owns, so `ImportScratchService.exists` answers
    // about bytes the spec created rather than about the appliance's own tree.
    (config.import as { scratchDir: string }).scratchDir = scratchRoot;

    // The same for the inbox, which a discard now writes into: a failed inbox
    // import's file goes back there rather than with the scratch tree.
    inboxRoot = await mkdtemp(path.join(os.tmpdir(), 'ci-import-retention-inbox-'));
    originalInboxDir = config.import.inboxDir;
    (config.import as { inboxDir: string }).inboxDir = inboxRoot;
    await mkdir(userInboxDir(userId), { recursive: true });

    scratch = new ImportScratchService(stubLogger() as never);
    sweepLog = stubLogger();
    retention = new ImportRetentionService(dataSource, scratch, sweepLog as never);
  });

  afterAll(async () => {
    (config.import as { retention: Retention }).retention = originalRetention;
    (config.import as { scratchDir: string }).scratchDir = originalScratchDir;
    (config.import as { inboxDir: string }).inboxDir = originalInboxDir;

    await rm(scratchRoot, { recursive: true, force: true });
    await rm(inboxRoot, { recursive: true, force: true });

    // This spec seeds source rows the harness does not track (an inbox unit,
    // an upload it re-points at a run) and its sweeps deliberately leave some
    // of them behind, so it clears its own user's registry before teardown.
    await dataSource.query(`DELETE FROM ci_import.staged_sources WHERE user_id = $1::uuid`, [userId]);

    await teardown();
  });

  beforeEach(() => {
    setRetention({});
  });

  function setRetention(overrides: Partial<Retention>): void {
    (config.import as { retention: Retention }).retention = {
      enabled: true,
      stagingDays: 7,
      runHistoryDays: 90,
      maxRunsPerSweep: 200,
      deleteBatchSize: 5000,
      ...overrides,
    };
  }

  // ── seeding ───────────────────────────────────────────────────────────────

  /**
   * A run with a full staging payload: two items, an entity, an item→entity
   * edge, an item→item edge, and an entity mapping. Every cascade edge in the
   * schema is represented, so a sweep that deletes only what it names leaves
   * something behind and the counts say so.
   */
  async function seedRun(
    options: { classification?: string; stages?: readonly ImportStageKindName[] } = {},
  ): Promise<string> {
    // Explicit stages so the stage count is a constant this spec can assert on
    // rather than whatever the default list happens to be.
    const { run } = await harness.startRunForDrop(
      await harness.stageDrop('export.zip'),
      options.stages ?? ['unpack', 'parse', 'push'],
    );
    const runId = run.id;
    const writer = new StagedWriter(dataSource.manager, { userId, runId, dataSource: 'google_photos' });

    for (const name of ['one', 'two']) {
      writer.push({
        item: {
          // NOT a file classification by default: `photo`/`media`/`file` and
          // friends make `hasUnstoredMedia` true for any row with a location,
          // which is a guard this spec exercises deliberately and must not
          // trip over by accident.
          classification: options.classification ?? 'generic',
          timestamp: new Date('2012-07-04T10:00:00Z'),
          content: { filename: `${name}-${runId.slice(0, 8)}.jpg` },
          intermediateLocation: 'Photos from 2012/',
        },
      });
    }

    await writer.settled();

    const items = await dataSource.query<Array<{ id: string }>>(
      `SELECT id FROM ci_import.staged_items WHERE run_id = $1::uuid ORDER BY id`,
      [runId],
    );

    expect(items).toHaveLength(2);

    const [entity] = await dataSource.query<Array<{ id: string }>>(
      `INSERT INTO ci_import.staged_entities (run_id, user_id, type, name, identity_key, push_status)
       VALUES ($1::uuid, $2::uuid, 'Person', 'Ada', $3, 'pushed')
       RETURNING id`,
      [runId, userId, `ada-${runId}`],
    );

    await dataSource.query(
      `INSERT INTO ci_import.staged_relationships (run_id, item_id, entity_id, relation)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'depicts')`,
      [runId, items[0].id, entity.id],
    );
    await dataSource.query(
      `INSERT INTO ci_import.staged_relationships (run_id, item_id, related_item_id, relation)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'album')`,
      [runId, items[0].id, items[1].id],
    );
    await dataSource.query(
      `INSERT INTO ci_import.entity_mappings (staged_entity_id, user_id, server_entity_id)
       VALUES ($1::uuid, $2::uuid, gen_random_uuid())`,
      [entity.id, userId],
    );

    return runId;
  }

  /** Put every staged row of a run into a terminal push state. */
  async function drain(runId: string, status: 'pushed' | 'skipped' | 'failed' = 'pushed'): Promise<void> {
    for (const table of ['staged_items', 'staged_entities']) {
      await dataSource.query(
        `UPDATE ci_import.${table} SET push_status = $2, pushed_at = now() WHERE run_id = $1::uuid`,
        [runId, status],
      );
    }
  }

  /**
   * Close the run the way the stage runners do — every stage terminal, the run
   * row terminal — and then age it.
   */
  async function finish(runId: string, daysAgo: number, status = 'completed'): Promise<void> {
    const at = new Date(Date.now() - daysAgo * DAY_MS);

    await dataSource.query(
      `UPDATE ci_import.import_stages
          SET status = 'completed', finished_at = $2, updated_at = $2
        WHERE run_id = $1::uuid`,
      [runId, at],
    );
    await dataSource.query(
      `UPDATE ci_import.import_runs
          SET status = $3, percent = 100, finished_at = $2, updated_at = $2
        WHERE id = $1::uuid`,
      [runId, at, status],
    );
  }

  /**
   * A run whose unpack failed, closed by `failStage` itself: the run `failed`
   * and finished, the stages after the unpack left `queued` for a retry.
   * Nothing is staged, because nothing was extracted. Then aged.
   */
  async function failedUnpackRun(daysAgo: number): Promise<string> {
    const { run, stages } = await harness.startRunForDrop(await harness.stageDrop('truncated.zip'), [
      'unpack',
      'parse',
      'push',
    ]);
    const unpack = stages.find((stage) => stage.kind === 'unpack');
    const at = new Date(Date.now() - daysAgo * DAY_MS);

    await harness.service.failStage(unpack!.id, 'cannot unpack truncated.zip: the file is truncated');
    await dataSource.query(
      `UPDATE ci_import.import_runs SET finished_at = $2, updated_at = $2 WHERE id = $1::uuid`,
      [run.id, at],
    );

    return run.id;
  }

  /**
   * A run whose unpack failed AFTER `UnpackStage` moved the upload into the
   * scratch tree — the row is `moved`, which `release` leaves alone, so the
   * archive waits in the tree for a retry. {@link failedUnpackRun} fails before
   * the move, so its upload is handed back instead.
   */
  async function failedAfterMoveRun(daysAgo: number): Promise<{ runId: string; dropId: string }> {
    const dropId = await harness.stageDrop('truncated.zip');
    const { run, stages } = await harness.startRunForDrop(dropId, ['unpack', 'parse', 'push']);
    const unpack = stages.find((stage) => stage.kind === 'unpack');
    const at = new Date(Date.now() - daysAgo * DAY_MS);

    await dataSource.query(
      `UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid AND origin = 'upload'`,
      [run.id],
    );
    await harness.service.failStage(unpack!.id, 'cannot unpack truncated.zip: the file is truncated');
    await dataSource.query(
      `UPDATE ci_import.import_runs SET finished_at = $2, updated_at = $2 WHERE id = $1::uuid`,
      [run.id, at],
    );

    return { runId: run.id, dropId };
  }

  /**
   * {@link failedAfterMoveRun} fed by an inbox unit instead of an upload: the
   * run's one source row names `<inbox>/<name>` with `status`. Its scratch
   * tree exists, empty, for the test to fill with whatever the failure left.
   */
  async function failedInboxRun(
    name: string,
    status: 'moved' | 'claimed' | 'released' = 'moved',
    kind: 'file' | 'directory' = 'file',
  ): Promise<{ runId: string; sourcePath: string; dir: string }> {
    const { runId, dropId } = await failedAfterMoveRun(200);
    const sourcePath = path.join(userInboxDir(userId), name);

    await dataSource.query(
      `UPDATE ci_import.staged_sources
          SET origin = 'inbox', drop_id = NULL, expires_at = NULL, source_path = $2, status = $3, kind = $4
        WHERE drop_id = $1`,
      [dropId, sourcePath, status, kind],
    );

    const dir = scratch.dirFor(userId, runId);

    await mkdir(dir, { recursive: true });

    return { runId, sourcePath, dir };
  }

  /**
   * Runs `run` with `import.previousWorkDir` set to a fresh folder, as the
   * Windows desktop sets it to where uploads/ and scratch/ were before they
   * moved onto a Docker volume.
   */
  async function withPreviousWorkDir(run: (previous: string) => Promise<void>): Promise<void> {
    const previous = await mkdtemp(path.join(os.tmpdir(), 'ci-import-retention-previous-'));
    const saved = config.import.previousWorkDir;

    (config.import as { previousWorkDir: string }).previousWorkDir = previous;

    try {
      await run(previous);
    } finally {
      (config.import as { previousWorkDir: string }).previousWorkDir = saved;
      await rm(previous, { recursive: true, force: true });
    }
  }

  /** The run's stage statuses, in pipeline order. */
  async function stageStatuses(runId: string): Promise<string[]> {
    const rows = await dataSource.query<Array<{ status: string }>>(
      `SELECT status FROM ci_import.import_stages WHERE run_id = $1::uuid ORDER BY seq`,
      [runId],
    );

    return rows.map((row) => row.status);
  }

  /** A drained, closed, aged run — the ordinary retention candidate. */
  async function retiredRun(daysAgo: number, status = 'completed'): Promise<string> {
    const runId = await seedRun();

    await drain(runId);
    await finish(runId, daysAgo, status);

    return runId;
  }

  // ── counting ──────────────────────────────────────────────────────────────

  async function counts(runId: string): Promise<Record<string, number>> {
    const [row] = await dataSource.query<Array<Record<string, number>>>(
      `SELECT (SELECT count(*)::int FROM ci_import.import_runs WHERE id = $1::uuid) AS runs,
              (SELECT count(*)::int FROM ci_import.import_stages WHERE run_id = $1::uuid) AS stages,
              (SELECT count(*)::int FROM ci_import.staged_items WHERE run_id = $1::uuid) AS items,
              (SELECT count(*)::int FROM ci_import.staged_entities WHERE run_id = $1::uuid) AS entities,
              (SELECT count(*)::int FROM ci_import.staged_relationships WHERE run_id = $1::uuid) AS relationships,
              (SELECT count(*)::int FROM ci_import.entity_mappings m
                 JOIN ci_import.staged_entities e ON e.id = m.staged_entity_id
                WHERE e.run_id = $1::uuid) AS mappings`,
      [runId],
    );

    return row;
  }

  /**
   * One `staged_sources` row by whatever still identifies it once its run is
   * gone — an upload's handle, an inbox unit's path. Deliberately not keyed on
   * `run_id`: the column is `ON DELETE SET NULL`, so a row that survives its
   * run is exactly the row this cannot find that way.
   */
  async function sourceRow(key: string): Promise<{ status: string; runId: string | null } | null> {
    const [row] = await dataSource.query<Array<{ status: string; runId: string | null }>>(
      `SELECT status, run_id AS "runId"
         FROM ci_import.staged_sources
        WHERE drop_id = $1 OR source_path = $1`,
      [key],
    );

    return row ?? null;
  }

  /** The same row with the fields a re-stage rewrites, for the tests that read them. */
  async function sourceDetail(
    key: string,
  ): Promise<{ status: string; runId: string | null; claimedAt: Date | null; expiresAt: Date | null }> {
    const [row] = await dataSource.query<
      Array<{ status: string; runId: string | null; claimedAt: Date | null; expiresAt: Date | null }>
    >(
      `SELECT status, run_id AS "runId", claimed_at AS "claimedAt", expires_at AS "expiresAt"
         FROM ci_import.staged_sources
        WHERE drop_id = $1 OR source_path = $1`,
      [key],
    );

    return row;
  }

  /** The run's own status column, for the tests that care what a refusal left behind. */
  async function runStatus(runId: string): Promise<string | null> {
    const [row] = await dataSource.query<Array<{ status: string }>>(
      `SELECT status FROM ci_import.import_runs WHERE id = $1::uuid`,
      [runId],
    );

    return row?.status ?? null;
  }

  /** The run's `updated_at`, for the tests that assert a write did not touch it. */
  async function runUpdatedAt(runId: string): Promise<Date | null> {
    const [row] = await dataSource.query<Array<{ updatedAt: Date }>>(
      `SELECT updated_at AS "updatedAt" FROM ci_import.import_runs WHERE id = $1::uuid`,
      [runId],
    );

    return row?.updatedAt ?? null;
  }

  /** A run's staged item ids, in the order {@link seedRun} created them. */
  async function stagedItemIds(runId: string): Promise<string[]> {
    const rows = await dataSource.query<Array<{ id: string }>>(
      `SELECT id FROM ci_import.staged_items WHERE run_id = $1::uuid ORDER BY id`,
      [runId],
    );

    return rows.map((row) => row.id);
  }

  /**
   * Stamp one staged row's metadata the way `MediaStage` does — merged, not
   * replaced, because the keys it writes sit alongside whatever the parser left.
   */
  async function stampMetadata(itemId: string, patch: Record<string, unknown>): Promise<void> {
    await dataSource.query(
      `UPDATE ci_import.staged_items
          SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb
        WHERE id = $1::uuid`,
      [itemId, JSON.stringify(patch)],
    );
  }

  /** The handle of the upload a harness run claimed. */
  async function uploadDropFor(runId: string): Promise<string> {
    const [row] = await dataSource.query<Array<{ dropId: string }>>(
      `SELECT drop_id AS "dropId" FROM ci_import.staged_sources
        WHERE run_id = $1::uuid AND origin = 'upload'`,
      [runId],
    );

    return row.dropId;
  }

  const FULL = { runs: 1, stages: 3, items: 2, entities: 1, relationships: 2, mappings: 1 };
  const HISTORY_ONLY = { runs: 1, stages: 3, items: 0, entities: 0, relationships: 0, mappings: 0 };
  const GONE = { runs: 0, stages: 0, items: 0, entities: 0, relationships: 0, mappings: 0 };

  // ── what goes ─────────────────────────────────────────────────────────────

  describe('the staging window', () => {
    it('reclaims the payload of a drained run and keeps its history', async () => {
      const runId = await retiredRun(30);

      expect(await counts(runId)).toEqual(FULL);

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(HISTORY_ONLY);
      expect(result.payloadPurgedRuns).toBeGreaterThanOrEqual(1);
      expect(result.runsDeleted).toBe(0);
    });

    it('leaves history queryable — the run list reads stages, never staged rows', async () => {
      const runId = await retiredRun(30);

      await retention.sweep();

      const [row] = await dataSource.query<Array<{ status: string; percent: number }>>(
        `SELECT status, percent FROM ci_import.import_runs WHERE id = $1::uuid`,
        [runId],
      );

      expect(row).toEqual({ status: 'completed', percent: 100 });
      expect((await harness.service.stagesFor(runId)).length).toBe(3);
    });

    it('takes a partial run too — a partly-parsed export is terminal, not broken', async () => {
      const runId = await retiredRun(30, 'partial');

      await retention.sweep();

      expect(await counts(runId)).toEqual(HISTORY_ONLY);
    });

    it('does not re-select a run whose payload is already gone', async () => {
      await retiredRun(30);

      expect((await retention.sweep()).payloadPurgedRuns).toBeGreaterThanOrEqual(1);
      expect((await retention.sweep()).payloadPurgedRuns).toBe(0);
    });
  });

  describe('the history window', () => {
    it('deletes the run and cascades everything still hanging off it', async () => {
      const runId = await retiredRun(200);

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(GONE);
      expect(result.runsDeleted).toBeGreaterThanOrEqual(1);
    });

    it('is the backstop for a run the staging sweep declined — failed rows and all', async () => {
      const runId = await seedRun();

      await drain(runId, 'failed');
      await finish(runId, 200);

      // Inside the staging window's rules this run is untouchable: `failed`
      // rows are what retryFailedPush exists for.
      setRetention({ runHistoryDays: 365 });
      await retention.sweep();
      expect(await counts(runId)).toEqual(FULL);

      // Past the history window it goes anyway, so a retry nobody ran cannot
      // pin a payload open forever.
      setRetention({});
      await retention.sweep();
      expect(await counts(runId)).toEqual(GONE);
    });

    it('collects a run whose unpack failed — the stages queued after it are leftovers', async () => {
      const runId = await failedUnpackRun(200);

      // The premise: `failStage` closes the run and leaves the later stages
      // `queued`, where a retry can pick them up. No worker will reach them.
      expect(await runStatus(runId)).toBe('failed');
      expect(await stageStatuses(runId)).toEqual(['failed', 'queued', 'queued']);

      await retention.sweep();

      expect(await counts(runId)).toEqual(GONE);
    });

    it('keeps that run once its unpack is retried, because the retry reopens it', async () => {
      const runId = await failedUnpackRun(200);
      const [unpack] = await dataSource.query<Array<{ id: string }>>(
        `SELECT id FROM ci_import.import_stages WHERE run_id = $1::uuid AND kind = 'unpack'`,
        [runId],
      );

      expect(await harness.service.retryStage({ userId }, runId, unpack.id)).toBe(true);
      // The requeue and the reopen land together. The run is open again, so the
      // sweep counts its queued stages as live.
      expect(await runStatus(runId)).toBe('queued');
      expect(await stageStatuses(runId)).toEqual(['queued', 'queued', 'queued']);

      await retention.sweep();

      expect(await counts(runId)).toEqual({ ...GONE, runs: 1, stages: 3 });
    });

    it('takes the retired run’s spent source rows with it', async () => {
      const runId = await retiredRun(200);
      const dropId = await uploadDropFor(runId);

      // What `finishRun` stamps on a run that pulled records: the archive went
      // into the run's scratch tree and was reclaimed with it.
      await harness.stagedSources.markConsumed(runId);

      // A second unit the same run unpacked. Inbox, so it has no handle at all
      // — the run id was the only thing identifying it, and `ON DELETE SET
      // NULL` used to take even that.
      const inboxPath = `/nonexistent/inbox/${runId}/unit`;

      await dataSource.query(
        `INSERT INTO ci_import.staged_sources (user_id, origin, source_path, kind, status, run_id)
         VALUES ($1::uuid, 'inbox', $2, 'directory', 'moved', $3::uuid)`,
        [userId, inboxPath, runId],
      );

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(GONE);
      expect(await sourceRow(dropId)).toBeNull();
      expect(await sourceRow(inboxPath)).toBeNull();
      expect(result.sourceRowsDeleted).toBeGreaterThanOrEqual(2);
    });

    it('hands a claimed upload back to its owner rather than orphaning it', async () => {
      // The crash window nothing else covers: a run reached a terminal state
      // without `finishRun` ever stamping its source, so the claim outlived the
      // work. Retiring the run used to leave that row behind with a null run id
      // — an archive its owner could not see in the uploads list, could not
      // delete, and could not import (`startRun` answers "already claimed by
      // another import run" about a run that no longer exists), and whose bytes
      // no sweep would ever take.
      const runId = await retiredRun(200);
      const dropId = await uploadDropFor(runId);

      expect(await sourceRow(dropId)).toEqual({ status: 'claimed', runId });

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(GONE);

      // Back on every surface the claim took it off.
      const restaged = await sourceDetail(dropId);

      expect(restaged).toMatchObject({ status: 'staged', runId: null, claimedAt: null });
      expect(restaged.expiresAt!.getTime()).toBeGreaterThan(Date.now());
      expect(result.uploadsRestaged).toBeGreaterThanOrEqual(1);
      expect(await harness.stagedSources.listStagedUploads({ userId })).toContainEqual(
        expect.objectContaining({ dropId }),
      );
    });

    it('takes a claimed inbox row with the run — that unit is claimable again', async () => {
      const runId = await retiredRun(200);
      const inboxPath = `/nonexistent/inbox/${runId}/still-claimed`;

      await dataSource.query(
        `INSERT INTO ci_import.staged_sources
           (user_id, origin, source_path, kind, status, run_id, claimed_at)
         VALUES ($1::uuid, 'inbox', $2, 'directory', 'claimed', $3::uuid, now())`,
        [userId, inboxPath, runId],
      );

      await retention.sweep();

      // An inbox row is only a claim on a file that never left the user's own
      // folder, so there is nothing here to hand back — and keeping it would
      // hold `staged_sources_active_path_uq` against that path forever.
      expect(await sourceRow(inboxPath)).toBeNull();

      // Which the index is the proof of: the same path claims cleanly again.
      const nextRunId = await seedRun();

      await expect(
        dataSource.query(
          `INSERT INTO ci_import.staged_sources
             (user_id, origin, source_path, kind, status, run_id, claimed_at)
           VALUES ($1::uuid, 'inbox', $2, 'directory', 'claimed', $3::uuid, now())`,
          [userId, inboxPath, nextRunId],
        ),
      ).resolves.not.toThrow();
    });

    it('leaves an upload the user still holds — even one naming the retired run', async () => {
      const runId = await retiredRun(200);

      await harness.stagedSources.markConsumed(runId);

      // Still `staged`: its archive is sitting in the uploads directory this
      // second. Pointed at the retired run so nothing but the STATUS can save
      // it — which is what `run_id ON DELETE SET NULL` is there to protect.
      const heldDropId = await harness.stageDrop('still-held.zip');

      await dataSource.query(`UPDATE ci_import.staged_sources SET run_id = $1::uuid WHERE drop_id = $2`, [
        runId,
        heldDropId,
      ]);

      const before = await sourceDetail(heldDropId);

      await retention.sweep();

      expect(await counts(runId)).toEqual(GONE);
      expect(await sourceRow(heldDropId)).toEqual({ status: 'staged', runId: null });
      // Untouched, not merely still staged: a re-stage rewrites the TTL, and
      // this row's window is the user's own upload window.
      expect((await sourceDetail(heldDropId)).expiresAt).toEqual(before.expiresAt);
    });
  });

  // ── what stays ────────────────────────────────────────────────────────────

  describe('an import that a connection had started', () => {
    /** A run cancelled while it pushed, with its unpacked files, of `connectionId`. */
    async function cancelledRunOf(connectionId: string): Promise<string> {
      const runId = await seedRun({ classification: 'photo' });
      const dir = await scratch.ensureDir(userId, runId);

      await writeFile(path.join(dir, 'one.jpg'), 'not stored yet');
      await dataSource.query(
        `UPDATE ci_import.import_runs SET origin_connection_id = $2::uuid WHERE id = $1::uuid`,
        [runId, connectionId],
      );
      await dataSource.query(
        `UPDATE ci_import.import_stages SET started_at = now() WHERE run_id = $1::uuid`,
        [runId],
      );
      expect(await harness.service.cancel({ userId }, runId)).toBe(true);

      return runId;
    }

    const inAMoment = () => new Date(Date.now() + 1000);

    it('goes with its files and its rows once that connection has been deleted', async () => {
      const runId = await cancelledRunOf(randomUUID());

      await retention.sweep(inAMoment());

      expect(await counts(runId)).toEqual(GONE);
      expect(await scratch.exists(userId, runId)).toBe(false);
    });

    it('stays while its files cannot be deleted, because only the run says where they are', async () => {
      // The Windows desktop: the move at start had no room for this run's folder.
      const runId = await cancelledRunOf(randomUUID());

      await withPreviousWorkDir(async (previous) => {
        await scratch.reclaim(userId, runId);
        await mkdir(path.join(previous, 'scratch', userId, runId), { recursive: true });

        await retention.sweep(inAMoment());

        expect(await counts(runId)).toEqual(FULL);
      });

      await retention.sweep(inAMoment());

      expect(await counts(runId)).toEqual(GONE);
    });

    it('stays while the connection exists, like any cancelled run', async () => {
      const provider = randomUUID();
      const connectionId = randomUUID();
      await dataSource.query(`INSERT INTO ci.providers (id, name) VALUES ($1, $2)`, [
        provider,
        `retention-${provider}`,
      ]);
      await dataSource.query(
        `INSERT INTO ci.connections (id, user_id, provider_id, name, active, external_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'Retention', true, 'retention')`,
        [connectionId, userId, provider],
      );

      try {
        const runId = await cancelledRunOf(connectionId);

        await retention.sweep(inAMoment());

        expect(await counts(runId)).toEqual(FULL);
        expect(await scratch.exists(userId, runId)).toBe(true);
      } finally {
        await dataSource.query(`DELETE FROM ci.connections WHERE id = $1::uuid`, [connectionId]);
        await dataSource.query(`DELETE FROM ci.providers WHERE id = $1::uuid`, [provider]);
      }
    });
  });

  describe('what the sweep must never take', () => {
    it('leaves a run with work still in flight', async () => {
      const runId = await seedRun();

      await drain(runId);
      // Aged well past both windows, but never closed: `finished_at` is NULL
      // and a stage is still queued.
      await dataSource.query(
        `UPDATE ci_import.import_runs
            SET status = 'running', created_at = now() - interval '400 days',
                updated_at = now() - interval '400 days'
          WHERE id = $1::uuid`,
        [runId],
      );

      await retention.sweep();

      // Asserted about THIS run rather than about the sweep's totals: the
      // sweep is global, and a sibling test's run is not this test's subject.
      expect(await counts(runId)).toEqual(FULL);
    });

    it('leaves the claimed upload of a run still in flight', async () => {
      const runId = await seedRun();
      const dropId = await uploadDropFor(runId);

      await drain(runId);
      // Aged past both windows and never closed, exactly as above — but read
      // here for the SOURCE row, because re-staging an upload whose unpack is
      // about to move it would hand the same bytes to a second run.
      await dataSource.query(
        `UPDATE ci_import.import_runs
            SET status = 'running', created_at = now() - interval '400 days',
                updated_at = now() - interval '400 days'
          WHERE id = $1::uuid`,
        [runId],
      );

      await retention.sweep();

      expect(await counts(runId)).toEqual(FULL);
      expect(await sourceRow(dropId)).toEqual({ status: 'claimed', runId });
    });

    it('leaves a run whose status is terminal but whose stages are not', async () => {
      const runId = await retiredRun(200);

      // The status column is a derived cache. A stage still `running` means
      // work is in flight whatever the cache says.
      await dataSource.query(
        `UPDATE ci_import.import_stages SET status = 'running'
          WHERE id = (SELECT id FROM ci_import.import_stages WHERE run_id = $1::uuid ORDER BY seq DESC LIMIT 1)`,
        [runId],
      );

      await retention.sweep();

      expect(await counts(runId)).toEqual(FULL);
    });

    it('leaves a recently finished run alone', async () => {
      const runId = await retiredRun(1);

      await retention.sweep();

      expect(await counts(runId)).toEqual(FULL);
    });

    it('leaves a run whose rows are still pending — that is the Sync card’s backlog', async () => {
      const runId = await seedRun();

      await drain(runId);
      await dataSource.query(
        `UPDATE ci_import.staged_items SET push_status = 'pending', pushed_at = NULL
          WHERE run_id = $1::uuid`,
        [runId],
      );
      await finish(runId, 30);

      await retention.sweep();

      expect(await counts(runId)).toEqual(FULL);
    });

    it('leaves a run whose rows failed — that is what retryFailedPush reads', async () => {
      const runId = await seedRun();

      await drain(runId, 'failed');
      await finish(runId, 30);

      await retention.sweep();

      expect(await counts(runId)).toEqual(FULL);
    });

    it('leaves a run still holding media whose bytes were never stored', async () => {
      // A staged photo with an intermediate location and no FileId: its bytes
      // exist only in the scratch tree, and this row is the record of that.
      const runId = await seedRun({ classification: 'photo' });

      await drain(runId);
      await finish(runId, 200);

      expect(await harness.service.hasUnstoredMedia(runId)).toBe(true);

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(FULL);
      expect(result.skipped.unstored_media).toBeGreaterThanOrEqual(1);
    });

    it('leaves a run that still owns a scratch tree — its row is the only index into those bytes', async () => {
      const runId = await retiredRun(200);

      await mkdir(scratch.dirFor(userId, runId), { recursive: true });

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(FULL);
      expect(result.skipped.scratch_tree_present).toBeGreaterThanOrEqual(1);

      // And once the tree is reclaimed, the same run retires normally.
      await rm(scratch.dirFor(userId, runId), { recursive: true, force: true });
      await retention.sweep();
      expect(await counts(runId)).toEqual(GONE);
    });

    it('leaves a run whose folder is still where an earlier version kept scratch', async () => {
      // The Windows desktop: the move at start had no room for this run's folder.
      const runId = await retiredRun(200);

      await withPreviousWorkDir(async (previous) => {
        const leftBehind = path.join(previous, 'scratch', userId, runId);

        await mkdir(leftBehind, { recursive: true });
        await writeFile(path.join(leftBehind, 'all.mbox'), 'the only copy');

        const result = await retention.sweep();

        expect(await counts(runId)).toEqual(FULL);
        expect(result.skipped.scratch_tree_present).toBeGreaterThanOrEqual(1);

        // Once a later start has moved it, the run's own folder decides.
        await rm(leftBehind, { recursive: true, force: true });
        await retention.sweep();
        expect(await counts(runId)).toEqual(GONE);
      });
    });
  });

  /**
   * The wizard's shape: `[unpack, parse]` only, its rows still `pending`, and
   * no push stage — so `PUSH_ELIGIBLE_WHERE` offers it on the Sync card. That
   * offer carries no age bound, which is why the sweep's must not either.
   */
  const PARSED_STAGES = ['unpack', 'parse'] as const;
  const PARSED_FULL = { ...FULL, stages: 2 };

  async function parsedNeverPushedRun(daysAgo: number): Promise<string> {
    const runId = await seedRun({ stages: PARSED_STAGES });

    await finish(runId, daysAgo);

    return runId;
  }

  describe('a parse that was never pushed', () => {
    it('survives the history window — deleting it would destroy the only copy', async () => {
      const runId = await parsedNeverPushedRun(200);

      // The premise, asserted rather than assumed: Sync is offering this run.
      expect(await harness.service.listUnpushed({ userId })).toContainEqual(
        expect.objectContaining({ run: expect.objectContaining({ id: runId }) }),
      );

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(PARSED_FULL);
      // And the offer is still honest afterwards.
      expect(await harness.service.listUnpushed({ userId })).toContainEqual(
        expect.objectContaining({ run: expect.objectContaining({ id: runId }) }),
      );
      expect(result.skipped.push_pending).toBeGreaterThanOrEqual(1);
    });

    it('survives at any TTL — the exception is the payload, not the dial', async () => {
      const runId = await parsedNeverPushedRun(200);

      setRetention({ stagingDays: 0, runHistoryDays: 0 });
      await retention.sweep();

      expect(await counts(runId)).toEqual(PARSED_FULL);
    });

    it('but the same run goes once its rows are pushed — nothing is left to offer', async () => {
      const runId = await parsedNeverPushedRun(200);

      // The ONLY difference from the run above. If the guard were "any parsed
      // run is immortal" rather than "a pushable payload is", this would stay.
      await drain(runId);

      await retention.sweep();

      // Run-scoped, not a sweep total: the two runs above are immortal by
      // design and are still in this database, being skipped every sweep.
      expect(await counts(runId)).toEqual(GONE);
    });
  });

  /**
   * The other half of the exception above: the run age never takes, its owner
   * can. Everything here is asserted per RUN rather than off a sweep total,
   * for the reason `sweepLog` documents.
   */
  describe('discarding an abandoned parse', () => {
    /** Runs the sweep named under `push_pending` on its most recent pass. */
    function pushPendingRunIds(): string[] {
      return sweepLog.warn.mock.calls
        .map(([, detail]) => detail as { reason?: string; runId?: string })
        .filter((detail) => detail?.reason === 'push_pending')
        .map((detail) => detail.runId as string);
    }

    it('takes the whole parse, and the sweep stops reporting it', async () => {
      const runId = await parsedNeverPushedRun(200);
      const dropId = await uploadDropFor(runId);

      await harness.stagedSources.markConsumed(runId);

      // The premise: this run is exactly the one the sweep can never collect.
      sweepLog.warn.mockClear();
      await retention.sweep();
      expect(pushPendingRunIds()).toContain(runId);

      const discarded = await retention.discardRun({ userId }, runId);

      expect(discarded).toEqual({
        runId,
        label: expect.any(String),
        // Two staged items and one staged entity; the relationships and the
        // entity mapping ride the cascade rather than being counted.
        stagedRowsDeleted: 3,
        sourceRowsDeleted: 1,
        uploadsRestaged: 0,
        // This run's media stage stored nothing, and the reply says so rather
        // than omitting the question — see the media test below.
        mediaFilesKept: 0,
        attachmentContentsKept: 0,
        scratchTreeReclaimed: false,
        returnedToInbox: null,
      });
      expect(await counts(runId)).toEqual(GONE);
      // Its consumed upload registry row went with it — the same retirement the
      // history sweep performs, not a second delete path that forgot it.
      expect(await sourceRow(dropId)).toBeNull();
      // And the Sync card no longer offers a push over rows that are gone.
      expect(await harness.service.listUnpushed({ userId })).not.toContainEqual(
        expect.objectContaining({ run: expect.objectContaining({ id: runId }) }),
      );

      sweepLog.warn.mockClear();
      await retention.sweep();
      expect(pushPendingRunIds()).not.toContain(runId);
    });

    it('gives the archive back — discarding a parse is not discarding the export', async () => {
      const runId = await parsedNeverPushedRun(200);
      // Still `claimed`: the run never consumed it, so those bytes are sitting
      // in the uploads directory and are not this discard's to destroy.
      const dropId = await uploadDropFor(runId);

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        sourceRowsDeleted: 0,
        uploadsRestaged: 1,
      });
      expect(await counts(runId)).toEqual(GONE);
      expect(await sourceRow(dropId)).toEqual({ status: 'staged', runId: null });
    });

    it('does not wait for a window — age is not what makes a parse unwanted', async () => {
      const runId = await parsedNeverPushedRun(0);

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({ runId });
      expect(await counts(runId)).toEqual(GONE);
    });

    it('will not take another user’s run — that is a 404, not a refusal', async () => {
      const runId = await parsedNeverPushedRun(200);

      expect(await retention.discardRun({ userId: randomUUID() }, runId)).toBeNull();
      expect(await counts(runId)).toEqual(PARSED_FULL);
    });

    it('refuses a run with nothing on offer — retention already collects that one', async () => {
      const runId = await retiredRun(200);

      await expect(retention.discardRun({ userId }, runId)).rejects.toBeInstanceOf(ConflictException);
      expect(await counts(runId)).toEqual(FULL);
    });

    it('does not call a run whose unpack failed "still working" — it says there is nothing to discard', async () => {
      const runId = await failedUnpackRun(0);
      const refusal = retention.discardRun({ userId }, runId);

      // The later stages are still `queued`, but the run is over: the refusal
      // is the honest one (no parse to release), not "cancel it first" for a
      // run that cancel answers 404 about.
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toThrow(/has no parse waiting to be pushed/);
      expect(await runStatus(runId)).toBe('failed');
    });

    it('takes a cancelled run with nothing else to release and counts the media it had stored', async () => {
      // What a cancel during Store files left behind before a cancel stopped
      // the stage: its photos went into the store, its tree was reclaimed and
      // there is nothing to push. Retention would take it only after the window.
      const runId = await seedRun({ stages: ['unpack', 'parse', 'media'], classification: 'photo' });

      for (const id of await stagedItemIds(runId)) {
        await stampMetadata(id, { FileId: randomUUID() });
      }

      await finish(runId, 0, 'cancelled');
      expect(await scratch.exists(userId, runId)).toBe(false);

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        runId,
        mediaFilesKept: 2,
        scratchTreeReclaimed: false,
      });
      expect(await counts(runId)).toEqual(GONE);
    });

    it('asks for a moment while a cancelled run’s last stage is still stopping', async () => {
      const runId = await seedRun({ stages: ['unpack', 'parse', 'media'] });

      await finish(runId, 0, 'cancelled');
      // The claim a cancel takes from a running stage: the row says running
      // until its worker stops and closes it.
      await dataSource.query(
        `UPDATE ci_import.import_stages SET status = 'running', claim_token = NULL
          WHERE run_id = $1::uuid AND kind = 'media'`,
        [runId],
      );

      const refusal = retention.discardRun({ userId }, runId);

      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toThrow(/was cancelled and its last stage is still stopping/);
      expect(await runStatus(runId)).toBe('cancelled');
    });

    it('keeps a cancelled run whose push had started, like any run that pushed', async () => {
      // Cancelled during the push: some of its rows may already be in memory,
      // so its history stays until retention takes it.
      const runId = await seedRun({ stages: ['unpack', 'parse', 'push'] });

      await finish(runId, 0, 'cancelled');
      await dataSource.query(
        `UPDATE ci_import.import_stages SET status = 'cancelled', started_at = now() - interval '1 minute'
          WHERE run_id = $1::uuid AND kind = 'push'`,
        [runId],
      );

      const refusal = retention.discardRun({ userId }, runId);

      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toThrow(/has no parse waiting to be pushed/);
      expect(await counts(runId)).toEqual(FULL);
      expect(await runStatus(runId)).toBe('cancelled');
    });

    it('keeps the working files of a cancelled upload run whose push had started', async () => {
      // The same run with files it never stored. A cancelled upload run is
      // taken with its working folder only while nothing of it was pushed.
      const runId = await seedRun({ stages: ['unpack', 'parse', 'push'], classification: 'photo' });

      await finish(runId, 0, 'cancelled');
      await dataSource.query(
        `UPDATE ci_import.import_stages SET status = 'cancelled', started_at = now() - interval '1 minute'
          WHERE run_id = $1::uuid AND kind = 'push'`,
        [runId],
      );
      await dataSource.query(
        `UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid AND origin = 'upload'`,
        [runId],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'photos'), { recursive: true });
      await writeFile(path.join(dir, 'photos', 'one.jpg'), 'not stored yet');

      try {
        expect(await harness.service.hasUnstoredMedia(runId)).toBe(true);
        await expect(retention.discardRun({ userId }, runId)).rejects.toBeInstanceOf(ConflictException);
        expect(await counts(runId)).toEqual(FULL);
        expect(await runStatus(runId)).toBe('cancelled');
        expect(await readFile(path.join(dir, 'photos', 'one.jpg'), 'utf8')).toBe('not stored yet');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('takes a failed upload run together with the scratch tree the failure left behind', async () => {
      // What a worker leaves behind: the failure path never reclaims the tree,
      // and `UnpackStage` has already moved the upload into it. The sweep skips
      // such a run for as long as the tree is there, so without the discard
      // taking the tree nothing would ever collect it.
      const { runId, dropId } = await failedAfterMoveRun(200);
      const dir = scratch.dirFor(userId, runId);

      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'truncated.zip'), Buffer.alloc(1024));

      // The premise: past the history window, and the sweep still keeps it.
      const swept = await retention.sweep();
      expect(swept.skipped.scratch_tree_present).toBeGreaterThanOrEqual(1);
      expect(await runStatus(runId)).toBe('failed');

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        runId,
        scratchTreeReclaimed: true,
      });
      expect(await scratch.exists(userId, runId)).toBe(false);
      expect(await runStatus(runId)).toBeNull();
      expect(await counts(runId)).toEqual(GONE);
      // The `moved` row named bytes that were in the tree, and went with it.
      expect(await sourceRow(dropId)).toBeNull();
    });

    it('still refuses a failed run whose tree holds an inbox unit beside an upload', async () => {
      const { runId } = await failedAfterMoveRun(0);
      const inboxPath = `/nonexistent/inbox/${runId}/unit`;

      await dataSource.query(
        `INSERT INTO ci_import.staged_sources (user_id, origin, source_path, kind, status, run_id)
         VALUES ($1::uuid, 'inbox', $2, 'directory', 'moved', $3::uuid)`,
        [userId, inboxPath, runId],
      );
      await mkdir(scratch.dirFor(userId, runId), { recursive: true });

      const refusal = retention.discardRun({ userId }, runId);

      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toThrow(/still owns a scratch tree/);
      expect(await runStatus(runId)).toBe('failed');
      expect(await scratch.exists(userId, runId)).toBe(true);

      await rm(scratch.dirFor(userId, runId), { recursive: true, force: true });
    });

    it('puts a failed inbox import’s file back in the inbox, then takes the run and its tree', async () => {
      // The inbox unit was acquired by rename, so the copy in the tree is the
      // user's only one. The discard must return it rather than delete it.
      const { runId, sourcePath, dir } = await failedInboxRun('returned.zip');

      await writeFile(path.join(dir, 'returned.zip'), 'the only copy');
      // What a truncated zip's extraction got out before it failed: derived
      // from the archive, so it goes with the tree.
      await writeFile(path.join(dir, 'half-extracted.txt'), 'derived');

      // The premise: the sweep keeps a run that still owns its tree, so the
      // file is never lost to retention either.
      const swept = await retention.sweep();
      expect(swept.skipped.scratch_tree_present).toBeGreaterThanOrEqual(1);
      expect(await runStatus(runId)).toBe('failed');

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        runId,
        scratchTreeReclaimed: true,
        returnedToInbox: 'returned.zip',
      });
      expect(await readFile(sourcePath, 'utf8')).toBe('the only copy');
      expect(await scratch.exists(userId, runId)).toBe(false);
      expect(await runStatus(runId)).toBeNull();
      expect(await counts(runId)).toEqual(GONE);
      // Released by the claim and deleted with the run like any released claim.
      expect(await sourceRow(sourcePath)).toBeNull();
    });

    it('never overwrites a newer file of the same name in the inbox', async () => {
      const { runId, sourcePath, dir } = await failedInboxRun('clash.zip');

      await writeFile(sourcePath, 'dropped in since');
      await writeFile(path.join(dir, 'clash.zip'), 'the only copy');

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        returnedToInbox: 'clash (2).zip',
      });
      expect(await readFile(sourcePath, 'utf8')).toBe('dropped in since');
      expect(await readFile(path.join(userInboxDir(userId), 'clash (2).zip'), 'utf8')).toBe('the only copy');
    });

    it('adds no second copy when the acquire could not delete the original', async () => {
      // A move across filesystems that stopped at the delete leaves the file
      // in the inbox with the run's copy in the tree.
      const { runId, sourcePath, dir } = await failedInboxRun('left-behind.json');

      await writeFile(sourcePath, 'the export');
      await writeFile(path.join(dir, 'left-behind.json'), 'the export');

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        scratchTreeReclaimed: true,
        returnedToInbox: 'left-behind.json',
      });
      expect(await readFile(sourcePath, 'utf8')).toBe('the export');
      expect(await readdir(userInboxDir(userId))).not.toContain('left-behind (2).json');
      expect(await scratch.exists(userId, runId)).toBe(false);
      expect(await runStatus(runId)).toBeNull();
    });

    it('refuses a failed inbox import whose unpacked files are still where an earlier version kept scratch', async () => {
      const { runId, sourcePath, dir } = await failedInboxRun('left-behind.zip');

      await withPreviousWorkDir(async (previous) => {
        const leftBehind = path.join(previous, 'scratch', userId, runId);

        await mkdir(leftBehind, { recursive: true });
        await writeFile(path.join(leftBehind, 'all.mbox'), 'the only copy');

        const refusal = retention.discardRun({ userId }, runId);

        await expect(refusal).rejects.toBeInstanceOf(ConflictException);
        await expect(refusal).rejects.toThrow(/still in the app's import folder on this computer/);
        expect(await runStatus(runId)).toBe('failed');
        expect(await readFile(path.join(leftBehind, 'all.mbox'), 'utf8')).toBe('the only copy');
        expect(await sourceRow(sourcePath)).toMatchObject({ status: 'moved' });
      });

      await rm(dir, { recursive: true, force: true });
    });

    it('refuses once the archive was unpacked, since the unpacked files are the only copy now', async () => {
      const { runId, sourcePath, dir } = await failedInboxRun('unpacked.zip');

      // `deleteArchiveAfterExtract`: the archive is gone and its contents are
      // all that is left of it.
      await writeFile(path.join(dir, 'all.mbox'), 'mail');

      const refusal = retention.discardRun({ userId }, runId);

      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toThrow(/no longer whole in the run's working files/);
      expect(await runStatus(runId)).toBe('failed');
      expect(await readdir(dir)).toEqual(['all.mbox']);
      expect(await sourceRow(sourcePath)).toMatchObject({ status: 'moved' });

      await rm(dir, { recursive: true, force: true });
    });

    it('keeps the unpacked tree when a different file has taken the old name in the inbox', async () => {
      // `moved`: the acquire took the file out of the inbox. The file there
      // now is a newcomer under the same name, not this run's unit, so it is no
      // evidence that the tree holds nothing of it.
      const { runId, sourcePath, dir } = await failedInboxRun('reused-name.zip');

      await writeFile(path.join(dir, 'all.mbox'), 'mail');
      await writeFile(sourcePath, 'a different export, same name');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/no longer whole/);
      expect(await readdir(dir)).toEqual(['all.mbox']);
      expect(await readFile(sourcePath, 'utf8')).toBe('a different export, same name');
      expect(await sourceRow(sourcePath)).toMatchObject({ status: 'moved' });

      await rm(dir, { recursive: true, force: true });
    });

    it('does not trust a released claim whose file is in neither the inbox nor the tree', async () => {
      // A cancel that raced the acquire: release() marked the row while the
      // rename landed and the unpack went on to expand and delete the archive.
      // The row says the unit is back in the inbox. It is not.
      const { runId, dir } = await failedInboxRun('raced.zip', 'released');

      await writeFile(path.join(dir, 'all.mbox'), 'mail');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/no longer whole/);
      expect(await readdir(dir)).toEqual(['all.mbox']);

      await rm(dir, { recursive: true, force: true });
    });

    it.each([
      { stopped: 'between the acquire’s two renames', splitMounts: false },
      { stopped: 'after its copy across filesystems', splitMounts: true },
    ])(
      'returns the only copy of a file after a stop $stopped, though another file has its name now',
      async ({ splitMounts }) => {
        // Never marked `moved`: the stop came first, and the failure released the claim.
        const name = splitMounts ? 'stopped-split.zip' : 'stopped-same.zip';
        const { runId, sourcePath, dir } = await failedInboxRun(name, 'released');

        await writeFile(sourcePath, 'the first export');
        await acquireStoppedBeforeLastRename(sourcePath, dir, { splitMounts });
        await writeFile(sourcePath, 'a later export');

        const returned = name.replace('.zip', ' (2).zip');

        expect(await retention.discardRun({ userId }, runId)).toMatchObject({
          scratchTreeReclaimed: true,
          returnedToInbox: returned,
        });
        expect(await readFile(path.join(userInboxDir(userId), returned), 'utf8')).toBe('the first export');
        expect(await readFile(sourcePath, 'utf8')).toBe('a later export');
        expect(await scratch.exists(userId, runId)).toBe(false);
        expect(await runStatus(runId)).toBeNull();
      },
    );

    it('adds no second copy when a copy across filesystems stopped before deleting the original', async () => {
      const { runId, sourcePath, dir } = await failedInboxRun('copied.zip', 'released');

      await writeFile(sourcePath, 'the export');
      await writeFile(path.join(dir, '.copied-copied.zip'), 'the export');

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        scratchTreeReclaimed: true,
        returnedToInbox: null,
      });
      expect(await readFile(sourcePath, 'utf8')).toBe('the export');
      expect(await readdir(userInboxDir(userId))).not.toContain('copied (2).zip');
    });

    it('refuses a folder whose delete stopped part way, keeping both halves', async () => {
      // A folder is never returned to the inbox, so there is nothing to compare or move.
      const { runId, sourcePath, dir } = await failedInboxRun('Export', 'released', 'directory');
      const copy = path.join(dir, '.copied-Export');

      await mkdir(copy);
      await writeFile(path.join(copy, 'a.txt'), 'a');
      await writeFile(path.join(copy, 'b.txt'), 'b');
      await mkdir(sourcePath);
      await writeFile(path.join(sourcePath, 'b.txt'), 'b');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/still owns a scratch tree/);
      expect((await readdir(copy)).sort()).toEqual(['a.txt', 'b.txt']);
      expect(await readdir(sourcePath)).toEqual(['b.txt']);

      await rm(dir, { recursive: true, force: true });
    });

    it('keeps the unpacked tree when a retry left another file under a temp name', async () => {
      // What a retry that took a newcomer for a `moved` claim could leave.
      const { runId, sourcePath, dir } = await failedInboxRun('retaken.zip');

      await writeFile(path.join(dir, 'all.mbox'), 'mail');
      await writeFile(path.join(dir, '.acquiring-retaken.zip'), 'a later export');
      await writeFile(sourcePath, 'a still later export');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/no longer whole/);
      expect((await readdir(dir)).sort()).toEqual(['.acquiring-retaken.zip', 'all.mbox']);

      await rm(dir, { recursive: true, force: true });
    });

    itOnUnix('takes no more from the inbox when an unpack is retried after the archive went', async () => {
      const { runId, sourcePath, dir } = await failedInboxRun('retried.zip');

      await writeFile(path.join(dir, 'all.mbox'), 'mail');
      await writeFile(sourcePath, 'a later export');

      const unpack = new UnpackStage(dataSource, harness.stagedSources, stubLogger() as never);
      // The retry carries on from what the first attempt expanded rather than
      // looking for the archive again.
      const retried = await unpack
        .run({ userId, runId, stageId: randomUUID(), scratchDir: dir, progress: async () => undefined })
        .then(
          (result) => result,
          (err: Error) => err,
        );
      const discarded = await retention.discardRun({ userId }, runId).then(
        () => null,
        (err: Error) => err,
      );

      // What came out of the first file is still there, and the newcomer was left alone.
      expect(await readFile(path.join(dir, 'all.mbox'), 'utf8')).toBe('mail');
      expect(await readFile(sourcePath, 'utf8')).toBe('a later export');
      expect(retried).not.toBeInstanceOf(Error);
      expect(retried).toMatchObject({ detail: expect.objectContaining({ resumedFromExpanded: true }) });
      expect(discarded?.message).toMatch(/no longer whole/);

      await rm(dir, { recursive: true, force: true });
    });

    it('leaves the inbox alone when a retried unpack has nothing left to carry on from', async () => {
      const { runId, sourcePath, dir } = await failedInboxRun('emptied.zip');

      await writeFile(sourcePath, 'a later export');

      const unpack = new UnpackStage(dataSource, harness.stagedSources, stubLogger() as never);
      const retried = await unpack
        .run({ userId, runId, stageId: randomUUID(), scratchDir: dir, progress: async () => undefined })
        .then(
          () => null,
          (err: Error) => err,
        );

      expect(retried?.message).toMatch(/already unpacked .*Import the export again/);
      expect(await readFile(sourcePath, 'utf8')).toBe('a later export');

      await rm(dir, { recursive: true, force: true });
    });

    it('leaves a directory unit to the general refusal, since the unpack changes it in place', async () => {
      const { runId, dir } = await failedInboxRun('Takeout', 'moved', 'directory');

      await mkdir(path.join(dir, 'Takeout', 'Mail'), { recursive: true });

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/still owns a scratch tree/);
      expect(await scratch.exists(userId, runId)).toBe(true);

      await rm(dir, { recursive: true, force: true });
    });

    it.each(['released', 'claimed'] as const)(
      'takes the empty tree of an inbox folder run that failed before the move (%s), leaving the folder alone',
      async (status) => {
        // A folder the server could not lock fails at Unpack while it is still
        // in the inbox. The run's folder was made, and nothing ever went in.
        const { runId, sourcePath } = await failedInboxRun(`WhatsApp-${status}`, status, 'directory');

        await mkdir(sourcePath, { recursive: true });
        await writeFile(path.join(sourcePath, '_chat.txt'), 'still in the inbox');

        expect(await retention.discardRun({ userId }, runId)).toMatchObject({
          runId,
          scratchTreeReclaimed: true,
          returnedToInbox: null,
        });
        expect(await readFile(path.join(sourcePath, '_chat.txt'), 'utf8')).toBe('still in the inbox');
        expect(await scratch.exists(userId, runId)).toBe(false);
        expect(await runStatus(runId)).toBeNull();
        expect(await counts(runId)).toEqual(GONE);

        await rm(sourcePath, { recursive: true, force: true });
      },
    );

    it('still refuses an inbox folder run whose folder is no longer in the inbox', async () => {
      // Never moved, by the row, yet gone from the inbox: nothing here says
      // where it went, so the tree stays.
      const { runId, dir } = await failedInboxRun('Gone', 'released', 'directory');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/still owns a scratch tree/);
      expect(await scratch.exists(userId, runId)).toBe(true);
      expect(await runStatus(runId)).toBe('failed');

      await rm(dir, { recursive: true, force: true });
    });

    it('still refuses an inbox folder run with a copy of the folder in its tree', async () => {
      // A copy across filesystems that finished before the run failed. The tree
      // may hold the only whole copy, and a folder is never put back.
      const { runId, sourcePath, dir } = await failedInboxRun('Copied', 'released', 'directory');

      await mkdir(sourcePath, { recursive: true });
      await mkdir(path.join(dir, '.copied-Copied'), { recursive: true });

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/still owns a scratch tree/);
      expect(await scratch.exists(userId, runId)).toBe(true);

      await rm(dir, { recursive: true, force: true });
      await rm(sourcePath, { recursive: true, force: true });
    });

    it('takes the tree of an inbox claim that never moved, leaving the inbox file alone', async () => {
      // A copy fallback that died mid-write: the original never left the inbox,
      // and the temp copy in the tree is garbage.
      const { runId, sourcePath, dir } = await failedInboxRun('stayed.zip', 'claimed');

      await writeFile(sourcePath, 'still in the inbox');
      await writeFile(path.join(dir, '.acquiring-stayed.zip'), 'still in');

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        scratchTreeReclaimed: true,
        returnedToInbox: null,
      });
      expect(await readFile(sourcePath, 'utf8')).toBe('still in the inbox');
      expect(await scratch.exists(userId, runId)).toBe(false);
      expect(await runStatus(runId)).toBeNull();
    });

    it('refuses a run whose stages are still live, whatever the status column says', async () => {
      const runId = await parsedNeverPushedRun(200);

      // The status cache stays terminal; a stage does not. Deleting the run
      // here would leave a worker writing to rows that no longer exist.
      //
      // `unpack`, deliberately: putting the PARSE stage back to running would
      // also make the run un-pushable, so the refusal would prove the other
      // guard and this one could be deleted without a test noticing.
      await dataSource.query(
        `UPDATE ci_import.import_stages SET status = 'running'
          WHERE run_id = $1::uuid AND kind = 'unpack'`,
        [runId],
      );

      await expect(retention.discardRun({ userId }, runId)).rejects.toBeInstanceOf(ConflictException);
      expect(await counts(runId)).toEqual(PARSED_FULL);
    });

    it('refuses a run that still owns a scratch tree — its row indexes those bytes', async () => {
      const runId = await parsedNeverPushedRun(200);

      await mkdir(scratch.dirFor(userId, runId), { recursive: true });

      await expect(retention.discardRun({ userId }, runId)).rejects.toBeInstanceOf(ConflictException);
      expect(await counts(runId)).toEqual(PARSED_FULL);

      // And once the tree is gone, the same run discards normally.
      await rm(scratch.dirFor(userId, runId), { recursive: true, force: true });
      expect(await retention.discardRun({ userId }, runId)).toMatchObject({ runId });
      expect(await counts(runId)).toEqual(GONE);
    });

    it('refuses a run whose staged media exists only on disk — in SQL, not by inference', async () => {
      // The sweep applies `unstoredMediaExistsSql` in all four of its candidate
      // queries. Until the discard asked the same question itself it was safe
      // only because `ImportStageListener` keeps the scratch tree for such a run
      // and the tree guard then refuses — a two-component invariant with nothing
      // asserting it. Here the tree is absent and the rule still holds.
      const runId = await seedRun({ stages: PARSED_STAGES, classification: 'photo' });

      await finish(runId, 200);

      expect(await harness.service.hasUnstoredMedia(runId)).toBe(true);
      expect(await scratch.exists(userId, runId)).toBe(false);

      await expect(retention.discardRun({ userId }, runId)).rejects.toBeInstanceOf(ConflictException);
      expect(await counts(runId)).toEqual(PARSED_FULL);
      // A refusal leaves the run exactly as it was found — still terminal, still
      // on the Sync card. Nothing is stamped before every guard has passed.
      expect(await runStatus(runId)).toBe('completed');

      // And once the media stage has stored those bytes, the same run discards.
      for (const id of await stagedItemIds(runId)) {
        await stampMetadata(id, { FileId: randomUUID() });
      }

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({ runId, mediaFilesKept: 2 });
      expect(await counts(runId)).toEqual(GONE);
    });

    it('takes a parse-only run of uploaded files together with the tree its files are in', async () => {
      // `ci import notes.zip --stages unpack,parse`: plain files staged as
      // media rows whose bytes sit in the run's scratch tree. Stages are fixed
      // when a run starts, so nothing can ever run media on it. Refusing here
      // left it on the Sync card until every row was pushed.
      const runId = await seedRun({ stages: PARSED_STAGES, classification: 'file' });

      await finish(runId, 0);
      await dataSource.query(
        `UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid AND origin = 'upload'`,
        [runId],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'notes'), { recursive: true });
      await writeFile(path.join(dir, 'notes', 'note1.txt'), 'plain note');

      expect(await harness.service.hasUnstoredMedia(runId)).toBe(true);

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        runId,
        scratchTreeReclaimed: true,
      });
      expect(await counts(runId)).toEqual(GONE);
      expect(await scratch.exists(userId, runId)).toBe(false);
    });

    it('still refuses that run when an inbox unit fed it, since its tree may be the only copy', async () => {
      const runId = await seedRun({ stages: PARSED_STAGES, classification: 'file' });

      await finish(runId, 0);
      await dataSource.query(
        `UPDATE ci_import.staged_sources
            SET origin = 'inbox', drop_id = NULL, expires_at = NULL, source_path = $2, status = 'moved'
          WHERE run_id = $1::uuid`,
        [runId, path.join(userInboxDir(userId), 'notes')],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'notes'), { recursive: true });
      await writeFile(path.join(dir, 'notes', 'note1.txt'), 'plain note');

      // Not told to run a media stage it does not have.
      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/started without a media stage/);
      expect(await counts(runId)).toEqual(PARSED_FULL);
      expect(await scratch.exists(userId, runId)).toBe(true);

      await rm(dir, { recursive: true, force: true });
    });

    it('finishes that discard on a retry when it stopped before the tree went', async () => {
      // The payload goes before the tree. Stopped the other way round, the
      // rows would still say "unstored" with no tree behind them, and every
      // later discard and every sweep refuses exactly that run.
      const runId = await seedRun({ stages: PARSED_STAGES, classification: 'file' });

      await finish(runId, 0);
      await dataSource.query(
        `UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid AND origin = 'upload'`,
        [runId],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'notes'), { recursive: true });
      await writeFile(path.join(dir, 'notes', 'note1.txt'), 'plain note');

      const failure = new Error('the appliance lost power mid-delete');
      const crash = jest
        .spyOn(retention as unknown as { deletePayload(runId: string): Promise<number> }, 'deletePayload')
        .mockRejectedValueOnce(failure);

      await expect(retention.discardRun({ userId }, runId)).rejects.toBe(failure);

      crash.mockRestore();

      expect(await runStatus(runId)).toBe('cancelled');
      expect(await scratch.exists(userId, runId)).toBe(true);

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        runId,
        scratchTreeReclaimed: true,
      });
      expect(await counts(runId)).toEqual(GONE);
      expect(await scratch.exists(userId, runId)).toBe(false);
    });

    it('still refuses that run once it was pushed, since its history is no longer a backlog', async () => {
      const runId = await seedRun({ stages: ['unpack', 'parse', 'push'], classification: 'file' });

      await finish(runId, 0);
      await dataSource.query(
        `UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid AND origin = 'upload'`,
        [runId],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'notes'), { recursive: true });
      await writeFile(path.join(dir, 'notes', 'note1.txt'), 'plain note');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/started without a media stage/);
      expect(await counts(runId)).toEqual(FULL);
      expect(await runStatus(runId)).toBe('completed');
      expect(await scratch.exists(userId, runId)).toBe(true);

      await rm(dir, { recursive: true, force: true });
    });

    it('still refuses an upload run whose media stage failed, since retrying that stage stores the files', async () => {
      const runId = await seedRun({ stages: ['unpack', 'parse', 'media'], classification: 'file' });

      await finish(runId, 0, 'failed');
      await dataSource.query(
        `UPDATE ci_import.import_stages SET status = 'failed', error = 'object store unreachable'
          WHERE run_id = $1::uuid AND kind = 'media'`,
        [runId],
      );
      await dataSource.query(
        `UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid AND origin = 'upload'`,
        [runId],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'photos'), { recursive: true });
      await writeFile(path.join(dir, 'photos', 'one.jpg'), 'not stored yet');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/Run the media stage/);
      expect(await counts(runId)).toEqual(FULL);
      expect(await runStatus(runId)).toBe('failed');
      expect(await scratch.exists(userId, runId)).toBe(true);

      await rm(dir, { recursive: true, force: true });
    });

    it('takes a cancelled upload run whose Store files stopped part way, with the files it had not stored', async () => {
      // A cancel during Store files: one photo was stored before the stage
      // stopped, the other is still only in the run's working files.
      const runId = await seedRun({ stages: ['unpack', 'parse', 'media'], classification: 'photo' });
      const [stored] = await stagedItemIds(runId);

      await stampMetadata(stored, { FileId: randomUUID() });
      await finish(runId, 0, 'cancelled');
      await dataSource.query(
        `UPDATE ci_import.import_stages SET status = 'cancelled' WHERE run_id = $1::uuid AND kind = 'media'`,
        [runId],
      );
      await dataSource.query(
        `UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid AND origin = 'upload'`,
        [runId],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'photos'), { recursive: true });
      await writeFile(path.join(dir, 'photos', 'two.jpg'), 'not stored yet');

      expect(await harness.service.hasUnstoredMedia(runId)).toBe(true);

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        runId,
        mediaFilesKept: 1,
        scratchTreeReclaimed: true,
      });
      expect(await counts(runId)).toEqual(GONE);
      expect(await scratch.exists(userId, runId)).toBe(false);
    });

    it('still refuses a cancelled run fed by the inbox while its files are not stored', async () => {
      const runId = await seedRun({ stages: ['unpack', 'parse', 'media'], classification: 'photo' });

      await finish(runId, 0, 'cancelled');
      await dataSource.query(
        `UPDATE ci_import.staged_sources
            SET origin = 'inbox', drop_id = NULL, expires_at = NULL, source_path = $2, status = 'moved'
          WHERE run_id = $1::uuid`,
        [runId, path.join(userInboxDir(userId), 'photos')],
      );

      const dir = scratch.dirFor(userId, runId);

      await mkdir(path.join(dir, 'photos'), { recursive: true });
      await writeFile(path.join(dir, 'photos', 'one.jpg'), 'only copy');

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/Run the media stage/);
      expect(await counts(runId)).toEqual(FULL);
      expect(await runStatus(runId)).toBe('cancelled');
      expect(await scratch.exists(userId, runId)).toBe(true);

      await rm(dir, { recursive: true, force: true });
    });

    /**
     * The half a discard cannot take back, and therefore has to declare.
     *
     * The wizard starts every run as `['unpack', 'parse', 'media']`, so by the
     * time the Sync card can list one its media stage has already written
     * `ci.files` rows (bytes in the object store) and `ci.content` rows over
     * message attachments. No cascade from `import_runs` reaches `ci.*`, and
     * `staged_items.metadata` is the last thing naming them — which this
     * deletes. Counting after the delete is impossible, so a reply that did not
     * carry these numbers could never be made to.
     */
    it('counts the media it already stored, distinctly, before deleting what names it', async () => {
      const runId = await parsedNeverPushedRun(200);
      const [photo, message] = await stagedItemIds(runId);
      const sharedFile = randomUUID();

      await stampMetadata(photo, { FileId: sharedFile });
      // A message carrying two attachments, one of which is the SAME file: the
      // object store dedups on the bytes, so a per-reference count would report
      // three files the user does not have.
      await stampMetadata(message, {
        AttachmentFileIds: [sharedFile, randomUUID()],
        AttachmentContentIds: [randomUUID(), randomUUID()],
      });

      expect(await retention.discardRun({ userId }, runId)).toMatchObject({
        mediaFilesKept: 2,
        attachmentContentsKept: 2,
      });
      expect(await counts(runId)).toEqual(GONE);
    });

    it('takes the run off the Sync card before it deletes a row of it', async () => {
      const runId = await parsedNeverPushedRun(200);
      const agedAt = await runUpdatedAt(runId);
      const failure = new Error('the appliance lost power mid-delete');
      // The payload delete is batched and auto-committed per batch, so it can
      // never be atomic with the decision to make it. What has to be atomic is
      // the run ceasing to be pushable.
      const crash = jest
        .spyOn(retention as unknown as { deletePayload(runId: string): Promise<number> }, 'deletePayload')
        .mockRejectedValueOnce(failure);

      await expect(retention.discardRun({ userId }, runId)).rejects.toBe(failure);

      crash.mockRestore();

      // Every staged row survived this particular crash — but a crash one batch
      // later would not have, and the assertion that matters is the same either
      // way: nothing is offering to push what is being destroyed.
      expect(await counts(runId)).toEqual(PARSED_FULL);
      expect(await runStatus(runId)).toBe('cancelled');
      expect(await harness.service.listUnpushed({ userId })).not.toContainEqual(
        expect.objectContaining({ run: expect.objectContaining({ id: runId }) }),
      );

      // And the claim did not restart the history clock: what a crash leaves
      // behind ages on the run's original timestamps, so the sweep collects it
      // on the schedule it was always going to, rather than 90 days from now.
      expect(await runUpdatedAt(runId)).toEqual(agedAt);
      await retention.sweep();
      expect(await counts(runId)).toEqual(GONE);
    });

    it('refuses a run a Sync click reached first — the check and the delete share a row lock', async () => {
      const runId = await parsedNeverPushedRun(200);
      // A transaction holding the very row lock `startPush` takes inside its
      // append-and-reopen statement. The discard blocks on it, so the push below
      // lands BEFORE the discard reads its eligibility — which is the
      // interleaving the unlocked read could not see: it answered `pushable`
      // from one statement and deleted in another, with no lock spanning the
      // two.
      const runner = dataSource.createQueryRunner();

      await runner.connect();
      await runner.startTransaction();
      await runner.query(`SELECT id FROM ci_import.import_runs WHERE id = $1::uuid FOR UPDATE`, [runId]);

      // Resolved rather than rejected, so nothing is an unhandled rejection
      // while this test is still setting up.
      const discard = retention.discardRun({ userId }, runId).then(
        (value) => value as unknown,
        (err: unknown) => err,
      );

      // Long enough for the discard to be waiting on the lock rather than
      // racing us to it. The assertion holds under either interleaving: a
      // discard that has not reached the lock yet reads its eligibility after
      // this transaction commits, and sees the same push.
      await new Promise((resolve) => setTimeout(resolve, 250));

      await runner.query(
        `INSERT INTO ci_import.import_stages (run_id, seq, kind, status, weight)
         VALUES ($1::uuid,
                 (SELECT COALESCE(MAX(seq), -1) + 1 FROM ci_import.import_stages WHERE run_id = $1::uuid),
                 'push', 'queued', 1)`,
        [runId],
      );
      await runner.query(
        `UPDATE ci_import.import_runs SET status = 'queued', finished_at = NULL WHERE id = $1::uuid`,
        [runId],
      );
      await runner.commitTransaction();
      await runner.release();

      expect(await discard).toBeInstanceOf(ConflictException);
      // Not one row of what the push is about to write was taken, and the push
      // stage the winner appended is still there for the worker to run.
      expect(await counts(runId)).toEqual({ ...PARSED_FULL, stages: PARSED_FULL.stages + 1 });
    });

    it('404s a run id nothing ever minted', async () => {
      expect(await retention.discardRun({ userId }, randomUUID())).toBeNull();
    });
  });

  /**
   * A finished run keeps its folder for a file it could not store or unpack,
   * because that can be the only copy. Someone has to be able to see that, to
   * have it stored after all, and to be rid of it.
   */
  describe('the files a finished run kept', () => {
    const KEPT_FULL = { ...FULL, stages: 4 };

    /** One of the run's two photos is stored; storing the other failed, and its folder has the file. */
    async function runWithFailedUpload(stages: readonly ImportStageKindName[]): Promise<string> {
      const runId = await seedRun({ stages, classification: 'photo' });
      const [stored, failed] = await stagedItemIds(runId);

      await stampMetadata(stored, { FileId: randomUUID() });
      await stampMetadata(failed, {
        FileMediaError: 'socket hang up',
        FileMediaErrorReason: 'media_upload_failed',
      });
      await dataSource.query(`UPDATE ci_import.staged_sources SET status = 'moved' WHERE run_id = $1::uuid`, [
        runId,
      ]);
      await putInFolder(runId, 'two.jpg');

      return runId;
    }

    async function putInFolder(runId: string, name: string): Promise<void> {
      const dir = scratch.dirFor(userId, runId);

      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, name), 'the only copy');
    }

    it('are counted, and no sweep takes them however old they get', async () => {
      const runId = await runWithFailedUpload(['unpack', 'parse', 'media', 'push']);

      await drain(runId);
      await finish(runId, 400);
      await retention.sweep();

      expect(await counts(runId)).toEqual(KEPT_FULL);
      expect(await scratch.holdsFiles(userId, runId)).toBe(true);
      expect(await retention.keptFiles({ id: runId, userId })).toEqual({ items: 1, archives: 0 });
    });

    it('count a message whose attachment is not stored, and the archives', async () => {
      const runId = await seedRun({ stages: ['unpack', 'parse', 'media'] });
      const [message, other] = await stagedItemIds(runId);
      const attachment = { MediaAttachments: [{ path: 'a.pdf' }], AttachmentFileIds: [] };

      await stampMetadata(message, { ...attachment, AttachmentDrops: { media_upload_failed: 1 } });
      await stampMetadata(other, { ...attachment, AttachmentDrops: { media_path_missing: 1 } });
      await finish(runId, 0);
      await harness.service.noteKeptArchives(runId, 2);

      // Nothing on disk, so there is nothing to tell anyone about.
      expect(await retention.keptFiles({ id: runId, userId })).toBeNull();

      await putInFolder(runId, 'a.pdf');
      expect(await retention.keptFiles({ id: runId, userId })).toEqual({ items: 1, archives: 2 });
    });

    it('go when their owner says so, and the run then ages like any other', async () => {
      const runId = await runWithFailedUpload(['unpack', 'parse', 'media', 'push']);

      await drain(runId);
      await finish(runId, 200);

      expect(await retention.deleteKeptFiles({ userId: randomUUID() }, runId)).toBeNull();
      expect(await scratch.holdsFiles(userId, runId)).toBe(true);

      expect(await retention.deleteKeptFiles({ userId }, runId)).toBe(true);
      expect(await scratch.exists(userId, runId)).toBe(false);
      expect(await counts(runId)).toEqual(KEPT_FULL);
      expect(await retention.keptFiles({ id: runId, userId })).toBeNull();
      expect(await retention.deleteKeptFiles({ userId }, runId)).toBe(false);

      await retention.sweep();
      expect(await counts(runId)).toEqual(GONE);
    });

    it('stay while the run may still need them', async () => {
      const working = await runWithFailedUpload(['unpack', 'parse', 'media']);

      await expect(retention.deleteKeptFiles({ userId }, working)).rejects.toThrow(/still working/);

      // Its archive waits in the folder for a retry of the unpack.
      const { runId: notRead } = await failedAfterMoveRun(1);

      await putInFolder(notRead, 'export.zip');
      await expect(retention.deleteKeptFiles({ userId }, notRead)).rejects.toThrow(
        /not read all of its files/,
      );

      for (const runId of [working, notRead]) {
        expect(await scratch.holdsFiles(userId, runId)).toBe(true);
        await rm(scratch.dirFor(userId, runId), { recursive: true, force: true });
      }
    });

    it('go with an upload that its owner discards before syncing it', async () => {
      const photos = await runWithFailedUpload(['unpack', 'parse', 'media']);
      const letters = await seedRun({ stages: ['unpack', 'parse', 'media'] });

      await finish(photos, 0, 'partial');
      await finish(letters, 0, 'partial');
      await harness.service.noteKeptArchives(letters, 1);
      await putInFolder(letters, 'letters.zip');

      for (const runId of [photos, letters]) {
        expect(await retention.discardRun({ userId }, runId)).toMatchObject({
          runId,
          scratchTreeReclaimed: true,
        });
        expect(await counts(runId)).toEqual(GONE);
        expect(await scratch.exists(userId, runId)).toBe(false);
      }
    });

    it('are not a discard’s to take when they came from the inbox', async () => {
      const runId = await runWithFailedUpload(['unpack', 'parse', 'media']);

      await finish(runId, 0, 'partial');
      await dataSource.query(
        `UPDATE ci_import.staged_sources
            SET origin = 'inbox', drop_id = NULL, expires_at = NULL, source_path = $2
          WHERE run_id = $1::uuid`,
        [runId, path.join(userInboxDir(userId), runId)],
      );

      await expect(retention.discardRun({ userId }, runId)).rejects.toThrow(/Delete those files first/);
      expect(await counts(runId)).toEqual(FULL);
      expect(await scratch.holdsFiles(userId, runId)).toBe(true);

      expect(await retention.deleteKeptFiles({ userId }, runId)).toBe(true);
      expect(await retention.discardRun({ userId }, runId)).toMatchObject({ runId });
      expect(await counts(runId)).toEqual(GONE);
    });
  });

  // ── the dials ─────────────────────────────────────────────────────────────

  describe('configuration', () => {
    it('does nothing at all when disabled', async () => {
      const runId = await retiredRun(200);

      setRetention({ enabled: false });

      expect(await retention.sweep()).toEqual({
        payloadPurgedRuns: 0,
        stagedRowsDeleted: 0,
        runsDeleted: 0,
        sourceRowsDeleted: 0,
        uploadsRestaged: 0,
        skipped: {},
      });
      expect(await counts(runId)).toEqual(FULL);
    });

    it('honours a shorter staging window', async () => {
      const runId = await retiredRun(2);

      setRetention({ stagingDays: 30 });
      await retention.sweep();
      expect(await counts(runId)).toEqual(FULL);

      setRetention({ stagingDays: 1 });
      await retention.sweep();
      expect(await counts(runId)).toEqual(HISTORY_ONLY);
    });

    it('deletes a large payload across several batches', async () => {
      const runId = await retiredRun(30);

      // Two items, one entity: a batch size of 1 forces three delete rounds
      // per table plus the terminating short read, which is the loop the
      // 780k-row runs actually take.
      setRetention({ deleteBatchSize: 1 });

      const result = await retention.sweep();

      expect(await counts(runId)).toEqual(HISTORY_ONLY);
      expect(result.stagedRowsDeleted).toBeGreaterThanOrEqual(3);
    });

    it('bounds one sweep to maxRunsPerSweep', async () => {
      await retiredRun(30);
      await retiredRun(30);

      setRetention({ maxRunsPerSweep: 1 });

      expect((await retention.sweep()).payloadPurgedRuns).toBe(1);
      expect((await retention.sweep()).payloadPurgedRuns).toBe(1);
      expect((await retention.sweep()).payloadPurgedRuns).toBe(0);
    });

    it('does not let runs held by a scratch tree use up that budget', async () => {
      // Failed runs keep their trees and are the oldest, so they head every
      // candidate page. Counting them against the budget would stop the sweep
      // ever reaching the runs behind them.
      const held = [await failedUnpackRun(300), await failedUnpackRun(250)];
      const runId = await retiredRun(200);

      for (const heldId of held) {
        await mkdir(scratch.dirFor(userId, heldId), { recursive: true });
      }

      setRetention({ maxRunsPerSweep: 1 });

      const result = await retention.sweep();

      expect(result.runsDeleted).toBe(1);
      expect(result.skipped.scratch_tree_present).toBeGreaterThanOrEqual(2);
      expect(await counts(runId)).toEqual(GONE);

      for (const heldId of held) {
        expect(await runStatus(heldId)).toBe('failed');
        await rm(scratch.dirFor(userId, heldId), { recursive: true, force: true });
      }
    });
  });

  // ── the cascade's cost ────────────────────────────────────────────────────

  describe('the cascade from each deleted staged item', () => {
    /**
     * `EXPLAIN` the statement Postgres's foreign-key trigger runs on
     * `staged_relationships` for every staged item a discard deletes.
     * `GENERIC_PLAN` because the trigger runs a prepared statement with `$1`
     * bound per item.
     *
     * Sequential scans are switched off for the one transaction, so the plan
     * answers "which index can serve this lookup", whatever the table holds. A
     * cost-based answer would need the table seeded and analyzed, and ANALYZE
     * writes `reltuples` in place even inside a rolled-back transaction, which
     * leaks into every suite sharing this database (see
     * RecallProbeService.integration.spec.ts). With no usable index the plan is
     * still a (disabled) sequential scan, which is what the cascade did before.
     */
    async function cascadePlan(column: 'item_id' | 'related_item_id'): Promise<string> {
      const runner = dataSource.createQueryRunner();

      try {
        await runner.connect();
        await runner.startTransaction();
        await runner.query(`SET LOCAL enable_seqscan = off`);

        const plan = (await runner.query(
          `EXPLAIN (GENERIC_PLAN)
           DELETE FROM ONLY ci_import.staged_relationships WHERE $1::uuid OPERATOR(pg_catalog.=) ${column}`,
        )) as Array<{ 'QUERY PLAN': string }>;

        return plan.map((line) => line['QUERY PLAN']).join('\n');
      } finally {
        try {
          if (runner.isTransactionActive) {
            await runner.rollbackTransaction();
          }
        } finally {
          await runner.release();
        }
      }
    }

    it('finds the edges an item starts by item_id through an index, not a scan of every edge', async () => {
      const plan = await cascadePlan('item_id');

      expect(plan).toContain('staged_relationships_item_idx');
      expect(plan).not.toMatch(/Seq Scan on staged_relationships/);
    });

    it('finds the edges pointing at an item by related_item_id through its own index', async () => {
      // Not the unique (item_id, related_item_id, relation) index: related_item_id
      // is its second column, so serving this lookup walks the whole index.
      const plan = await cascadePlan('related_item_id');

      expect(plan).toContain('staged_relationships_related_item_idx');
      expect(plan).not.toMatch(/Seq Scan on staged_relationships/);
    });
  });
});
