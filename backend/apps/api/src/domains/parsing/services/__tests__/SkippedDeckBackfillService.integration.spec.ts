import { randomUUID } from 'node:crypto';

import { DataSource, type QueryRunner, type Repository } from 'typeorm';

import { BACKFILL_JOB_PRIORITY } from '@ci/domains/events';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { FileChunkEntity } from '../../entities/FileChunkEntity';
import { ParsingModule } from '../../index';
import { FileDocumentParseListener } from '../../listeners/FileDocumentParseListener';
import { DocumentChunkerService } from '../DocumentChunkerService';
import { DocumentChunkService } from '../DocumentChunkService';
import { DocumentParserRegistry } from '../DocumentParserRegistry';
import { DocumentParserService } from '../DocumentParserService';
import { MarkItDownExtractor } from '../MarkItDownExtractor';
import { SkippedDeckBackfillService } from '../SkippedDeckBackfillService';

/**
 * Which files the backfill reads again is one SQL statement, so it runs here
 * against real Postgres, and each queued job goes through the real parse
 * listener. Only the queue, object storage and the parser's HTTP answer are
 * stand-ins.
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
  console.warn(`[parsing/SkippedDeckBackfillService.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const logger = { setContext: () => undefined, log: () => undefined, warn: () => undefined } as never;

type Stored = {
  contentType?: string;
  status?: string | null;
  error?: string | null;
  hasBytes?: boolean;
  deleted?: boolean;
};

describe('SkippedDeckBackfillService at start-up', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('is part of the parsing module, so a start reaches it', () => {
    expect(Reflect.getMetadata('providers', ParsingModule)).toContain(SkippedDeckBackfillService);
  });

  it('runs once, 30 seconds after a worker starts', () => {
    jest.useFakeTimers();
    const service = new SkippedDeckBackfillService({} as never, {} as never, {} as never, logger);
    const run = jest.spyOn(service, 'backfill').mockResolvedValue(0);

    service.onApplicationBootstrap();
    jest.advanceTimersByTime(29_999);
    expect(run).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describeWithDb(`SkippedDeckBackfillService (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let runner: QueryRunner;
  let repository: Repository<FileChunkEntity>;
  let parser: DocumentParserService;
  let backfill: SkippedDeckBackfillService;
  let sendMany: jest.Mock;
  let ownerId: string;

  const realFetch = global.fetch;
  const query = (sql: string, params?: unknown[]) => runner.query(sql, params);

  const insertFile = async (filename: string, stored: Stored = {}): Promise<string> => {
    const { contentType = PPTX, status = 'skipped', error = null, hasBytes = true, deleted = false } = stored;
    const id = randomUUID();

    await query(
      `INSERT INTO ci.files
         (id, content_type, variant, user_id, external_id, filename, bucket, key, hash, size,
          parse_status, parse_error, deleted_at)
       VALUES ($1::uuid, $2, 'ORIGINAL', $3::uuid, $4, $5,
               CASE WHEN $6::boolean THEN 'files' END,
               CASE WHEN $6::boolean THEN gen_random_uuid() END,
               $10, 3, $7, $8, CASE WHEN $9::boolean THEN now() END)`,
      [id, contentType, ownerId, `ext-${id}`, filename, hasBytes, status, error, deleted, `hash-${id}`],
    );

    return id;
  };

  const file = async (id: string) => {
    const [row] = await query(
      `SELECT id, user_id AS "userId", bucket, key, hash, size, content_type AS "contentType", filename,
              parse_status AS "parseStatus", parse_error AS "parseError", deleted_at AS "deletedAt"
         FROM ci.files WHERE id = $1`,
      [id],
    );

    return row;
  };

  const queued = (): string[] =>
    sendMany.mock.calls.flatMap(([, events]) =>
      (events as Array<{ data: { fileId: string } }>).map((event) => event.data.fileId),
    );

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
    schemaLock = await acquireSchemaWriteLock(dataSource, 'parsing/SkippedDeckBackfillService');
  });

  afterAll(async () => {
    await schemaLock?.release();
    await dataSource?.destroy();
  });

  beforeEach(async () => {
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();

    ownerId = await createSyntheticTestUser(query, 'DeckBackfill-owner');
    repository = runner.manager.getRepository(FileChunkEntity);
    parser = new DocumentParserService(
      new DocumentParserRegistry([new MarkItDownExtractor(logger)], logger),
      logger,
    );
    sendMany = jest.fn().mockResolvedValue(undefined);
    backfill = new SkippedDeckBackfillService(
      { query } as unknown as DataSource,
      parser,
      { sendMany } as never,
      logger,
    );
  });

  afterEach(async () => {
    global.fetch = realFetch;
    await runner.rollbackTransaction();
    await runner.release();
  });

  it('gets the slide text of a deck that was skipped indexed', async () => {
    const deck = await insertFile('Q3 review.pptx');

    global.fetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            parser: { name: 'markitdown', version: '1' },
            title: null,
            language: null,
            warnings: [],
            sections: [{ sectionId: 's1', title: 'Slide 1: Harvest', text: 'Fill the jars', metadata: {} }],
          }),
        ),
    );

    expect(await backfill.backfill([ownerId])).toBe(1);

    const send = jest.fn().mockResolvedValue(['accepted']);
    const listener = new FileDocumentParseListener(
      repository,
      {
        findById: async (_context: unknown, id: string) => file(id),
        getFileContent: async () => new Uint8Array([1, 2, 3]),
      } as never,
      parser,
      new DocumentChunkerService(),
      new DocumentChunkService(repository, logger),
      { send } as never,
      logger,
    );
    const [[, jobs]] = sendMany.mock.calls;
    await listener.parseDocument(jobs[0].data);

    expect(await file(deck)).toMatchObject({ parseStatus: 'completed', parseError: null });
    expect(
      await query('SELECT section_title, content FROM ci.file_chunks WHERE file_id = $1', [deck]),
    ).toEqual([{ section_title: 'Slide 1: Harvest', content: 'Fill the jars' }]);
    expect(send).toHaveBeenCalledWith('document.parsed', expect.objectContaining({ fileId: deck }));
  });

  it('queues the decks that were passed over, onto the parsing queue only', async () => {
    const skipped = await insertFile('skipped.pptx');
    const untyped = await insertFile('No Type.PPTX', { contentType: 'application/octet-stream' });
    // A parser still on the old version answers 415, which is not retried.
    const refused = await insertFile('during-update.pptx', { status: 'failed', error: 'unsupported_type' });

    await insertFile('read.pptx', { status: 'completed' });
    await insertFile('broken.pptx', { status: 'failed', error: 'conversion_failed' });
    await insertFile('old.ppt', { contentType: 'application/vnd.ms-powerpoint' });
    await insertFile('photo.jpg', { contentType: 'image/jpeg' });
    // Named like a deck, sent as something else: the parser would only skip it again.
    await insertFile('archive.pptx', { contentType: 'application/zip' });
    await insertFile('pointer.pptx', { hasBytes: false });
    await insertFile('binned.pptx', { deleted: true });

    expect(await backfill.backfill([ownerId])).toBe(3);

    expect(queued().sort()).toEqual([skipped, untyped, refused].sort());
    expect(sendMany).toHaveBeenCalledTimes(1);
    expect(sendMany).toHaveBeenCalledWith(
      'document-parsing',
      expect.arrayContaining([
        { name: 'file.uploaded', data: { fileId: skipped, userId: ownerId, thingCapture: false } },
      ]),
      { priority: BACKFILL_JOB_PRIORITY },
    );
  });

  it('queues nothing when there is no deck to read', async () => {
    await insertFile('read.pptx', { status: 'completed' });

    expect(await backfill.backfill([ownerId])).toBe(0);

    expect(sendMany).not.toHaveBeenCalled();
  });
});
