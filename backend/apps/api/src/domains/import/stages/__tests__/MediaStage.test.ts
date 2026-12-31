import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import config from '@ci/configuration';

import type { StageRunContext } from '../../types';
import { MediaStage, MediaStageStoppedError } from '../MediaStage';

/**
 * What matters here is the ledger, not the upload: this stage exists because
 * the bytes were being deleted with the scratch tree while the rows that
 * describe them claimed success, so the assertions are about a row ending up
 * pointing at a stored file — or, when it cannot, saying so once and not
 * spinning on it.
 *
 * The attachment pass is held to the SAME bar, and to one more: a descriptor it
 * declines has to be counted. A green `dropped: 0` over 566 files nobody
 * uploaded is exactly what this half of the stage was written to stop.
 */

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '33333333-3333-4333-8333-333333333333';

interface AttachmentStub {
  id: string;
  dataSource: string;
  classification?: string;
  contentHash: string;
  metadata: Record<string, unknown>;
  pushStatus?: string;
}

/**
 * A DataSource stand-in that answers each of the stage's queries by the one
 * fragment unique to it.
 *
 * Deliberately literal about which query is which: the two passes read the same
 * table with different predicates, and a mock that matched loosely on
 * `count(*)` would happily serve the media pass's answer to the attachment
 * pass's question and make a broken stage look correct.
 */
function makeStage(
  rows: Array<Record<string, unknown>>,
  options: {
    upload?: jest.Mock;
    attachments?: AttachmentStub[];
    createContents?: jest.Mock;
    /** `ContentService.rekeySourceSystem`; by default nothing is waiting under an old key. */
    rekey?: jest.Mock;
    /** Answer the reclaim's "does another unsettled row need this file?" probe with yes. */
    sharedPathStillPending?: boolean;
    /** Paths the attachment pass still has to be able to read, so the reclaim defers. */
    attachmentPathsInUse?: string[];
    /** `FileService.checkStorage`; by default the object store answers. */
    checkStorage?: jest.Mock;
    /** Make the UPDATE that records a stored photo on its row fail with this. */
    failMarkUploaded?: Error;
    /** The staged row the stage reads to find the record it was saved as. */
    stagedItem?: Record<string, unknown>;
    /** The content row that record is, as `findBySource` answers for its key. */
    savedContent?: Record<string, unknown> | null;
    /** The message an attachment's row was saved as. */
    savedMessage?: Record<string, unknown> | null;
    /** The class under test, for a copy loaded with a different concurrency. */
    stageClass?: typeof MediaStage;
  } = {},
) {
  const updates: Array<{ sql: string; params: unknown[] }> = [];
  const settled = new Map<string, Record<string, unknown>>();
  let mediaServed = false;
  let attachmentsServed = false;

  const attachmentRows = options.attachments ?? [];

  const dataSource = {
    getRepository: jest.fn(() => ({ findOneBy: jest.fn(async () => options.stagedItem ?? null) })),
    query: jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('UPDATE')) {
        if (options.failMarkUploaded && sql.includes("'{FileId}'")) {
          throw options.failMarkUploaded;
        }

        updates.push({ sql, params });

        if (sql.includes('|| $2::jsonb')) {
          settled.set(params[0] as string, JSON.parse(params[1] as string));
        }

        return [];
      }

      // ---- the reclaim and its preflight ----------------------------------
      // The preflight's pending-bytes sum, from the rows' declared sizes.
      if (sql.includes('sum(size_bytes)')) {
        return [{ bytes: rows.reduce((sum, row) => sum + Number(row.sizeBytes ?? 0), 0) }];
      }

      // The reclaim's does-anything-else-still-need-this-file probe.
      if (sql.includes('SELECT 1 AS present')) {
        return options.sharedPathStillPending ? [{ present: 1 }] : [];
      }

      // The reclaim's other question: is the attachment pass going to need it?
      if (sql.includes('CROSS JOIN LATERAL')) {
        return (options.attachmentPathsInUse ?? []).map((p) => ({ path: p }));
      }

      // ---- the attachment pass -------------------------------------------
      if (sql.includes('data_source AS "dataSource"')) {
        if (attachmentsServed) {
          return [];
        }

        attachmentsServed = true;

        return attachmentRows;
      }

      if (sql.includes("metadata->'MediaAttachments' IS NOT NULL") && sql.includes('count(*)')) {
        return [{ count: attachmentsServed ? 0 : attachmentRows.length }];
      }

      if (sql.includes("AND metadata->'AttachmentFileIds' IS NOT NULL")) {
        return [{ count: 0 }];
      }

      if (sql.includes("jsonb_array_length(metadata->'AttachmentFileIds')")) {
        const stored = [...settled.values()];

        return [
          {
            count: stored.reduce((sum, patch) => sum + (patch.AttachmentFileIds as string[]).length, 0),
            rows: stored.length,
          },
        ];
      }

      if (sql.includes('jsonb_each_text')) {
        const drops: Record<string, number> = {};

        for (const patch of settled.values()) {
          for (const [reason, count] of Object.entries(
            (patch.AttachmentDrops as Record<string, number>) ?? {},
          )) {
            drops[reason] = (drops[reason] ?? 0) + count;
          }
        }

        return Object.entries(drops).map(([reason, count]) => ({ reason, count }));
      }

      if (sql.includes("metadata->>'AttachmentError' IS NOT NULL")) {
        return [...settled.values()]
          .filter((patch) => patch.AttachmentError != null)
          .map((patch) => ({ unit: 'twitter', error: patch.AttachmentError as string }));
      }

      // ---- the media pass -------------------------------------------------
      if (sql.includes('count(*)')) {
        // The uploaded/carried-over probe asks without the media predicate.
        if (sql.includes("FileMediaError' IS NOT NULL")) {
          return [{ count: 0 }];
        }

        return [{ count: rows.length }];
      }

      // The batch read: serve the rows once, then drain.
      if (mediaServed) {
        return [];
      }

      mediaServed = true;

      return rows;
    }),
  };

  const files = {
    uploadWithDedupInfo: options.upload ?? jest.fn(async () => ({ file: { id: 'file-1' }, deduped: false })),
    checkStorage: options.checkStorage ?? jest.fn(async () => undefined),
  };

  const contents = {
    createManyDetailed:
      options.createContents ??
      jest.fn(async (_ctx: unknown, inputs: unknown[]) =>
        inputs.map((_input, i) => ({ entity: { id: `content-${i + 1}` } })),
      ),
    rekeySourceSystem: options.rekey ?? jest.fn(async () => [] as string[]),
    findBySource: jest.fn(async () => options.savedContent ?? null),
    update: jest.fn(async () => ({})),
  };

  const communications = {
    findBySource: jest.fn(async () => options.savedMessage ?? null),
    update: jest.fn(async () => ({})),
  };

  const logger = {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  };

  const stage = new (options.stageClass ?? MediaStage)(
    dataSource as never,
    files as never,
    contents as never,
    communications as never,
    logger as never,
  );

  // A clock that never really sleeps, with the stage's own wait.
  const slept: number[] = [];

  stage.storageWait = {
    ...stage.storageWait,
    sleep: async (ms) => {
      slept.push(ms);
    },
  };

  return { stage, updates, settled, files, contents, communications, logger, slept };
}

function contextFor(scratchDir: string): StageRunContext {
  return {
    runId: RUN_ID,
    userId: USER_ID,
    stageId: '22222222-2222-4222-8222-222222222222',
    scratchDir,
    progress: jest.fn(async () => undefined),
    log: jest.fn(),
  } as unknown as StageRunContext;
}

describe('MediaStage', () => {
  let scratchDir: string;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-mediastage-'));
  });

  afterEach(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  describe('when the run is cancelled part way', () => {
    const photos = (count: number) =>
      Array.from({ length: count }, (_unused, i) => {
        const localPath = path.join(scratchDir, `photo-${i + 1}.jpg`);

        fs.writeFileSync(localPath, `jpeg-${i + 1}`);

        return {
          id: `row-${i + 1}`,
          filename: `photo-${i + 1}.jpg`,
          mediaType: 'image/jpeg',
          sizeBytes: 6,
          localPath,
        };
      });

    // One upload at a time, so "the next file" is a real point in time. Loaded
    // once, here, rather than inside the test: a fresh copy of the module graph
    // can take longer than a test's five seconds on a busy machine.
    let OneAtATime!: typeof MediaStage;

    beforeAll(() => {
      const before = process.env.CI_IMPORT_MEDIA_CONCURRENCY;

      process.env.CI_IMPORT_MEDIA_CONCURRENCY = '1';

      try {
        jest.isolateModules(() => {
          OneAtATime = (jest.requireActual('../MediaStage') as { MediaStage: typeof MediaStage }).MediaStage;
        });
      } finally {
        if (before == null) {
          delete process.env.CI_IMPORT_MEDIA_CONCURRENCY;
        } else {
          process.env.CI_IMPORT_MEDIA_CONCURRENCY = before;
        }
      }
    }, 60_000);

    it('starts no upload once it is told to stop and ends the stage', async () => {
      let stopping = false;
      const upload = jest.fn(async () => {
        // The cancel lands while the first file is being stored.
        stopping = true;

        return { file: { id: 'file-1' }, deduped: false };
      });
      const { stage, updates } = makeStage(photos(3), { upload, stageClass: OneAtATime });
      const context = { ...contextFor(scratchDir), stopping: () => stopping } as StageRunContext;

      await expect(stage.run(context)).rejects.toThrow(/stopped before its next file/);

      // The file in flight is stored and its row says so. The other two are
      // left unstored for a retry of the stage, with nothing written to them.
      expect(upload).toHaveBeenCalledTimes(1);
      expect(updates.filter((update) => update.sql.includes('FileId'))).toHaveLength(1);
    });

    it('lets the uploads already running finish before it stops', async () => {
      let stopping = false;
      let landed = 0;
      const upload = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        landed += 1;

        return { file: { id: `file-${landed}` }, deduped: false };
      });
      const { stage, updates } = makeStage(photos(3), { upload });
      const context = {
        ...contextFor(scratchDir),
        stopping: () => stopping,
        // The first report finds the claim gone, which is how a cancel is seen.
        progress: jest.fn(async () => {
          if (landed > 0) {
            stopping = true;
            throw new Error('Import stage was reclaimed from this worker; stopping');
          }
        }),
      } as unknown as StageRunContext;

      const outcome = await stage.run(context).catch((err: unknown) => err);

      expect(outcome).toBeInstanceOf(MediaStageStoppedError);
      // All three were already uploading. The stage waited for every one of
      // them, so no upload writes to a row after the stage has ended.
      expect(landed).toBe(3);
      expect(updates.filter((update) => update.sql.includes('FileId'))).toHaveLength(3);
    });

    it('waits for the uploads already running when a progress report fails for another reason', async () => {
      let landed = 0;
      const upload = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        landed += 1;

        return { file: { id: `file-${landed}` }, deduped: false };
      });
      const { stage, updates } = makeStage(photos(3), { upload });
      const context = {
        ...contextFor(scratchDir),
        stopping: () => false,
        // The database goes away under the first report after an upload.
        progress: jest.fn(async () => {
          if (landed > 0) {
            throw new Error('connection terminated unexpectedly');
          }
        }),
      } as unknown as StageRunContext;

      await expect(stage.run(context)).rejects.toThrow(/connection terminated unexpectedly/);

      // The stage still fails, but only once every upload it had started has
      // landed and stamped its row.
      expect(landed).toBe(3);
      expect(updates.filter((update) => update.sql.includes('FileId'))).toHaveLength(3);
    });
  });

  describe('when a file cannot be stored', () => {
    const photo = (n: number, extra: Record<string, unknown> = {}) => {
      const localPath = path.join(scratchDir, `photo-${n}.jpg`);

      fs.writeFileSync(localPath, `jpeg-${n}`);

      return {
        id: `row-${n}`,
        filename: `photo-${n}.jpg`,
        mediaType: 'image/jpeg',
        sizeBytes: 6,
        localPath,
        ...extra,
      };
    };

    /** What the object store's client throws while the store's container is down. */
    const refused = () =>
      Object.assign(new Error('connect ECONNREFUSED 172.18.0.5:9000'), {
        code: 'ECONNREFUSED',
        syscall: 'connect',
      });

    /** What MinIO answers a PUT with once its disk reaches the free-space floor. */
    const storeFull = () =>
      Object.assign(new Error('Storage backend has reached its minimum free drive threshold.'), {
        name: 'XMinioStorageFull',
        $metadata: { httpStatusCode: 507 },
      });

    const marks = (updates: Array<{ sql: string; params: unknown[] }>) =>
      updates.filter((update) => update.sql.includes("'{FileMediaError}'"));

    it('fails the stage and blames no photo when the object store stays away', async () => {
      const photos = [photo(1), photo(2)];
      const { stage, updates, slept } = makeStage(photos, {
        upload: jest.fn(async () => {
          throw refused();
        }),
        checkStorage: jest.fn(async () => {
          throw refused();
        }),
      });

      await expect(stage.run(contextFor(scratchDir))).rejects.toThrow(/storage or database is not available/);

      // Nothing was written to the rows, so running the stage again picks both,
      // and the photos are still there to be read.
      expect(updates).toEqual([]);
      expect(photos.every((row) => fs.existsSync(row.localPath))).toBe(true);
      // It gave the store time to come back first.
      expect(slept.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(120_000);
    });

    it('waits for an object store that restarts, then stores the same photo', async () => {
      const row = photo(1);
      const upload = jest
        .fn(async (): Promise<unknown> => ({ file: { id: 'file-1' }, deduped: false }))
        .mockRejectedValueOnce(refused());
      const checkStorage = jest
        .fn(async (): Promise<void> => undefined)
        .mockRejectedValueOnce(refused())
        .mockRejectedValueOnce(refused());
      const { stage, updates, slept } = makeStage([row], { upload, checkStorage });

      const outcome = await stage.run(contextFor(scratchDir));

      expect(outcome.detail).toMatchObject({ uploaded: 1, failed: 0 });
      expect(outcome.partial).toBe(false);
      expect(slept).toEqual([1_000, 2_000]);
      expect(updates.map((update) => update.params)).toEqual([['row-1', 'file-1', null]]);
    });

    it('stops without waiting when the object store is full', async () => {
      const row = photo(1);
      const { stage, updates, slept } = makeStage([row], {
        upload: jest.fn(async () => {
          throw storeFull();
        }),
      });

      await expect(stage.run(contextFor(scratchDir))).rejects.toThrow(/no room left to store/);

      expect(updates).toEqual([]);
      expect(slept).toEqual([]);
      expect(fs.existsSync(row.localPath)).toBe(true);
    });

    it('blames no photo for a database that is away', async () => {
      const row = photo(1);
      const { stage, updates } = makeStage([row], {
        upload: jest.fn(async () => {
          throw Object.assign(new Error('the database system is starting up'), { code: '57P03' });
        }),
      });
      const query = (stage as unknown as { dataSource: { query: jest.Mock } }).dataSource.query;
      const answer = query.getMockImplementation()!;

      query.mockImplementation(async (sql: string, params: unknown[]) => {
        if (sql === 'SELECT 1') {
          throw Object.assign(new Error('the database system is starting up'), { code: '57P03' });
        }

        return answer(sql, params);
      });

      await expect(stage.run(contextFor(scratchDir))).rejects.toThrow(/storage or database is not available/);

      expect(updates).toEqual([]);
    });

    it('records a photo that fails while the store answers, keeps its copy and goes on', async () => {
      const bad = photo(1);
      const good = photo(2);
      const upload = jest.fn(async (_ctx: unknown, file: { filename: string }) => {
        if (file.filename === 'photo-1.jpg') {
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }

        return { file: { id: 'file-2' }, deduped: false };
      });
      const { stage, updates } = makeStage([bad, good], { upload });

      const outcome = await stage.run(contextFor(scratchDir));

      expect(outcome.detail).toMatchObject({ uploaded: 1, failed: 1 });
      expect(outcome.partial).toBe(true);
      // Tried more than once, because one reset connection says little.
      expect(upload.mock.calls.filter(([, file]) => file.filename === 'photo-1.jpg')).toHaveLength(3);
      // The reason that lets it be tried again later.
      expect(marks(updates).map((update) => update.params)).toEqual([
        ['row-1', 'socket hang up', 'media_upload_failed'],
      ]);
      expect(fs.existsSync(bad.localPath)).toBe(true);
    });

    it('does not call a photo missing because something else was not found', async () => {
      // A helper program that is not installed raises the same ENOENT a missing
      // photo does. The photo is there, so another attempt can store it.
      const row = photo(1);
      const { stage, updates } = makeStage([row], {
        upload: jest.fn(async () => {
          throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT', syscall: 'spawn ffmpeg' });
        }),
      });

      await stage.run(contextFor(scratchDir));

      expect(marks(updates).map((update) => update.params[2])).toEqual(['media_upload_failed']);
    });

    it('settles a photo the export does not contain as missing, without asking the store', async () => {
      const checkStorage = jest.fn(async () => undefined);
      const { stage, updates, files } = makeStage(
        [{ ...photo(1), localPath: path.join(scratchDir, 'never-exported.jpg') }],
        { checkStorage },
      );

      const outcome = await stage.run(contextFor(scratchDir));

      expect(outcome.detail).toMatchObject({ failed: 1 });
      expect(marks(updates).map((update) => update.params[2])).toEqual(['media_path_missing']);
      expect(files.uploadWithDedupInfo).not.toHaveBeenCalled();
      expect(checkStorage).not.toHaveBeenCalled();
    });

    it('blames no photo when the photo is stored but its row cannot be written', async () => {
      const row = photo(1);
      const { stage, updates } = makeStage([row], {
        failMarkUploaded: new Error('Connection terminated unexpectedly'),
      });

      await expect(stage.run(contextFor(scratchDir))).rejects.toThrow('Connection terminated unexpectedly');

      expect(updates).toEqual([]);
      expect(fs.existsSync(row.localPath)).toBe(true);
    });

    it('clears the old failure from a photo it stores after all', async () => {
      const { stage, updates } = makeStage([photo(1)]);

      await stage.run(contextFor(scratchDir));

      expect(updates).toHaveLength(1);
      expect(updates[0].sql).toContain("- 'FileMediaError' - 'FileMediaErrorReason'");
    });

    it('leaves a message as it was when the store goes away during its attachments', async () => {
      const attached = ['a.jpg', 'b.jpg'].map((name) => {
        const file = path.join(scratchDir, name);

        fs.writeFileSync(file, name);

        return { path: file, filename: name, type: 'image' };
      });
      const { stage, settled } = makeStage([], {
        attachments: [
          {
            id: 'msg-1',
            dataSource: 'imessage',
            contentHash: 'imsg:1',
            metadata: { MediaAttachments: attached },
          },
        ],
        // The first is stored, then the store goes away.
        upload: jest
          .fn(async (): Promise<unknown> => {
            throw refused();
          })
          .mockResolvedValueOnce({ file: { id: 'file-a' }, deduped: false }),
        checkStorage: jest.fn(async () => {
          throw refused();
        }),
      });

      await expect(stage.run(contextFor(scratchDir))).rejects.toThrow(/storage or database is not available/);

      // Not settled with one of its two files: the next run takes the message whole.
      expect(settled.size).toBe(0);
      expect(attached.every((file) => fs.existsSync(file.path))).toBe(true);
    });

    it('stores the attachment an earlier run could not, and keeps the ones it had', async () => {
      const file = path.join(scratchDir, 'late.jpg');

      fs.writeFileSync(file, 'late');

      const { stage, settled } = makeStage([], {
        attachments: [
          {
            id: 'msg-1',
            dataSource: 'imessage',
            contentHash: 'imsg:1',
            metadata: {
              MediaAttachments: [
                { path: file, filename: 'late.jpg', type: 'image' },
                { path: path.join(scratchDir, 'stored-before.jpg'), type: 'image' },
              ],
              AttachmentFileIds: ['file-before'],
              AttachmentDrops: { media_upload_failed: 1 },
              AttachmentError: 'media_upload_failed: connect ECONNREFUSED 172.18.0.5:9000',
            },
          },
        ],
        upload: jest.fn(async () => ({ file: { id: 'file-late' }, deduped: false })),
      });

      await stage.run(contextFor(scratchDir));

      expect(settled.get('msg-1')).toMatchObject({
        AttachmentFileIds: ['file-before', 'file-late'],
        AttachmentDrops: { media_path_missing: 1 },
      });
    });
  });

  describe('when the record was already saved without its file', () => {
    // The push writes a record once. A photo stored after that has to be put on
    // the record here, or it is in the store and nothing shows it.
    const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const stagedItem = () => ({
      id: 'row-1',
      runId: RUN_ID,
      userId: USER_ID,
      dataSource: 'google_photos',
      classification: 'photo',
      mediaType: 'image/jpeg',
      filename: 'late.jpg',
      contentHash: 'photo-hash-1',
      intermediateLocation: path.join(scratchDir, 'late.jpg'),
      createdAt: new Date('2026-12-01T00:00:00Z'),
      occurredAt: new Date('2020-06-01T00:00:00Z'),
      metadata: { FileMediaError: 'socket hang up', FileMediaErrorReason: 'media_upload_failed' },
    });
    const saved = (pushStatus: string) => {
      const localPath = path.join(scratchDir, 'late.jpg');

      fs.writeFileSync(localPath, 'late');

      return {
        id: 'row-1',
        filename: 'late.jpg',
        mediaType: 'image/jpeg',
        sizeBytes: 4,
        localPath,
        pushStatus,
      };
    };

    const upload = () => jest.fn(async () => ({ file: { id: 'file-late', hash: SHA }, deduped: false }));

    it('puts the photo on the record the push wrote', async () => {
      const { stage, contents, updates } = makeStage([saved('pushed')], {
        upload: upload(),
        stagedItem: stagedItem(),
        savedContent: { id: 'content-1', externalId: null, externalIdKind: null },
      });

      const outcome = await stage.run(contextFor(scratchDir));

      expect(outcome.detail).toMatchObject({ uploaded: 1, failed: 0 });
      // Looked up by the key it was saved under, before it had a file.
      expect(contents.findBySource).toHaveBeenCalledWith(
        { userId: USER_ID },
        expect.objectContaining({ source_system: 'google_photos', source_id: 'photo-hash-1' }),
      );
      // And moved onto the key of its bytes, where the next import looks for it.
      expect(contents.update).toHaveBeenCalledWith({ userId: USER_ID }, 'content-1', {
        external_id: 'file-late',
        external_id_kind: 'file',
        source_system: 'file',
        source_id: `sha256:${SHA}`,
      });
      expect(updates.map((update) => update.params)).toEqual([['row-1', 'file-late', SHA]]);
    });

    it('leaves the key alone when another record already has it', async () => {
      const { stage, contents } = makeStage([saved('pushed')], {
        upload: upload(),
        stagedItem: stagedItem(),
        savedContent: { id: 'content-1', externalId: null, externalIdKind: null },
      });

      contents.update.mockRejectedValueOnce(
        new Error('duplicate key value violates unique constraint "content_source_identity_uniq"'),
      );

      const outcome = await stage.run(contextFor(scratchDir));

      expect(outcome.detail).toMatchObject({ uploaded: 1, failed: 0 });
      expect(contents.update).toHaveBeenLastCalledWith({ userId: USER_ID }, 'content-1', {
        external_id: 'file-late',
        external_id_kind: 'file',
      });
    });

    it.each([
      ['has a file already', { id: 'content-1', externalId: 'file-other', externalIdKind: 'file' }],
      ['was deleted since', null],
    ])('changes nothing when the record %s', async (_case, savedContent) => {
      const { stage, contents } = makeStage([saved('pushed')], {
        upload: upload(),
        stagedItem: stagedItem(),
        savedContent,
      });

      await stage.run(contextFor(scratchDir));

      expect(contents.update).not.toHaveBeenCalled();
    });

    it('leaves a row the push has yet to write to the push', async () => {
      const { stage, contents } = makeStage([saved('pending')], { upload: upload() });

      await stage.run(contextFor(scratchDir));

      expect(contents.findBySource).not.toHaveBeenCalled();
    });

    it('puts a late attachment on the message the push wrote', async () => {
      const file = path.join(scratchDir, 'dm.jpg');

      fs.writeFileSync(file, 'dm');

      const row = {
        id: 'msg-1',
        dataSource: 'twitter',
        classification: 'message',
        contentHash: 'twitter:dm:9',
        pushStatus: 'pushed',
        metadata: {
          MediaAttachments: [{ path: file, filename: 'dm.jpg', type: 'image' }],
          AttachmentFileIds: [],
          AttachmentDrops: { media_upload_failed: 1 },
        },
      };
      const { stage, communications } = makeStage([], {
        attachments: [row],
        stagedItem: { ...row, runId: RUN_ID, userId: USER_ID, occurredAt: null, createdAt: new Date(0) },
        // A mail or chat connection can have saved the message too, with a file of its own.
        savedMessage: { id: 'message-1', attachments: [{ type: 'file', id: 'file-0' }] },
      });

      await stage.run(contextFor(scratchDir));

      expect(communications.findBySource).toHaveBeenCalledWith(
        { userId: USER_ID },
        { source_system: 'twitter', source_id: 'twitter:dm:9' },
      );
      expect(communications.update).toHaveBeenCalledWith({ userId: USER_ID }, 'message-1', {
        attachments: [{ type: 'file', id: 'file-0' }, expect.objectContaining({ id: expect.any(String) })],
      });
    });
  });

  it('stores a media file and points the staged row at it', async () => {
    const photo = path.join(scratchDir, 'photo.jpg');
    fs.writeFileSync(photo, 'jpegbytes');

    const { stage, updates, files } = makeStage([
      { id: 'row-1', filename: 'photo.jpg', mediaType: 'image/jpeg', sizeBytes: 9, localPath: photo },
    ]);

    const outcome = await stage.run(contextFor(scratchDir));

    expect(files.uploadWithDedupInfo).toHaveBeenCalledWith(
      { userId: USER_ID },
      expect.objectContaining({ path: photo, contentType: 'image/jpeg' }),
    );
    // The whole point: the row now carries the id the push reads as FileId.
    expect(updates).toHaveLength(1);
    expect(updates[0].sql).toContain('FileId');
    // No hash from the store in this fixture, so no FileSha256 either.
    expect(updates[0].params).toEqual(['row-1', 'file-1', null]);
    expect(outcome.detail).toMatchObject({ uploaded: 1, failed: 0 });
  });

  it('stamps the store’s SHA-256 beside the file id so the content row can key on its bytes', async () => {
    // The `file` federated kind (docs/design/cross-pipeline-identity.md §3.2):
    // toContentInput promotes FileSha256 to (file, sha256:<hash>), so the
    // same photo converges whichever archive delivered it.
    const photo = path.join(scratchDir, 'photo.jpg');
    fs.writeFileSync(photo, 'jpegbytes');
    const sha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    const { stage, updates } = makeStage(
      [{ id: 'row-1', filename: 'photo.jpg', mediaType: 'image/jpeg', sizeBytes: 9, localPath: photo }],
      { upload: jest.fn(async () => ({ file: { id: 'file-1', hash: sha256 }, deduped: false })) },
    );

    await stage.run(contextFor(scratchDir));

    expect(updates).toHaveLength(1);
    expect(updates[0].sql).toContain('FileSha256');
    expect(updates[0].params).toEqual(['row-1', 'file-1', sha256]);
  });

  it('counts an already-stored file as deduped rather than uploaded', async () => {
    const photo = path.join(scratchDir, 'again.jpg');
    fs.writeFileSync(photo, 'same');

    const { stage } = makeStage(
      [{ id: 'row-2', filename: 'again.jpg', mediaType: 'image/jpeg', sizeBytes: 4, localPath: photo }],
      { upload: jest.fn(async () => ({ file: { id: 'file-existing' }, deduped: true })) },
    );

    const outcome = await stage.run(contextFor(scratchDir));

    // Dedup is the store's answer, and it is what makes re-importing the same
    // archive cost nothing rather than duplicating every photo.
    expect(outcome.detail).toMatchObject({ uploaded: 0, deduped: 1, failed: 0 });
  });

  it('refuses a path outside the run scratch directory', async () => {
    // The path comes from a parser reading a user-supplied archive; without this
    // the stage would be a primitive for reading any file the API can see.
    const outside = path.join(os.tmpdir(), 'ci-mediastage-outsider.jpg');
    fs.writeFileSync(outside, 'nope');

    const { stage, updates, files } = makeStage([
      { id: 'row-3', filename: 'outsider.jpg', mediaType: 'image/jpeg', sizeBytes: 4, localPath: outside },
    ]);

    const outcome = await stage.run(contextFor(scratchDir));

    expect(files.uploadWithDedupInfo).not.toHaveBeenCalled();
    expect(updates[0].sql).toContain('FileMediaError');
    expect(outcome.partial).toBe(true);

    fs.rmSync(outside, { force: true });
  });

  it('records an unreadable file once instead of retrying it forever', async () => {
    const missing = path.join(scratchDir, 'gone.jpg');

    const { stage, updates } = makeStage([
      { id: 'row-4', filename: 'gone.jpg', mediaType: 'image/jpeg', sizeBytes: 1, localPath: missing },
    ]);

    const outcome = await stage.run(contextFor(scratchDir));

    // Stamped with the error key, which the selection query excludes — so the
    // next attempt skips it rather than spinning on the same dead path.
    expect(updates[0].sql).toContain('FileMediaError');
    expect(outcome.detail).toMatchObject({ failed: 1 });
    expect(outcome.partial).toBe(true);
  });

  it('finishes cleanly on an archive with no media at all', async () => {
    const { stage, files } = makeStage([]);

    const outcome = await stage.run(contextFor(scratchDir));

    expect(files.uploadWithDedupInfo).not.toHaveBeenCalled();
    expect(outcome.partial).toBeUndefined();
    expect(outcome.detail).toMatchObject({ uploaded: 0, failed: 0 });
  });

  it('reclaims the scratch copy once its store copy is durable', async () => {
    // The store copy and the scratch copy are the same bytes twice on one
    // volume; holding both for the whole stage is the 2× peak that ran a real
    // Takeout into the store's free-space floor.
    const photo = path.join(scratchDir, 'reclaim.jpg');
    fs.writeFileSync(photo, 'jpegbytes');

    const { stage, updates } = makeStage([
      { id: 'row-5', filename: 'reclaim.jpg', mediaType: 'image/jpeg', sizeBytes: 9, localPath: photo },
    ]);

    const outcome = await stage.run(contextFor(scratchDir));

    expect(outcome.detail).toMatchObject({ uploaded: 1, failed: 0 });
    // The row points at the stored file, and the scratch bytes are gone.
    expect(updates[0].params).toEqual(['row-5', 'file-1', null]);
    expect(fs.existsSync(photo)).toBe(false);
  });

  it('keeps the scratch copy when the upload fails, so a retry has bytes to read', async () => {
    const photo = path.join(scratchDir, 'kept.jpg');
    fs.writeFileSync(photo, 'jpegbytes');

    const { stage } = makeStage(
      [{ id: 'row-6', filename: 'kept.jpg', mediaType: 'image/jpeg', sizeBytes: 9, localPath: photo }],
      {
        upload: jest.fn(async () => {
          throw new Error('Storage backend has reached its minimum free drive threshold.');
        }),
      },
    );

    const outcome = await stage.run(contextFor(scratchDir));

    expect(outcome.detail).toMatchObject({ failed: 1 });
    expect(fs.existsSync(photo)).toBe(true);
  });

  it('defers the reclaim while another unsettled row still points at the file', async () => {
    const shared = path.join(scratchDir, 'shared.jpg');
    fs.writeFileSync(shared, 'jpegbytes');

    const { stage } = makeStage(
      [{ id: 'row-7', filename: 'shared.jpg', mediaType: 'image/jpeg', sizeBytes: 9, localPath: shared }],
      { sharedPathStillPending: true },
    );

    const outcome = await stage.run(contextFor(scratchDir));

    // Uploaded fine — but the bytes stay for the sibling row that has not
    // settled yet. The last row standing (or end-of-run cleanup) reclaims.
    expect(outcome.detail).toMatchObject({ uploaded: 1 });
    expect(fs.existsSync(shared)).toBe(true);
  });

  it('defers the reclaim while an unsettled message still needs the same bytes', async () => {
    // WhatsApp stages an attached photo TWICE on purpose: once as a standalone
    // media item, once as a `MediaAttachments` descriptor on the message it
    // arrived in, so the message gains the reference while the store's content
    // hash resolves both onto one file. The media pass runs first, so a reclaim
    // that ignored the attachment pass would delete the bytes it has not opened
    // yet — turning the cross-reference into a declined attachment.
    const shared = path.join(scratchDir, 'wa-shared.jpg');
    fs.writeFileSync(shared, 'jpegbytes');

    const { stage } = makeStage(
      [
        {
          id: 'row-10',
          filename: 'wa-shared.jpg',
          mediaType: 'image/jpeg',
          sizeBytes: 9,
          localPath: shared,
        },
      ],
      { attachmentPathsInUse: [shared] },
    );

    const outcome = await stage.run(contextFor(scratchDir));

    expect(outcome.detail).toMatchObject({ uploaded: 1 });
    expect(fs.existsSync(shared)).toBe(true);
  });

  it('refuses to start when the volume cannot hold the media plus the store reserve', async () => {
    const photo = path.join(scratchDir, 'huge.mp4');
    fs.writeFileSync(photo, 'mp4bytes');

    const { stage, files } = makeStage([
      // Declares 100GB of pending media…
      { id: 'row-8', filename: 'huge.mp4', mediaType: 'video/mp4', sizeBytes: 100e9, localPath: photo },
    ]);

    // …against a volume reporting ~1GB free.
    const statfs = jest.spyOn(fs, 'statfsSync').mockReturnValue({
      bavail: 1e9 / 4096,
      bsize: 4096,
      blocks: 2e12 / 4096,
    } as unknown as fs.StatsFsBase<number>);

    try {
      await expect(stage.run(contextFor(scratchDir))).rejects.toThrow(/not enough disk space/);
      // Fail LOUDLY and BEFORE work: nothing uploaded, nothing reclaimed —
      // the alternative was 5,318 quiet per-file failures on a real Takeout.
      expect(files.uploadWithDedupInfo).not.toHaveBeenCalled();
      expect(fs.existsSync(photo)).toBe(true);
    } finally {
      statfs.mockRestore();
    }
  });

  it('refuses to start when the volume has room but the host drive holding it does not', async () => {
    const photo = path.join(scratchDir, 'drive.mp4');
    fs.writeFileSync(photo, 'mp4bytes');

    const { stage, files } = makeStage([
      { id: 'row-10', filename: 'drive.mp4', mediaType: 'video/mp4', sizeBytes: 100e9, localPath: photo },
    ]);

    // The Windows desktop: the volume is the engine's virtual disk, 900GB free,
    // and the drive that disk's file sits on has 30GB left.
    const hostDiskDir = path.join(os.tmpdir(), 'ci-media-host-drive');
    const previous = config.import.hostDiskDir;
    (config.import as { hostDiskDir: string }).hostDiskDir = hostDiskDir;
    const statfs = jest.spyOn(fs, 'statfsSync').mockImplementation(((target: fs.PathLike) => ({
      bavail: String(target) === hostDiskDir ? 30e9 / 4096 : 900e9 / 4096,
      bsize: 4096,
      blocks: 1e12 / 4096,
    })) as unknown as typeof fs.statfsSync);

    try {
      await expect(stage.run(contextFor(scratchDir))).rejects.toThrow(/only 30\.0GB is free/);
      expect(files.uploadWithDedupInfo).not.toHaveBeenCalled();
    } finally {
      statfs.mockRestore();
      (config.import as { hostDiskDir: string }).hostDiskDir = previous;
    }
  });

  it('skips the preflight when the filesystem cannot be measured', async () => {
    const photo = path.join(scratchDir, 'nostat.jpg');
    fs.writeFileSync(photo, 'jpegbytes');

    const { stage } = makeStage([
      { id: 'row-9', filename: 'nostat.jpg', mediaType: 'image/jpeg', sizeBytes: 9, localPath: photo },
    ]);

    const statfs = jest.spyOn(fs, 'statfsSync').mockImplementation(() => {
      throw new Error('statfs unsupported');
    });

    try {
      // The guard must never be the thing that breaks an import.
      const outcome = await stage.run(contextFor(scratchDir));
      expect(outcome.detail).toMatchObject({ uploaded: 1, failed: 0 });
    } finally {
      statfs.mockRestore();
    }
  });

  describe('communication attachments', () => {
    /** A message row carrying `n` retained files, the shape twitter stages. */
    function messageWith(
      scratch: string,
      files: Array<{ name: string; type?: string; mimetype?: string }>,
      extra: Record<string, unknown> = {},
    ): AttachmentStub {
      return {
        id: 'msg-1',
        dataSource: 'twitter',
        contentHash: 'twitter:dm:9',
        metadata: {
          Text: 'look at this',
          MediaAttachments: files.map((file) => {
            const abs = path.join(scratch, file.name);
            fs.writeFileSync(abs, `bytes-of-${file.name}`);

            return {
              path: abs,
              filename: file.name,
              type: file.type ?? 'image',
              mimetype: file.mimetype ?? 'image/jpeg',
            };
          }),
          ...extra,
        },
      };
    }

    it('uploads a message attachment and stamps the id the push reads', async () => {
      const attachment = messageWith(scratchDir, [{ name: 'dm.jpg' }]);
      const { stage, settled, files } = makeStage([], { attachments: [attachment] });

      const outcome = await stage.run(contextFor(scratchDir));

      expect(files.uploadWithDedupInfo).toHaveBeenCalledWith(
        { userId: USER_ID },
        // The user's own filename, not the retained `twitter-<id>-<hash>.jpg`.
        expect.objectContaining({ filename: 'dm.jpg', contentType: 'image/jpeg' }),
      );
      // `attachmentsFor` in the push builds the column from exactly this key;
      // before this pass existed nothing anywhere wrote it.
      expect(settled.get('msg-1')).toEqual({ AttachmentFileIds: ['file-1'] });
      expect(outcome.detail).toMatchObject({ attachments: { rows: 1, files: 1, declined: 0 } });
      expect(outcome.partial).toBe(false);
    });

    it('reads the bare-path shape as well as the descriptor shape', async () => {
      // facebook and sms_backup_restore write `MediaFilePaths`; twitter and the
      // chat exports write `MediaAttachments`. Both were dead, so the leg has to
      // read both or Messenger stays broken.
      const bare = path.join(scratchDir, 'mms.png');
      fs.writeFileSync(bare, 'pngbytes');

      const { stage, settled, files } = makeStage([], {
        attachments: [
          {
            id: 'msg-2',
            dataSource: 'facebook',
            contentHash: 'fb:msg:3',
            metadata: { MediaFilePaths: [bare] },
          },
        ],
      });

      await stage.run(contextFor(scratchDir));

      expect(files.uploadWithDedupInfo).toHaveBeenCalledWith(
        { userId: USER_ID },
        expect.objectContaining({ filename: 'mms.png' }),
      );
      expect(settled.get('msg-2')).toEqual({ AttachmentFileIds: ['file-1'] });
    });

    it('catalogues each attachment as content when the source opts in', async () => {
      // Messenger's lane: a shared photo is a thing you want to find by itself,
      // not only by reading the thread it arrived in.
      const attachment = messageWith(scratchDir, [{ name: 'a.jpg' }, { name: 'b.mp4', type: 'video' }], {
        AttachmentContent: true,
      });
      const { stage, settled, contents } = makeStage([], { attachments: [attachment] });

      const outcome = await stage.run(contextFor(scratchDir));

      const [, inputs] = contents.createManyDetailed.mock.calls[0];
      expect(inputs).toHaveLength(2);
      // Identity per attachment, so a re-import dedups instead of duplicating.
      expect(inputs[0]).toMatchObject({
        type: 'media',
        external_id: 'file-1',
        external_id_kind: 'file',
        source_system: 'twitter',
        source_id: 'twitter:dm:9:attachment:0',
        title: 'a.jpg',
      });
      expect(inputs[1]).toMatchObject({ source_id: 'twitter:dm:9:attachment:1', title: 'b.mp4' });

      // Index-aligned: attachment i is { file: fileIds[i], content: contentIds[i] }.
      expect(settled.get('msg-1')).toEqual({
        AttachmentFileIds: ['file-1', 'file-1'],
        AttachmentContentIds: ['content-1', 'content-2'],
      });
      expect(outcome.detail).toMatchObject({ attachments: { files: 2, contents: 2 } });
    });

    it('keys a catalogued attachment on its parent’s identity plus the bytes hash, not its index', async () => {
      // Part order is not stable across producers (or across two reads of one
      // archive when a previously unreadable sibling starts working), so the
      // store's SHA-256 names the attachment instead — attachmentIdentity in
      // the registry. The index lane above survives only for a store that
      // returned no hash.
      const sha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const attachment = messageWith(scratchDir, [{ name: 'a.jpg' }], { AttachmentContent: true });
      const { stage, contents } = makeStage([], {
        attachments: [attachment],
        upload: jest.fn(async () => ({ file: { id: 'file-1', hash: sha256 }, deduped: false })),
      });

      await stage.run(contextFor(scratchDir));

      const [, inputs] = contents.createManyDetailed.mock.calls[0];
      expect(inputs[0]).toMatchObject({
        source_system: 'twitter',
        source_id: `attachment:twitter:dm:9:${sha256}`,
      });
    });

    it('catalogues a Messenger attachment under facebook_messenger, the system its message lands under', async () => {
      // toFacebookMessengerCommunicationInput keys the message on
      // facebook_messenger, not on the `facebook` data source. Keyed on the
      // data source, 2,471 chat attachments answered the explorer's Facebook
      // source filter while their own messages did not.
      const sha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const messenger: AttachmentStub = {
        ...messageWith(scratchDir, [{ name: 'a.jpg' }], { AttachmentContent: true }),
        dataSource: 'facebook',
        classification: 'message',
        contentHash: 'facebook:msg:v2:182be1e9',
      };
      const { stage, contents } = makeStage([], {
        attachments: [messenger],
        upload: jest.fn(async () => ({ file: { id: 'file-1', hash: sha256 }, deduped: false })),
      });

      await stage.run(contextFor(scratchDir));

      const [, inputs] = contents.createManyDetailed.mock.calls[0];
      expect(inputs[0]).toMatchObject({
        source_system: 'facebook_messenger',
        source_id: `attachment:facebook:msg:v2:182be1e9:${sha256}`,
      });
    });

    describe('a Messenger attachment catalogued before #2912', () => {
      // #2912 moved Messenger attachments from `facebook` to `facebook_messenger`
      // and kept their source_id. A row still under `facebook` (restored from a
      // portability archive exported before migration 20261002005332, say)
      // would otherwise get a twin: content_source_identity_uniq is
      // (user_id, source_system, source_id), so the insert does not see it.
      const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

      /** The store's answer: a file per name, hashed unless `hashed` is false. */
      function storing(hashed = true): jest.Mock {
        return jest.fn(async (_ctx: unknown, upload: { filename: string }) => ({
          file: {
            id: `file-${upload.filename}`,
            ...(hashed ? { hash: upload.filename === 'a.jpg' ? SHA_A : SHA_B } : {}),
          },
          deduped: false,
        }));
      }

      function messengerRow(extra: Record<string, unknown> = { AttachmentContent: true }): AttachmentStub {
        return {
          ...messageWith(scratchDir, [{ name: 'a.jpg' }, { name: 'b.jpg' }], extra),
          dataSource: 'facebook',
          classification: 'message',
          contentHash: 'facebook:msg:v2:182be1e9',
        };
      }

      it('moves the rows under the old key before inserting, so the insert finds them', async () => {
        const order: string[] = [];
        const rekey = jest.fn(async () => {
          order.push('rekey');

          return ['legacy-content-1'];
        });
        const createContents = jest.fn(async (_ctx: unknown, inputs: unknown[]) => {
          order.push('insert');

          return inputs.map((_input, i) => ({ entity: { id: `content-${i + 1}` } }));
        });
        const { stage } = makeStage([], {
          attachments: [messengerRow()],
          upload: storing(),
          rekey,
          createContents,
        });

        await stage.run(contextFor(scratchDir));

        // Exactly the ids the insert then writes, under the system it writes them.
        const [, inputs] = createContents.mock.calls[0] as [
          unknown,
          Array<{ source_system: string; source_id: string }>,
        ];
        expect(inputs.map((input) => input.source_system)).toEqual([
          'facebook_messenger',
          'facebook_messenger',
        ]);
        expect(rekey).toHaveBeenCalledTimes(1);
        expect(rekey).toHaveBeenCalledWith(
          { userId: USER_ID },
          {
            from: 'facebook',
            to: 'facebook_messenger',
            sourceIds: inputs.map((input) => input.source_id),
          },
        );
        expect(inputs.map((input) => input.source_id)).toEqual([
          `attachment:facebook:msg:v2:182be1e9:${SHA_A}`,
          `attachment:facebook:msg:v2:182be1e9:${SHA_B}`,
        ]);
        expect(order).toEqual(['rekey', 'insert']);
      });

      it('moves the index-keyed rows a store with no hash wrote', async () => {
        const rekey = jest.fn(async () => [] as string[]);
        const { stage, contents } = makeStage([], {
          attachments: [messengerRow()],
          upload: storing(false),
          rekey,
        });

        await stage.run(contextFor(scratchDir));

        expect(rekey).toHaveBeenCalledWith(
          { userId: USER_ID },
          {
            from: 'facebook',
            to: 'facebook_messenger',
            sourceIds: ['facebook:msg:v2:182be1e9:attachment:0', 'facebook:msg:v2:182be1e9:attachment:1'],
          },
        );

        const [, inputs] = contents.createManyDetailed.mock.calls[0];
        expect(inputs.map((input: { source_id: string }) => input.source_id)).toEqual([
          'facebook:msg:v2:182be1e9:attachment:0',
          'facebook:msg:v2:182be1e9:attachment:1',
        ]);
      });

      it('still inserts, and declines nothing, when the move fails', async () => {
        const rekey = jest.fn(async () => {
          throw new Error('deadlock detected');
        });
        const { stage, contents, settled, logger } = makeStage([], {
          attachments: [messengerRow()],
          upload: storing(),
          rekey,
        });

        const outcome = await stage.run(contextFor(scratchDir));

        expect(contents.createManyDetailed).toHaveBeenCalledTimes(1);
        expect(settled.get('msg-1')).toMatchObject({ AttachmentContentIds: ['content-1', 'content-2'] });
        expect(settled.get('msg-1')).not.toHaveProperty('AttachmentDrops');
        expect(outcome.partial).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('inserting as before'),
          expect.objectContaining({ from: 'facebook', to: 'facebook_messenger', error: 'deadlock detected' }),
        );
      });

      it('asks nothing of a source whose key #2912 did not change', async () => {
        // A Facebook post, a twitter DM and a mail message all key their
        // attachments exactly as they did before.
        const post: AttachmentStub = { ...messengerRow(), id: 'post-1', classification: 'post' };
        const dm: AttachmentStub = {
          ...messageWith(scratchDir, [{ name: 'dm.jpg' }], { AttachmentContent: true }),
          id: 'dm-1',
        };
        const mail: AttachmentStub = {
          ...messageWith(scratchDir, [{ name: 'invoice.pdf', type: 'file' }], {
            AttachmentContent: true,
            MessageID: 'CAF+QMz-AbC@mail.gmail.com',
          }),
          id: 'mail-1',
          dataSource: 'gmail',
        };
        const rekey = jest.fn(async () => [] as string[]);
        const { stage, contents } = makeStage([], {
          attachments: [post, dm, mail],
          upload: storing(),
          rekey,
        });

        await stage.run(contextFor(scratchDir));

        expect(contents.createManyDetailed).toHaveBeenCalledTimes(3);
        expect(rekey).not.toHaveBeenCalled();
      });

      it('asks nothing for a Messenger message that writes no content rows', async () => {
        const rekey = jest.fn(async () => [] as string[]);
        const { stage, contents } = makeStage([], {
          attachments: [messengerRow({})],
          upload: storing(),
          rekey,
        });

        await stage.run(contextFor(scratchDir));

        expect(contents.createManyDetailed).not.toHaveBeenCalled();
        expect(rekey).not.toHaveBeenCalled();
      });
    });

    it('leaves a Facebook row that is not a message on the facebook system', async () => {
      const sha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const post: AttachmentStub = {
        ...messageWith(scratchDir, [{ name: 'a.jpg' }], { AttachmentContent: true }),
        dataSource: 'facebook',
        classification: 'post',
        contentHash: 'facebook:post:1',
      };
      const { stage, contents } = makeStage([], {
        attachments: [post],
        upload: jest.fn(async () => ({ file: { id: 'file-1', hash: sha256 }, deduped: false })),
      });

      await stage.run(contextFor(scratchDir));

      const [, inputs] = contents.createManyDetailed.mock.calls[0];
      expect(inputs[0]).toMatchObject({ source_system: 'facebook' });
    });

    it('hangs a mail attachment off the federated (email, <Message-ID>) identity the message itself lands under', async () => {
      // toCommunicationInput keys the message on its RFC Message-ID, so the
      // attachment's parent prefix is that pair — the same one a connection
      // cataloguing the same attachment would mint.
      const sha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const attachment: AttachmentStub = {
        ...messageWith(scratchDir, [{ name: 'invoice.pdf', type: 'file', mimetype: 'application/pdf' }], {
          AttachmentContent: true,
          MessageID: 'CAF+QMz-AbC@mail.gmail.com',
        }),
        dataSource: 'gmail',
        contentHash: 'staged-sha1-of-the-message',
      };
      const { stage, contents } = makeStage([], {
        attachments: [attachment],
        upload: jest.fn(async () => ({ file: { id: 'file-1', hash: sha256 }, deduped: false })),
      });

      await stage.run(contextFor(scratchDir));

      const [, inputs] = contents.createManyDetailed.mock.calls[0];
      expect(inputs[0]).toMatchObject({
        type: 'file',
        source_system: 'email',
        source_id: `attachment:CAF+QMz-AbC@mail.gmail.com:${sha256}`,
      });
    });

    it('writes no content rows for a source that did not opt in', async () => {
      // WhatsApp's case: the same bytes already reach staging as a standalone
      // media item, which catalogues itself. A content row here would be a
      // second one over the same file.
      const attachment = messageWith(scratchDir, [{ name: 'wa.jpg' }]);
      const { stage, settled, contents } = makeStage([], { attachments: [attachment] });

      await stage.run(contextFor(scratchDir));

      expect(contents.createManyDetailed).not.toHaveBeenCalled();
      expect(settled.get('msg-1')).not.toHaveProperty('AttachmentContentIds');
    });

    it('counts an attachment it cannot store instead of reporting a clean run', async () => {
      // THE regression. The twitter run reported `status=completed, dropped: 0,
      // dropsByReason: {}` while 566 retained files sat unread in the same
      // scratch tree and were deleted with it.
      const { stage, settled } = makeStage([], {
        attachments: [
          {
            id: 'msg-3',
            dataSource: 'twitter',
            contentHash: 'twitter:dm:4',
            metadata: {
              MediaAttachments: [
                { path: path.join(scratchDir, 'never-written.jpg'), filename: 'never-written.jpg' },
              ],
            },
          },
        ],
      });

      const outcome = await stage.run(contextFor(scratchDir));

      expect(settled.get('msg-3')).toMatchObject({
        AttachmentFileIds: [],
        AttachmentDrops: { media_path_missing: 1 },
      });
      expect(outcome.detail).toMatchObject({ attachments: { files: 0, declined: 1 } });
      // A gap in the import, and the run has to say so.
      expect(outcome.partial).toBe(true);

      const summary = (outcome.detail as Record<string, unknown>).summary as {
        units: Array<{ unit: string; produced: number; drops: Record<string, number> }>;
        dropsByReason: Record<string, number>;
      };
      const unit = summary.units.find((u) => u.unit === 'communication_attachments');
      expect(unit).toMatchObject({ produced: 0, drops: { media_path_missing: 1 } });
      expect(summary.dropsByReason).toMatchObject({ media_missing: 1 });
    });

    it('counts an attachment declared with no path at all', async () => {
      // An iMessage attachment whose row survived the export as a guid with no
      // bytes. Nothing to upload, still a gap.
      const { stage, settled } = makeStage([], {
        attachments: [
          {
            id: 'msg-4',
            dataSource: 'imessage',
            contentHash: 'imsg:7',
            metadata: { MediaAttachments: [{ guid: 'abc', type: 'image' }] },
          },
        ],
      });

      const outcome = await stage.run(contextFor(scratchDir));

      expect(settled.get('msg-4')).toMatchObject({ AttachmentDrops: { attachment_no_path: 1 } });
      expect(outcome.partial).toBe(true);
    });

    it('settles a row that stored nothing, so the pass cannot spin on it', async () => {
      const { stage, settled } = makeStage([], {
        attachments: [
          {
            id: 'msg-5',
            dataSource: 'twitter',
            contentHash: 'twitter:dm:5',
            metadata: { MediaAttachments: [{ path: path.join(scratchDir, 'missing.jpg') }] },
          },
        ],
      });

      await stage.run(contextFor(scratchDir));

      // An EMPTY array is still a settled row: the selection query tests for the
      // key's presence, so this row leaves the predicate and is not retried.
      expect(settled.get('msg-5')).toHaveProperty('AttachmentFileIds', []);
    });

    it('refuses an attachment path outside the run scratch directory', async () => {
      const outside = path.join(os.tmpdir(), 'ci-mediastage-attach-outsider.jpg');
      fs.writeFileSync(outside, 'nope');

      const { stage, settled, files } = makeStage([], {
        attachments: [
          {
            id: 'msg-6',
            dataSource: 'twitter',
            contentHash: 'twitter:dm:6',
            metadata: { MediaAttachments: [{ path: outside, filename: 'outsider.jpg' }] },
          },
        ],
      });

      await stage.run(contextFor(scratchDir));

      expect(files.uploadWithDedupInfo).not.toHaveBeenCalled();
      expect(settled.get('msg-6')).toMatchObject({
        AttachmentDrops: { media_path_escaped_scratch: 1 },
      });

      fs.rmSync(outside, { force: true });
    });

    it('keeps the file ids when the content rows fail', async () => {
      const attachment = messageWith(scratchDir, [{ name: 'c.jpg' }], { AttachmentContent: true });
      const { stage, settled } = makeStage([], {
        attachments: [attachment],
        createContents: jest.fn(async () => {
          throw new Error('content insert exploded');
        }),
      });

      const outcome = await stage.run(contextFor(scratchDir));

      // The bytes landed; only the catalogue row did not. Keeping the file id
      // means the message still shows its photo, and the miss is counted.
      expect(settled.get('msg-1')).toMatchObject({
        AttachmentFileIds: ['file-1'],
        AttachmentDrops: { attachment_content_failed: 1 },
      });
      expect(settled.get('msg-1')).not.toHaveProperty('AttachmentContentIds');
      expect(outcome.partial).toBe(true);
    });

    it('leaves no attachment unit on a run that had none', async () => {
      const photo = path.join(scratchDir, 'solo.jpg');
      fs.writeFileSync(photo, 'jpegbytes');

      const { stage } = makeStage([
        { id: 'row-9', filename: 'solo.jpg', mediaType: 'image/jpeg', sizeBytes: 9, localPath: photo },
      ]);

      const outcome = await stage.run(contextFor(scratchDir));

      const summary = (outcome.detail as Record<string, unknown>).summary as {
        units: Array<{ unit: string }>;
      };
      // A Takeout of nothing but photos must not grow a permanently-empty unit
      // whose `emptyReason` an agent then has to explain away.
      expect(summary.units.map((u) => u.unit)).toEqual(['object_store']);
    });
  });
});
