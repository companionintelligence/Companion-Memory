import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type Acknowledgement, EventListenerRegistry } from '@ci/domains/events';
import type { FileUploadedPayload } from '@ci/domains/files/events';

import { MAX_PARSE_BYTES, UnparseableDocumentError } from '../../services/DocumentExtractor';
import { DocumentParserRegistry } from '../../services/DocumentParserRegistry';
import { DocumentParserService } from '../../services/DocumentParserService';
import { MarkItDownExtractor } from '../../services/MarkItDownExtractor';
import { type ParsedDocument, ParseStatus } from '../../types';
import { DOCUMENT_PARSING_RETRY, FileDocumentParseListener } from '../FileDocumentParseListener';

function makeLogger() {
  return { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

function makeAck(): Acknowledgement {
  return { jobId: 'test-job', done: jest.fn(), fail: jest.fn(), defer: jest.fn() };
}

function makeListener(
  fileOverrides: Record<string, unknown> = {},
  realParserService?: DocumentParserService,
) {
  const queryCalls: unknown[][] = [];
  const chunkRepository = {
    manager: {
      query: jest.fn(async (_sql: string, params: unknown[]) => {
        queryCalls.push(params);

        return [[], 1];
      }),
    },
  };

  const file = {
    id: 'file-1',
    userId: 'user-1',
    bucket: 'files',
    key: 'user-1/file-1',
    hash: 'source-hash',
    size: '3',
    contentType: 'application/pdf',
    filename: 'doc.pdf',
    parseStatus: null as string | null,
    ...fileOverrides,
  };

  const fileService = {
    findById: jest.fn(async () => ({ ...file })),
    getFileContent: jest.fn(async () => new Uint8Array([1, 2, 3])),
  };

  const parsedDocument: ParsedDocument = {
    parser: { name: 'markitdown', version: '1.0.0' },
    title: 'Doc',
    language: 'en',
    sections: [{ sectionId: 's1', title: null, text: 'hello world', metadata: {} }],
    warnings: [],
  };

  const parserService = {
    canParse: jest.fn(() => true),
    parse: jest.fn(async () => parsedDocument),
  };

  const chunkDtos = [
    {
      fileId: 'file-1',
      userId: 'user-1',
      chunkIndex: 0,
      content: 'hello world',
      sectionTitle: null,
      sourceLocator: null,
      parserName: 'markitdown',
      parserVersion: '1.0.0',
      chunkerVersion: '1.2.0',
    },
  ];

  const chunkerService = {
    chunkDocument: jest.fn(() => chunkDtos),
  };

  const createdChunks = [{ id: 'chunk-1', chunkerVersion: '1.2.0' }];

  const chunkService = {
    replaceForFile: jest.fn(async (): Promise<typeof createdChunks | null> => createdChunks),
    pendingIndexIds: jest.fn(async (): Promise<string[]> => []),
  };

  const eventService = { send: jest.fn(async () => ['job-id']) };

  const logger = makeLogger();

  const listener = new FileDocumentParseListener(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    chunkRepository as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fileService as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    realParserService ?? (parserService as any),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    chunkerService as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    chunkService as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    eventService as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    logger as any,
  );

  // @OnEvent wraps the descriptor at class-definition time in an
  // autoAcknowledge try/catch (see OnEvent.ts): it calls ack.done() when the
  // wrapped promise resolves and ack.fail() when it rejects, and never lets
  // the rejection reach the caller. Calling the method with an explicit ack
  // here goes through that same wrapper — the same path pg-boss's worker
  // drives — which is what makes the rethrow-vs-swallow fix observable.
  const call = (payload: FileUploadedPayload, ack: Acknowledgement) =>
    (
      listener as unknown as {
        parseDocument: (p: FileUploadedPayload, a: Acknowledgement) => Promise<void>;
      }
    ).parseDocument(payload, ack);

  return {
    call,
    queryCalls,
    chunkRepository,
    file,
    fileService,
    parserService,
    chunkerService,
    chunkService,
    eventService,
    logger,
  };
}

describe('FileDocumentParseListener', () => {
  it('parses a document, persists chunks, and emits DocumentParsedEvent (happy path)', async () => {
    const { call, chunkService, eventService, queryCalls } = makeListener();
    const ack = makeAck();

    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, ack);

    expect(chunkService.replaceForFile).toHaveBeenCalledWith('user-1', 'file-1', expect.any(Array), {
      source: { bucket: 'files', key: 'user-1/file-1', hash: 'source-hash', size: '3' },
      parsedAt: expect.any(Date),
      parserName: 'markitdown',
      parserVersion: '1.0.0',
      chunkerVersion: '1.2.0',
    });
    expect(chunkService.replaceForFile).toHaveBeenCalledTimes(1);
    expect(eventService.send).toHaveBeenCalledWith(
      'document.parsed',
      expect.objectContaining({ fileId: 'file-1', userId: 'user-1', chunkIds: ['chunk-1'] }),
    );

    expect(queryCalls[0].slice(2)).toEqual([
      'file-1',
      'user-1',
      'files',
      'user-1/file-1',
      'source-hash',
      '3',
    ]);
    expect(queryCalls[1].slice(0, 2)).toEqual([ParseStatus.COMPLETED, null]);
    expect(queryCalls[1].slice(-3)).toEqual(['file-1', 'user-1', ['chunk-1']]);

    expect(ack.done).toHaveBeenCalledTimes(1);
    expect(ack.fail).not.toHaveBeenCalled();
  });

  /**
   * FileUploadedEvent legitimately re-fires for an existing file id on
   * hash-dedup uploads (the sibling FilePreviewGenerationListener has the
   * same guard against its own PREVIEW variant). Without this check a
   * re-upload of an already-parsed file re-parses it, deletes and
   * re-creates its chunks, and re-emits DocumentParsedEvent downstream.
   */
  it('skips re-parsing a file that already has a completed parse', async () => {
    const { call, parserService, chunkService, eventService, queryCalls, logger } = makeListener({
      parseStatus: ParseStatus.COMPLETED,
    });
    const ack = makeAck();

    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, ack);

    expect(parserService.parse).not.toHaveBeenCalled();
    expect(chunkService.replaceForFile).not.toHaveBeenCalled();
    expect(eventService.send).not.toHaveBeenCalled();
    expect(queryCalls).toHaveLength(0);
    expect(logger.log).toHaveBeenCalledWith('File already parsed, skipping', { fileId: 'file-1' });
    expect(ack.done).toHaveBeenCalledTimes(1);
  });

  it('still re-parses a file whose previous attempt failed', async () => {
    const { call, parserService, chunkService } = makeListener({ parseStatus: ParseStatus.FAILED });

    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, makeAck());

    expect(parserService.parse).toHaveBeenCalledTimes(1);
    expect(chunkService.replaceForFile).toHaveBeenCalledTimes(1);
  });

  /**
   * The bug: the catch block logged and updated parse_status to FAILED but
   * then returned normally, so originalMethod resolved and OnEvent's
   * autoAcknowledge wrapper called ack.done() even though nothing was parsed
   * — the job could never be retried or dead-lettered. Rethrowing routes it
   * to ack.fail() instead.
   */
  it('fails the job (ack.fail) on parse failure instead of silently ack.done()-ing it', async () => {
    const { call, parserService, queryCalls, logger } = makeListener();
    const ack = makeAck();
    const parseError = new Error('parser sidecar unreachable');

    parserService.parse.mockRejectedValue(parseError);

    await expect(
      call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, ack),
    ).resolves.toBeUndefined();

    const failedCall = queryCalls.find((params) => params[0] === ParseStatus.FAILED);
    expect(failedCall).toBeDefined();
    expect(failedCall?.[1]).toBe('service_error');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(parseError.message);
    expect(ack.done).not.toHaveBeenCalled();
    expect(ack.fail).toHaveBeenCalledTimes(1);
    expect(ack.fail).toHaveBeenCalledWith(new Error('service_error'));
  });

  it('bounds indexing requests and emits every chunk once for long documents', async () => {
    const { call, chunkService, eventService } = makeListener();
    const chunks = Array.from({ length: 69 }, (_, i) => ({ id: String(i), chunkerVersion: '1' }));
    chunkService.replaceForFile.mockResolvedValue(chunks);
    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, makeAck());

    expect(eventService.send).toHaveBeenCalledTimes(3);
    for (const [index, start] of [0, 32, 64].entries()) {
      expect(eventService.send).toHaveBeenNthCalledWith(
        index + 1,
        'document.parsed',
        expect.objectContaining({
          chunkIds: chunks.slice(start, start + 32).map((c) => c.id),
        }),
      );
    }
  });

  describe('restartable indexing', () => {
    const payload = { userId: 'user-1', fileId: 'file-1', thingCapture: false };
    const passages = Array.from({ length: 33 }, (_, i) => ({ id: `chunk-${i}`, chunkerVersion: '1.2.0' }));
    const ids = passages.map(({ id }) => id);
    const pending = {
      parseStatus: ParseStatus.COMPLETED,
      parseError: 'index_queue_pending',
      parsedAt: new Date('2026-11-03T10:00:00Z'),
      parserName: 'markitdown',
      parserVersion: '1.0.0',
      chunkerVersion: '1.2.0',
    };

    it('persists pending before sending and replays the same ids after an unacknowledged second batch', async () => {
      const {
        call,
        file,
        fileService,
        chunkRepository,
        chunkService,
        parserService,
        eventService,
        queryCalls,
      } = makeListener();
      const write = chunkRepository.manager.query;
      chunkService.replaceForFile.mockResolvedValue(passages);
      eventService.send.mockResolvedValueOnce(['accepted']).mockResolvedValueOnce([]);
      const first = makeAck();
      await call(payload, first);

      expect(first.fail).toHaveBeenCalledWith(new Error('index_queue_failed'));
      expect(first.done).not.toHaveBeenCalled();
      expect(queryCalls.map((params) => params.slice(0, 2))).toEqual([
        [ParseStatus.PROCESSING, null],
        [ParseStatus.COMPLETED, 'index_queue_failed'],
      ]);
      expect(chunkService.replaceForFile.mock.invocationCallOrder[0]).toBeLessThan(
        eventService.send.mock.invocationCallOrder[0],
      );
      const [, , , , parsedAt, parserName, parserVersion, chunkerVersion] = queryCalls[1];
      Object.assign(file, {
        parseStatus: ParseStatus.COMPLETED,
        parseError: 'index_queue_failed',
        parsedAt,
        parserName,
        parserVersion,
        chunkerVersion,
      });
      chunkService.pendingIndexIds.mockResolvedValueOnce(ids);
      const retry = makeAck();
      await call(payload, retry);

      expect(retry.done).toHaveBeenCalledTimes(1);
      expect(retry.fail).not.toHaveBeenCalled();
      expect(fileService.getFileContent).toHaveBeenCalledTimes(1);
      expect(parserService.parse).toHaveBeenCalledTimes(1);
      expect(chunkService.replaceForFile).toHaveBeenCalledTimes(1);
      expect(eventService.send).toHaveBeenCalledTimes(4);
      expect(eventService.send.mock.calls.slice(2)).toEqual(eventService.send.mock.calls.slice(0, 2));
      expect(eventService.send).toHaveBeenNthCalledWith(4, 'document.parsed', {
        fileId: 'file-1',
        userId: 'user-1',
        chunkIds: ['chunk-32'],
      });
      expect(queryCalls.at(-1)?.slice(0, 2)).toEqual([ParseStatus.COMPLETED, null]);
      expect(write.mock.invocationCallOrder[2]).toBeGreaterThan(
        eventService.send.mock.invocationCallOrder[3],
      );
    });

    it('recovers from a crash using only owner-scoped chunk ids and guards the completion against stale writes', async () => {
      const { call, fileService, parserService, chunkService, eventService, chunkRepository } = makeListener({
        ...pending,
        bucket: null,
        key: null,
      });
      chunkService.pendingIndexIds.mockResolvedValueOnce(ids);
      const ack = makeAck();
      await call(payload, ack);

      expect(ack.done).toHaveBeenCalledTimes(1);
      expect(chunkService.pendingIndexIds).toHaveBeenCalledWith('user-1', 'file-1', {
        parsedAt: pending.parsedAt,
        parserName: pending.parserName,
        parserVersion: pending.parserVersion,
        chunkerVersion: pending.chunkerVersion,
      });
      expect(eventService.send).toHaveBeenCalledTimes(2);
      expect(fileService.getFileContent).not.toHaveBeenCalled();
      expect(parserService.canParse).not.toHaveBeenCalled();
      expect(chunkService.replaceForFile).not.toHaveBeenCalled();
      expect(chunkRepository.manager.query).toHaveBeenCalledTimes(1);
      const [sql, params] = chunkRepository.manager.query.mock.calls[0];
      expect(sql.replace(/\s+/g, ' ')).toContain(
        'SET parse_error = $2 WHERE parse_status = $1 AND parse_error IN ($3, $4) ' +
          'AND parsed_at IS NOT DISTINCT FROM $5 AND parser_name IS NOT DISTINCT FROM $6 ' +
          'AND parser_version IS NOT DISTINCT FROM $7 AND chunker_version IS NOT DISTINCT FROM $8 ' +
          'AND id = $9 AND user_id = $10 AND deleted_at IS NULL',
      );
      expect(params).toEqual([
        ParseStatus.COMPLETED,
        null,
        'index_queue_pending',
        'index_queue_failed',
        pending.parsedAt,
        pending.parserName,
        pending.parserVersion,
        pending.chunkerVersion,
        'file-1',
        'user-1',
        ids,
      ]);
    });

    it('keeps both a transient id lookup failure and a marker write failure retryable and private', async () => {
      const { call, fileService, chunkService, chunkRepository, logger, eventService } =
        makeListener(pending);
      const sensitive = 'private chunk or document';
      chunkService.pendingIndexIds.mockRejectedValueOnce(new Error(sensitive)).mockResolvedValueOnce(ids);
      chunkRepository.manager.query.mockRejectedValueOnce(new Error(sensitive));
      const first = makeAck();
      await call(payload, first);

      expect(first.fail).toHaveBeenCalledWith(new Error('index_queue_failed'));
      expect(first.done).not.toHaveBeenCalled();
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(sensitive);
      expect(eventService.send).not.toHaveBeenCalled();
      const retry = makeAck();
      await call(payload, retry);

      expect(retry.done).toHaveBeenCalledTimes(1);
      expect(eventService.send).toHaveBeenCalledTimes(2);
      expect(fileService.getFileContent).not.toHaveBeenCalled();
    });

    it('fails safely if the final acknowledgement cannot be persisted', async () => {
      const { call, chunkService, chunkRepository, logger } = makeListener(pending);
      chunkService.pendingIndexIds.mockResolvedValueOnce(ids);
      chunkRepository.manager.query.mockRejectedValueOnce(new Error('private document'));
      const ack = makeAck();
      await call(payload, ack);

      expect(ack.fail).toHaveBeenCalledWith(new Error('index_queue_failed'));
      expect(ack.done).not.toHaveBeenCalled();
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private document');
      const [[clearSql, clear], [failSql, failed]] = chunkRepository.manager.query.mock.calls;
      expect(failSql).toEqual(clearSql);
      expect(failed).toEqual([ParseStatus.COMPLETED, 'index_queue_failed', ...clear.slice(2)]);
    });

    it('does not mark an empty extraction pending or publish empty batches', async () => {
      const { call, chunkService, eventService, queryCalls } = makeListener();
      chunkService.replaceForFile.mockResolvedValueOnce([]);
      const ack = makeAck();
      await call(payload, ack);

      expect(ack.done).toHaveBeenCalledTimes(1);
      expect(eventService.send).not.toHaveBeenCalled();
      expect(queryCalls.map((params) => params.slice(0, 2))).toEqual([[ParseStatus.PROCESSING, null]]);
    });

    it.each([{ userId: 'other' }, { id: 'other' }, { deletedAt: new Date() }])(
      'rejects an out-of-scope retry before reading any ids (%j)',
      async (overrides) => {
        const { call, chunkService, chunkRepository, eventService } = makeListener({
          ...pending,
          ...overrides,
        });
        await call(payload, makeAck());

        expect(chunkService.pendingIndexIds).not.toHaveBeenCalled();
        expect(chunkRepository.manager.query).not.toHaveBeenCalled();
        expect(eventService.send).not.toHaveBeenCalled();
      },
    );

    it('never acknowledges a pending handoff with missing or mismatched ids as successful', async () => {
      const { call, eventService, chunkService } = makeListener(pending);
      const ack = makeAck();
      await call(payload, ack);

      expect(chunkService.pendingIndexIds).toHaveBeenCalledTimes(1);
      expect(eventService.send).not.toHaveBeenCalled();
      expect(ack.fail).toHaveBeenCalledWith(new Error('index_queue_failed'));
      expect(ack.done).not.toHaveBeenCalled();
    });

    it('does not publish or change a completion won by a concurrent worker', async () => {
      const { call, chunkService, eventService, queryCalls } = makeListener();
      chunkService.replaceForFile.mockResolvedValueOnce(null);
      const ack = makeAck();
      await call(payload, ack);

      expect(ack.done).toHaveBeenCalledTimes(1);
      expect(eventService.send).not.toHaveBeenCalled();
      expect(queryCalls).toHaveLength(1);
    });

    it('skips a stale parse when another worker has completed since lookup', async () => {
      const { call, chunkRepository, fileService, eventService } = makeListener();
      chunkRepository.manager.query.mockResolvedValueOnce([[], 0]);
      await call(payload, makeAck());

      expect(chunkRepository.manager.query.mock.calls[0][0]).toContain(
        "parse_status IS DISTINCT FROM 'completed'",
      );
      expect(fileService.getFileContent).not.toHaveBeenCalled();
      expect(eventService.send).not.toHaveBeenCalled();
    });
  });

  it('fails the job when persisting chunks fails', async () => {
    const { call, chunkService } = makeListener();
    const ack = makeAck();
    const writeError = new Error('DB write failed');

    chunkService.replaceForFile.mockRejectedValue(writeError);

    await expect(
      call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, ack),
    ).resolves.toBeUndefined();

    expect(ack.done).not.toHaveBeenCalled();
    expect(ack.fail).toHaveBeenCalledWith(new Error('storage_failed'));
  });

  it('records a file the parser refused and does not retry it', async () => {
    const { call, parserService, queryCalls } = makeListener();
    const ack = makeAck();

    parserService.parse.mockRejectedValue(
      new UnparseableDocumentError(
        'Parser service returned 413: Refusing to extract: archive inflates 1000x',
      ),
    );

    await expect(
      call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, ack),
    ).resolves.toBeUndefined();

    const failedCall = queryCalls.find((params) => params[0] === ParseStatus.FAILED);
    expect(failedCall?.[1]).toBe('archive_limit');
    // Done, not failed: pg-boss would otherwise send the same bytes three more times.
    expect(ack.fail).not.toHaveBeenCalled();
    expect(ack.done).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['read_failed', 'read'],
    ['index_queue_failed', 'enqueue'],
  ])('uses bounded %s in storage, logs and retry errors', async (reason, stage) => {
    const { call, fileService, eventService, queryCalls, logger } = makeListener();
    const ack = makeAck();
    const sensitive = 'private document or link';
    const target = stage === 'read' ? fileService.getFileContent : eventService.send;
    target.mockRejectedValue(new Error(sensitive));

    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, ack);

    expect(queryCalls.at(-1)?.slice(0, 2)).toEqual([
      stage === 'read' ? ParseStatus.FAILED : ParseStatus.COMPLETED,
      reason,
    ]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(sensitive);
    expect(ack.fail).toHaveBeenCalledWith(new Error(reason));
    expect(ack.done).not.toHaveBeenCalled();
  });

  it('refuses a file over the parser limit without downloading it', async () => {
    // A bigint column, so the size arrives as a string.
    const { call, fileService, parserService, queryCalls } = makeListener({
      size: String(MAX_PARSE_BYTES + 1),
    });
    const ack = makeAck();

    await expect(
      call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, ack),
    ).resolves.toBeUndefined();

    expect(fileService.getFileContent).not.toHaveBeenCalled();
    expect(parserService.parse).not.toHaveBeenCalled();
    expect(queryCalls.find((params) => params[0] === ParseStatus.FAILED)?.[1]).toMatch(/at most/);
    expect(ack.fail).not.toHaveBeenCalled();
  });

  it('still parses a file at the parser limit', async () => {
    const { call, fileService } = makeListener({ size: MAX_PARSE_BYTES });

    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, makeAck());

    expect(fileService.getFileContent).toHaveBeenCalledTimes(1);
  });

  it("keeps the limit equal to the parser sidecar's own", () => {
    const worker = readFileSync(
      path.resolve(__dirname, '../../../../../../summary/src/ci/summary/parser_worker.py'),
      'utf8',
    );
    const factors = /^MAX_UPLOAD_BYTES = ([\d* ]+)$/m.exec(worker)?.[1].split('*').map(Number);

    expect(factors?.reduce((product, factor) => product * factor, 1)).toBe(MAX_PARSE_BYTES);
  });
});

// The listener with the real parser chain behind it, so a type no extractor takes shows up as `skipped`.
describe('PowerPoint files', () => {
  const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
  });

  function parserChain(): DocumentParserService {
    const logger = makeLogger() as never;

    return new DocumentParserService(
      new DocumentParserRegistry([new MarkItDownExtractor(logger)], logger),
      logger,
    );
  }

  it.each([
    // What a browser sends with an upload, and what a cloud import derives from the file name.
    [PPTX, 'deck.pptx'],
    // A client or source that does not know the type.
    ['application/octet-stream', 'Q3 REVIEW.PPTX'],
  ])('sends a %s file named %s to the parser', async (contentType, filename) => {
    const fetchMock = jest.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(
          JSON.stringify({ parser: { name: 'markitdown', version: '1' }, sections: [], warnings: [] }),
        ),
    );
    global.fetch = fetchMock;
    const { call, queryCalls, chunkService } = makeListener({ contentType, filename }, parserChain());

    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, makeAck());

    expect(queryCalls[0][0]).toBe(ParseStatus.PROCESSING);
    const form = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(form.get('mime_type')).toBe(PPTX);
    expect(chunkService.replaceForFile).toHaveBeenCalled();
  });

  it('skips a pre-2007 .ppt, which nothing here can read', async () => {
    global.fetch = jest.fn();
    const { call, queryCalls } = makeListener(
      { contentType: 'application/vnd.ms-powerpoint', filename: 'old.ppt' },
      parserChain(),
    );

    await call({ userId: 'user-1', fileId: 'file-1', thingCapture: false }, makeAck());

    expect(queryCalls[0][0]).toBe(ParseStatus.SKIPPED);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('document-parsing queue retries', () => {
  it('declares its own retry policy on the queue', () => {
    expect(EventListenerRegistry.getQueueOptions('document-parsing')).toEqual(DOCUMENT_PARSING_RETRY);
  });

  it('keeps retrying for longer than a parser restart, even at the shortest backoff', () => {
    // pg-boss waits at least `retryDelay * 2^(n-1)` seconds before retry n. The
    // queue default (3 retries, 10 s) ran out after about 70 s at the least and
    // two minutes in practice, which a summary-service update outlasted.
    const { retryLimit, retryDelay } = DOCUMENT_PARSING_RETRY;
    const shortestSeconds = Array.from({ length: retryLimit }, (_, n) => retryDelay * 2 ** n).reduce(
      (sum, wait) => sum + wait,
      0,
    );

    expect(shortestSeconds).toBeGreaterThanOrEqual(15 * 60);
  });
});
