import { randomUUID } from 'node:crypto';

import { DataSource, type QueryRunner, type Repository } from 'typeorm';

import { SYSTEM_USER } from '@ci/common/context';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { FileChunkEntity } from '../../entities/FileChunkEntity';
import { FileDocumentParseListener } from '../../listeners/FileDocumentParseListener';
import { DocumentChunkService } from '../DocumentChunkService';
import { UnparseableDocumentError } from '../DocumentExtractor';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * A CHUNK BY ID IS THE CALLER'S OR IT IS NOTHING — REAL POSTGRES.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * `findByIds` is how `node(id: "file-chunk:…")` and search hydration turn a
 * chunk id into its document's parsed text, and `findByFileId` reads a whole
 * document's chunks. Both used to filter on id alone, so another user's chunk
 * id returned their text. They are object-style `find({ where })` reads, where
 * an undefined `userId` silently drops the condition, which only the real SQL
 * can show is not happening. So: a stranger asks for the owner's chunks, and
 * the system user, which reads across owners on purpose, asks too.
 *
 * Every test runs inside one transaction and rolls back, so nothing is committed.
 *
 * Opt-in like the other DB-backed suites: skips with the reason when nothing listens at
 * `MEMORY_TEST_DATABASE_URL` / `DATABASE_URL`, and `make test-db` provides one.
 */
const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[parsing/DocumentChunkService.ownerScope.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const logger = { setContext: () => undefined, log: () => undefined, warn: () => undefined };

describeWithDb(`DocumentChunkService owner scope (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let runner: QueryRunner;
  let repository: Repository<FileChunkEntity>;
  let service: DocumentChunkService;

  let ownerId: string;
  let strangerId: string;
  let ownerFileId: string;
  let strangerFileId: string;
  /** The owner's chunks, by reading position. */
  let ownerChunks: string[];
  let strangerChunk: string;

  const query = (sql: string, params?: unknown[]) => runner.query(sql, params);

  const insertFile = async (userId: string, filename: string): Promise<string> => {
    const id = randomUUID();

    await query(
      `INSERT INTO ci.files (id, content_type, variant, user_id, external_id, filename)
       VALUES ($1::uuid, 'application/pdf', 'ORIGINAL', $2::uuid, $3, $4)`,
      [id, userId, `ext-${id}`, filename],
    );

    return id;
  };

  const insertChunk = async (
    fileId: string,
    userId: string,
    index: number,
    content: string,
  ): Promise<string> => {
    const id = randomUUID();

    await query(
      `INSERT INTO ci.file_chunks (id, file_id, user_id, chunk_index, content, parser_name, parser_version, chunker_version)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'spec', '1', '1')`,
      [id, fileId, userId, index, content],
    );

    return id;
  };

  const contents = (chunks: Array<{ content: string }>) => chunks.map((chunk) => chunk.content);

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(ENV),
      entities: [FileChunkEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();

    // SHARED: these tests write ci.files / ci.users inside their transaction.
    // See domains/__tests__/support/schemaLock.ts.
    schemaLock = await acquireSchemaWriteLock(dataSource, 'parsing/DocumentChunkService.ownerScope');
  });

  afterAll(async () => {
    await schemaLock?.release();
    await dataSource?.destroy();
  });

  beforeEach(async () => {
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();

    ownerId = await createSyntheticTestUser(query, 'ChunkScope-owner');
    strangerId = await createSyntheticTestUser(query, 'ChunkScope-stranger');
    ownerFileId = await insertFile(ownerId, 'lease.pdf');
    strangerFileId = await insertFile(strangerId, 'notes.pdf');

    // Written out of order: reading order is the chunk index.
    const second = await insertChunk(ownerFileId, ownerId, 1, 'lease page two');
    const first = await insertChunk(ownerFileId, ownerId, 0, 'lease page one');
    ownerChunks = [first, second];
    strangerChunk = await insertChunk(strangerFileId, strangerId, 0, 'stranger notes');

    repository = runner.manager.getRepository(FileChunkEntity);
    service = new DocumentChunkService(repository, logger as never);
  });

  afterEach(async () => {
    await runner.rollbackTransaction();
    await runner.release();
  });

  describe('replaceForFile', () => {
    const index = async (id: string, userId: string, kind = 'file-chunk') => {
      await query(
        `WITH added AS (
           INSERT INTO ci_search.vectors (id, entity_type, entity_id, user_id, vector)
           VALUES (gen_random_uuid(), $1, $2, $3, to_tsvector('old text')) RETURNING *
         )
         INSERT INTO ci_search.mobile_search_documents (id, entity_type, entity_id, user_id, body)
         SELECT id, entity_type, entity_id, user_id, 'old text' FROM added`,
        [kind, id, userId],
      );
      await query(
        `INSERT INTO ci_search.embeddings (id, entity_type, entity_id, user_id)
         VALUES (gen_random_uuid(), $1, $2, $3)`,
        [kind, id, userId],
      );
    };

    const projections = async (id: string, kind = 'file-chunk') => {
      const rows = await query(
        `SELECT 'vector' AS source FROM ci_search.vectors WHERE entity_type = $1 AND entity_id = $2
         UNION ALL SELECT 'mobile' FROM ci_search.mobile_search_documents WHERE entity_type = $1 AND entity_id = $2
         UNION ALL SELECT 'embedding' FROM ci_search.embeddings WHERE entity_type = $1 AND entity_id = $2
         UNION ALL SELECT 'skip' FROM ci_search.index_skips WHERE entity_type = $1 AND entity_id = $2
         ORDER BY source`,
        [kind, id],
      );

      return rows.map((row: { source: string }) => row.source);
    };

    const indexed = ['embedding', 'mobile', 'vector'];

    it('removes the old search and device rows on a reparse and on a subsequent empty parse', async () => {
      const sibling = await insertChunk(await insertFile(ownerId, 'other.pdf'), ownerId, 0, 'keep');
      const foreign = await insertChunk(ownerFileId, strangerId, 2, 'keep');
      const mismatched = await insertChunk(ownerFileId, ownerId, 3, 'another search owner');
      await index(ownerChunks[0], ownerId);
      await index(ownerChunks[0], ownerId, 'file');
      await index(sibling, ownerId);
      await index(strangerChunk, strangerId);
      await index(foreign, strangerId);
      await index(mismatched, strangerId);
      await query(
        `INSERT INTO ci_search.index_skips (entity_type, entity_id)
         VALUES ('file-chunk', $1), ('file-chunk', $2), ('content', $1)`,
        [ownerChunks[1], strangerChunk],
      );

      const [replacement] = await service.replaceForFile(ownerId, ownerFileId, [
        {
          userId: ownerId,
          fileId: ownerFileId,
          content: 'new text',
          chunkIndex: 0,
          parserName: 'spec',
          parserVersion: '2',
          chunkerVersion: '1',
          sourceLocator: null,
          sectionTitle: null,
        },
      ]);
      expect(await projections(ownerChunks[0])).toStrictEqual([]);
      expect(await projections(ownerChunks[1])).toStrictEqual([]);
      await index(replacement.id, ownerId);
      await service.replaceForFile(ownerId, ownerFileId, []);
      expect(await projections(replacement.id)).toStrictEqual([]);
      expect(await projections(ownerChunks[0], 'file')).toStrictEqual(indexed);
      expect(await projections(ownerChunks[1], 'content')).toStrictEqual(['skip']);
      expect(await projections(sibling)).toStrictEqual(indexed);
      expect(await projections(foreign)).toStrictEqual(indexed);
      expect(await projections(mismatched)).toStrictEqual(indexed);
      expect(await projections(strangerChunk)).toStrictEqual(['embedding', 'mobile', 'skip', 'vector']);
    });

    it('rolls back index removals when a replacement fails after deleting old chunks', async () => {
      await index(ownerChunks[0], ownerId);
      const [chunk] = await service.findByIds({ userId: ownerId }, ownerChunks);
      await expect(
        service.replaceForFile(ownerId, ownerFileId, [{ ...chunk, content: 'bad\u0000text' }]),
      ).rejects.toThrow();
      expect(await projections(ownerChunks[0])).toStrictEqual(indexed);
      expect(await repository.countBy({ fileId: ownerFileId })).toBe(2);
    });

    it('rejects a stale indexing job after generation and commits writes only for the current owner and file', async () => {
      const [old] = await service.findByIds({ userId: ownerId }, ownerChunks);
      const [replacement] = await service.replaceForFile(ownerId, ownerFileId, [old]);
      const write = jest.fn(async () => index(replacement.id, ownerId));
      expect(await service.withCurrentChunk(old, write)).toBe(false);
      expect(await service.withCurrentChunk({ ...replacement, userId: strangerId }, write)).toBe(false);
      expect(await service.withCurrentChunk({ ...replacement, fileId: strangerFileId }, write)).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(await service.withCurrentChunk(replacement, write)).toBe(true);
      expect(write).toHaveBeenCalledWith(runner.manager);
      expect(await projections(replacement.id)).toStrictEqual(indexed);
      await service.replaceForFile(ownerId, ownerFileId, []);
      expect(await service.withCurrentChunk(replacement, write)).toBe(false);
      expect(await projections(replacement.id)).toStrictEqual([]);
      expect(write).toHaveBeenCalledTimes(1);
    });

    it('rolls back a partial index write and refuses writes for a soft-deleted file', async () => {
      const [chunk] = await service.findByIds({ userId: ownerId }, ownerChunks);
      await expect(
        service.withCurrentChunk(chunk, async (manager) => {
          await manager.query(
            `INSERT INTO ci_search.embeddings (id, entity_type, entity_id, user_id)
             VALUES (gen_random_uuid(), 'file-chunk', $1, $2)`,
            [chunk.id, ownerId],
          );
          throw new Error('vector write failed');
        }),
      ).rejects.toThrow('vector write failed');
      expect(await projections(chunk.id)).toStrictEqual([]);

      await query('UPDATE ci.files SET deleted_at = now() WHERE id = $1', [ownerFileId]);
      const write = jest.fn();
      expect(await service.withCurrentChunk(chunk, write)).toBe(false);
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('atomic parse completion and indexing handoff', () => {
    const version = {
      parsedAt: new Date('2026-09-01T12:00:00.123Z'),
      parserName: 'spec',
      parserVersion: '1',
      chunkerVersion: '1',
    };

    const attempt = { ...version, source: { bucket: null, key: null, hash: null, size: null } };

    const start = async () => {
      await query("UPDATE ci.files SET parse_status = 'processing' WHERE id = $1", [ownerFileId]);

      return service.findByIds({ userId: ownerId }, ownerChunks);
    };

    const current = async () => {
      const [row] = await query(
        `SELECT id, user_id AS "userId", bucket, key, hash, size, content_type AS "contentType", filename,
                parse_status AS "parseStatus", parse_error AS "parseError",
                parsed_at AS "parsedAt", parser_name AS "parserName",
                parser_version AS "parserVersion", chunker_version AS "chunkerVersion"
           FROM ci.files WHERE id = $1`,
        [ownerFileId],
      );

      return row;
    };

    const retry = (send: jest.Mock) => {
      const listener = new FileDocumentParseListener(
        repository,
        { findById: current } as never,
        {} as never,
        {} as never,
        service,
        { send } as never,
        logger as never,
      );

      return listener.parseDocument({ userId: ownerId, fileId: ownerFileId, thingCapture: false });
    };

    const upload = async (send: jest.Mock, parse: () => Promise<void>) => {
      const original = await service.findByIds({ userId: ownerId }, ownerChunks);
      const listener = new FileDocumentParseListener(
        repository,
        { findById: current, getFileContent: async () => new Uint8Array([1, 2]) } as never,
        {
          canParse: () => true,
          parse: async () => {
            await parse();

            return { parser: { name: 'spec', version: '1' }, warnings: [] };
          },
        } as never,
        { chunkDocument: () => original } as never,
        service,
        { send } as never,
        logger as never,
      );

      await listener.parseDocument({ userId: ownerId, fileId: ownerFileId, thingCapture: false });
    };

    const stored = async () =>
      query(
        "UPDATE ci.files SET bucket = 'files', key = gen_random_uuid(), hash = 'original', size = 2 WHERE id = $1",
        [ownerFileId],
      );

    it.each([true, false])(
      'keeps the first success when a duplicate fails (failure first: %s)',
      async (failureFirst) => {
        await stored();
        const send = jest.fn().mockResolvedValue(['accepted']);
        const refuse = async () => {
          throw new UnparseableDocumentError('parser timed out');
        };

        const succeed = jest.fn().mockResolvedValue(undefined);

        // Pause one parse inside the extractor while another delivery finishes.
        await upload(send, async () => {
          await upload(send, failureFirst ? refuse : succeed);
          expect((await current()).parseStatus).toBe(failureFirst ? 'failed' : 'completed');
          if (!failureFirst) {
            await refuse();
          }
        });
        expect(await current()).toMatchObject({ parseStatus: 'completed', parseError: null });
        const ids = (await service.findByFileId({ userId: ownerId }, ownerFileId)).map((row) => row.id);
        expect(ids).toHaveLength(2);
        expect(ids).not.toEqual(ownerChunks);
        expect(send).toHaveBeenCalledWith('document.parsed', {
          fileId: ownerFileId,
          userId: ownerId,
          chunkIds: ids,
        });

        const replay = jest.fn();
        await upload(send, replay);
        expect(replay).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(1);
      },
    );

    it.each(['processing', 'failed'])(
      'rejects stale completions if the source changed while %s',
      async (status) => {
        await stored();
        const send = jest.fn();
        await upload(send, async () => {
          await query("UPDATE ci.files SET hash = 'replacement', parse_status = $2 WHERE id = $1", [
            ownerFileId,
            status,
          ]);
        });
        expect(await current()).toMatchObject({ parseStatus: status, parsedAt: null, hash: 'replacement' });
        expect((await service.findByFileId({ userId: ownerId }, ownerFileId)).map((row) => row.id)).toEqual(
          ownerChunks,
        );
        expect(send).not.toHaveBeenCalled();
      },
    );

    it('cannot mark a replacement object failed under the same file id', async () => {
      await stored();
      const send = jest.fn();
      await upload(send, async () => {
        await query('UPDATE ci.files SET key = gen_random_uuid(), parse_status = NULL WHERE id = $1', [
          ownerFileId,
        ]);
        throw new UnparseableDocumentError('old object refused');
      });
      expect(await current()).toMatchObject({ parseStatus: null, parseError: null, parsedAt: null });
      expect(send).not.toHaveBeenCalled();
    });

    it('preserves the winning ids on a late completion and retries only the exact outstanding version', async () => {
      const original = await start();
      const saved = await service.replaceForFile(ownerId, ownerFileId, original, attempt);
      const ids = saved?.map((chunk) => chunk.id);
      expect(ids).toHaveLength(2);
      expect(await current()).toMatchObject({
        ...version,
        parseStatus: 'completed',
        parseError: 'index_queue_pending',
      });
      expect(await service.replaceForFile(ownerId, ownerFileId, [], attempt)).toBeNull();
      expect(await service.pendingIndexIds(ownerId, ownerFileId, version)).toEqual(ids);
      expect(await service.pendingIndexIds(strangerId, ownerFileId, version)).toEqual([]);
      expect(await service.pendingIndexIds(ownerId, strangerFileId, version)).toEqual([]);
      expect(await service.pendingIndexIds(ownerId, ownerFileId, { ...version, parserVersion: '2' })).toEqual(
        [],
      );
      expect(
        await service.pendingIndexIds(ownerId, ownerFileId, { ...version, parsedAt: new Date(0) }),
      ).toEqual([]);

      const send = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(['accepted']);
      await expect(retry(send)).rejects.toThrow('index_queue_failed');
      expect(await current()).toMatchObject({
        ...version,
        parseStatus: 'completed',
        parseError: 'index_queue_failed',
      });
      await retry(send);
      expect(await current()).toMatchObject({ ...version, parseStatus: 'completed', parseError: null });
      await retry(send);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledWith('document.parsed', {
        userId: ownerId,
        fileId: ownerFileId,
        chunkIds: ids,
      });
      expect(await service.pendingIndexIds(ownerId, ownerFileId, version)).toEqual([]);
      expect(await service.replaceForFile(ownerId, ownerFileId, [], attempt)).toBeNull();
      expect((await service.findByFileId({ userId: ownerId }, ownerFileId)).map((row) => row.id)).toEqual(
        ids,
      );
    });

    it('rolls completion back with a failed chunk insert and commits an empty extraction without a pending job', async () => {
      const [chunk] = await start();
      await expect(
        service.replaceForFile(ownerId, ownerFileId, [{ ...chunk, content: 'bad\u0000text' }], attempt),
      ).rejects.toThrow();
      expect(await current()).toMatchObject({ parseStatus: 'processing', parseError: null, parsedAt: null });
      expect((await service.findByFileId({ userId: ownerId }, ownerFileId)).map((row) => row.id)).toEqual(
        ownerChunks,
      );

      await service.replaceForFile(ownerId, ownerFileId, [], { ...attempt, chunkerVersion: null });
      expect(await current()).toMatchObject({
        parseStatus: 'completed',
        parseError: null,
        chunkerVersion: null,
      });
      expect(await service.pendingIndexIds(ownerId, ownerFileId, version)).toEqual([]);
    });

    it('does not clear a handoff if ids change during dispatch, or publish a mix of versions', async () => {
      const original = await start();
      const saved = await service.replaceForFile(ownerId, ownerFileId, original, attempt);
      const send = jest.fn(async () => {
        await query('UPDATE ci.file_chunks SET id = gen_random_uuid() WHERE id = $1', [saved?.[0].id]);

        return ['accepted'];
      });
      await expect(retry(send)).rejects.toThrow('index_queue_failed');
      expect(await current()).toMatchObject({ parseStatus: 'completed', parseError: 'index_queue_pending' });
      await query("UPDATE ci.file_chunks SET parser_version = '2' WHERE id = $1", [saved?.[1].id]);
      expect(await service.pendingIndexIds(ownerId, ownerFileId, version)).toEqual([]);
      await expect(retry(send)).rejects.toThrow('index_queue_failed');
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  describe('findByIds', () => {
    it("returns the caller's own chunks in reading order", async () => {
      const chunks = await service.findByIds({ userId: ownerId }, [ownerChunks[1], ownerChunks[0]]);

      expect(contents(chunks)).toStrictEqual(['lease page one', 'lease page two']);
    });

    it("returns nothing for another user's chunk ids", async () => {
      expect(await service.findByIds({ userId: strangerId }, ownerChunks)).toStrictEqual([]);
    });

    it("drops another user's ids from a mixed list and keeps the caller's", async () => {
      const chunks = await service.findByIds({ userId: strangerId }, [...ownerChunks, strangerChunk]);

      expect(contents(chunks)).toStrictEqual(['stranger notes']);
    });

    it('reads across owners for the system user, which the indexing and maintenance paths rely on', async () => {
      const chunks = await service.findByIds({ userId: SYSTEM_USER }, [...ownerChunks, strangerChunk]);

      expect(contents(chunks).sort()).toStrictEqual(['lease page one', 'lease page two', 'stranger notes']);
    });

    it('answers nothing, without asking the database, for a caller with no user id', async () => {
      const find = jest.spyOn(repository, 'find');

      expect(await service.findByIds({ userId: '' }, ownerChunks)).toStrictEqual([]);
      expect(await service.findByIds({ userId: undefined as unknown as string }, ownerChunks)).toStrictEqual(
        [],
      );
      expect(find).not.toHaveBeenCalled();
    });
  });

  describe('findByFileId', () => {
    it("returns every chunk of the caller's file in reading order", async () => {
      const chunks = await service.findByFileId({ userId: ownerId }, ownerFileId);

      expect(contents(chunks)).toStrictEqual(['lease page one', 'lease page two']);
    });

    it("reads another user's file as one with nothing parsed", async () => {
      expect(await service.findByFileId({ userId: strangerId }, ownerFileId)).toStrictEqual([]);
    });

    it('reads any file for the system user', async () => {
      const chunks = await service.findByFileId({ userId: SYSTEM_USER }, ownerFileId);

      expect(contents(chunks)).toStrictEqual(['lease page one', 'lease page two']);
    });

    it('answers nothing for a caller with no user id', async () => {
      expect(
        await service.findByFileId({ userId: undefined as unknown as string }, ownerFileId),
      ).toStrictEqual([]);
    });
  });
});
