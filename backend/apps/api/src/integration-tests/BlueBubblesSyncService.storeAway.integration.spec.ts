import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';
import {
  BlueBubblesAPIImporter,
  downloadAttachments,
  ImportRetentionService,
  ImportScratchService,
  mapBlueBubblesMessageToGraph,
  MediaStage,
  type BlueBubblesMessage,
  type StageRunContext,
} from '@ci/domains/import';

import { BlueBubblesSyncService } from '../domains/bluebubbles/services/BlueBubblesSyncService';
import {
  createStagingHarness,
  importDatabase,
  type StagingHarness,
} from '../domains/import/__tests__/support/stagingHarness';

/**
 * A message with a photo that arrives while the object store is away, against real Postgres and a
 * real folder: only the Mac, the store and the push are stand-ins.
 *
 * The folder used to be deleted right after the error that said its files were still there. Trying
 * again then saved the message without its photo, and no later sync adds one.
 */
const describeWithDb = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[bluebubbles/storeAway.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(120_000);

const SENT_AT = new Date('2026-12-01T10:00:00.000Z');
const MESSAGE = {
  guid: 'message-1',
  text: 'Look at this',
  dateCreated: SENT_AT.getTime(),
  handle: { address: '+15550100001' },
  attachments: [{ guid: 'photo-1', mimeType: 'image/jpeg', transferName: 'photo.jpg' }],
} as unknown as BlueBubblesMessage;

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

describeWithDb(`a message sync while the object store is away (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;
  let previousScratchDir: string;
  let scratchRoot: string;
  let scratch: ImportScratchService;
  let service: BlueBubblesSyncService;

  let storeIsAway: boolean;
  let downloads: number;
  let cursor: Date | null;
  /** The stored files each message had when it was pushed. */
  let pushed: unknown[];

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());
  });

  beforeEach(async () => {
    storeIsAway = true;
    downloads = 0;
    cursor = null;
    pushed = [];

    previousScratchDir = config.import.scratchDir;
    scratchRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ci-store-away-')));
    (config.import as { scratchDir: string }).scratchDir = scratchRoot;
    scratch = new ImportScratchService(logger());

    const files = {
      checkStorage: jest.fn(async () => {
        if (storeIsAway) {
          throw new Error('connect ECONNREFUSED');
        }
      }),
      uploadWithDedupInfo: jest.fn(async () => {
        if (storeIsAway) {
          throw new Error('connect ECONNREFUSED');
        }

        return { file: { id: 'stored-photo', hash: 'a'.repeat(64) }, deduped: false };
      }),
    };
    const contents = {
      create: jest.fn(async () => ({ id: 'content-1' })),
      rekeySourceSystem: jest.fn(async () => undefined),
    };
    const media = new MediaStage(
      harness.dataSource,
      files as never,
      contents as never,
      {} as never,
      logger(),
    );

    media.storageWait = { ...media.storageWait, budgetMs: 0 };

    const push = {
      run: async ({ runId }: StageRunContext) => {
        const rows = await harness.dataSource.query<Array<{ files: unknown }>>(
          `SELECT metadata->'AttachmentFileIds' AS files FROM ci_import.staged_items WHERE run_id = $1`,
          [runId],
        );

        pushed.push(...rows.map((row) => row.files));

        return { processed: rows.length, total: rows.length, detail: {} };
      },
    };
    const configService = {
      getOrCreate: async () => ({
        id: 'config-1',
        host: 'mac.local',
        port: 1234,
        password: 'test',
        enabled: true,
        ownerUserId: harness.userId,
        lastSyncCursor: cursor,
      }),
      claimSync: async () => true,
      heartbeatSync: async () => undefined,
      releaseSync: async () => undefined,
      recordConnectionResult: async () => undefined,
      recordSyncCursor: async (_id: string, at: Date) => {
        cursor = at;
      },
    };

    service = new BlueBubblesSyncService(
      harness.dataSource,
      configService as never,
      harness.service,
      scratch,
      media,
      push as never,
      { findById: async () => ({ id: harness.userId }) } as never,
      logger(),
    );

    // The Mac: it hands over everything after the cursor.
    jest
      .spyOn(BlueBubblesAPIImporter.prototype, 'apiImport')
      .mockImplementation(async (settings, { pipeline, mediaStoreDir }) => {
        if (settings.getSetting('lastSyncCursor') === String(SENT_AT.getTime())) {
          return;
        }

        const graph = mapBlueBubblesMessageToGraph(MESSAGE, undefined);
        const mac = {
          downloadAttachment: async () => {
            downloads += 1;

            return Buffer.from('the photo');
          },
        };

        await downloadAttachments(graph, MESSAGE, mac as never, mediaStoreDir);
        pipeline.push(graph);
      });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    (config.import as { scratchDir: string }).scratchDir = previousScratchDir;
    await rm(scratchRoot, { recursive: true, force: true });
    await harness.dataSource.query(`DELETE FROM ci_import.import_runs WHERE user_id = $1`, [harness.userId]);
  });

  afterAll(async () => {
    await teardown?.();
  });

  const runs = () =>
    harness.dataSource.query<Array<{ id: string; status: string }>>(
      `SELECT id, status FROM ci_import.import_runs WHERE user_id = $1 ORDER BY created_at`,
      [harness.userId],
    );

  const mediaStageOf = async (runId: string) => {
    const [stage] = await harness.dataSource.query<Array<{ id: string }>>(
      `SELECT id FROM ci_import.import_stages WHERE run_id = $1 AND kind = 'media'`,
      [runId],
    );

    return stage.id;
  };

  it('keeps the photo, fetches nothing twice, and saves the message with it once the store is back', async () => {
    await service.runSync();

    const [run] = await runs();

    expect(run.status).toBe('failed');
    expect(existsSync(scratch.dirFor(harness.userId, run.id))).toBe(true);

    // The next one finds the store still away.
    await service.runSync();

    expect(await runs()).toHaveLength(1);
    expect(downloads).toBe(1);
    expect(pushed).toEqual([]);
    expect(await scratch.holdsFiles(harness.userId, run.id)).toBe(true);

    storeIsAway = false;
    await service.runSync();

    expect(downloads).toBe(1);
    expect(pushed).toEqual([['stored-photo']]);
    expect(cursor).toEqual(SENT_AT);
    expect((await runs())[0]).toEqual({ id: run.id, status: 'completed' });
    expect(existsSync(scratch.dirFor(harness.userId, run.id))).toBe(false);
  });

  it('is not tried again without its files, which the next sync fetches', async () => {
    await service.runSync();

    const [run] = await runs();
    const media = await mediaStageOf(run.id);
    const retention = new ImportRetentionService(harness.dataSource, scratch, logger());
    const ctx = { userId: harness.userId };

    expect(await retention.syncFilesAreGone(ctx, run.id, media)).toBe(false);

    // Its owner deletes the files.
    expect(await retention.deleteKeptFiles(ctx, run.id)).toBe(true);
    expect(await retention.syncFilesAreGone(ctx, run.id, media)).toBe(true);

    storeIsAway = false;
    await service.runSync();

    expect(downloads).toBe(2);
    expect(pushed).toEqual([['stored-photo']]);
  });
});
