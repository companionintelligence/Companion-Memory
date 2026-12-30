import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { toServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { storedFailureReason } from '@ci/common/sidecar/parserFailure';
import { OnEvent, EventService, type QueueOptions } from '@ci/domains/events';
import { type File, FileService } from '@ci/domains/files';
import { FileUploadedEvent, type FileUploadedPayload } from '@ci/domains/files/events';

import { FileChunkEntity } from '../entities/FileChunkEntity';
import { DocumentParsedEvent } from '../events';
import { databaseText, DocumentChunkerService } from '../services/DocumentChunkerService';
import {
  DocumentChunkService,
  INDEX_FAILED,
  INDEX_PENDING,
  type ParseCompletion,
} from '../services/DocumentChunkService';
import { MAX_PARSE_BYTES, UnparseableDocumentError } from '../services/DocumentExtractor';
import { DocumentParserService } from '../services/DocumentParserService';
import { DOCUMENT_PARSING_QUEUE, ParseStatus } from '../types';

/**
 * The document-parsing queue's retries: long enough to outlast a parser restart.
 *
 * Every queue's default is 3 retries 10 s apart with backoff, so a job used its
 * last retry about two minutes after the first failure. A document uploaded
 * while the summary service (the parser) was stopped for an update or caught in
 * a crash loop failed for good 15 s before the service came back. Nothing
 * parses it again on its own. pg-boss waits between `retryDelay * 2^(n-1)` and
 * `retryDelay * 2^n` seconds before retry `n`, so these five retries 30 s apart
 * span about 15 to 30 minutes. That holds only while the queue keeps the
 * `retryBackoff: true` every queue gets from PGBossEventService's
 * QUEUE_RETRY_POLICY; without it they span two and a half minutes.
 *
 * A file the parser refuses outright (UnparseableDocumentError) is not retried
 * at all. Every other failure is, including ones that waiting won't clear (an
 * object missing from storage, a sidecar token mismatch). Those now take half
 * an hour to reach the dead-letter queue instead of two minutes.
 */
export const DOCUMENT_PARSING_RETRY = { retryLimit: 5, retryDelay: 30 } as const satisfies QueueOptions;

const CHUNKS_PER_EVENT = 32;

type CompletedParse = Pick<
  File,
  'id' | 'userId' | 'parsedAt' | 'parserName' | 'parserVersion' | 'chunkerVersion'
>;

@Injectable()
export class FileDocumentParseListener {
  constructor(
    @InjectRepository(FileChunkEntity)
    private readonly chunkRepository: Repository<FileChunkEntity>,
    private readonly fileService: FileService,
    private readonly parserService: DocumentParserService,
    private readonly chunkerService: DocumentChunkerService,
    private readonly chunkService: DocumentChunkService,
    private readonly eventService: EventService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(FileDocumentParseListener.name);
  }

  @OnEvent(FileUploadedEvent, { queue: DOCUMENT_PARSING_QUEUE, queueOptions: DOCUMENT_PARSING_RETRY })
  async parseDocument(payload: FileUploadedPayload) {
    if (!payload.userId || !payload.fileId) {
      return;
    }

    const context = toServiceContext({ userId: payload.userId });

    const file = await this.fileService.findById(context, payload.fileId);

    if (
      file == null ||
      file.id !== payload.fileId ||
      file.userId !== context.userId ||
      file.deletedAt != null
    ) {
      this.logger.warn('File not found, skipping document parse', {
        fileId: payload.fileId,
      });

      return;
    }

    if (file.parseStatus === ParseStatus.COMPLETED) {
      if (file.parseError === INDEX_PENDING || file.parseError === INDEX_FAILED) {
        await this.enqueueIndexing(file);

        return;
      }

      this.logger.log('File already parsed, skipping', {
        fileId: file.id,
      });

      return;
    }

    if (!this.parserService.canParse(file.contentType, file.filename ?? file.id)) {
      this.logger.log('MIME type not parseable, skipping', {
        fileId: file.id,
        contentType: file.contentType,
      });

      await this.updateParseStatus(file, ParseStatus.SKIPPED);

      return;
    }

    if (file.bucket == null || file.key == null) {
      this.logger.log('File has no object storage reference, skipping', {
        fileId: file.id,
      });

      await this.updateParseStatus(file, ParseStatus.SKIPPED);

      return;
    }

    // `size` is a bigint column, so it can arrive as a string.
    const size = file.size == null ? null : Number(file.size);

    if (size !== null && size > MAX_PARSE_BYTES) {
      // getFileContent holds the whole object in memory, and the parser would
      // refuse it anyway: answer now, without downloading gigabytes to do it.
      const parseError = `File is ${size} bytes; the parser reads at most ${MAX_PARSE_BYTES}`;

      this.logger.log('File too large to parse, skipping', { fileId: file.id, bytes: size });
      await this.updateParseStatus(file, ParseStatus.FAILED, parseError);

      return;
    }

    if (!(await this.updateParseStatus(file, ParseStatus.PROCESSING))) {
      return;
    }

    let completed: CompletedParse;
    let chunkIds: string[];
    let failure = 'read_failed';
    try {
      const fileBytes = await this.fileService.getFileContent(context, file.key);

      this.logger.log('Calling parser service', {
        fileId: file.id,
        contentType: file.contentType,
        bytes: fileBytes.length,
      });

      failure = 'service_error';
      const parsed = await this.parserService.parse(fileBytes, file.contentType, file.filename ?? file.id);

      if (parsed.warnings.length > 0) {
        this.logger.log('Parser warnings', { fileId: file.id, warningCount: parsed.warnings.length });
      }

      const chunkDtos = this.chunkerService.chunkDocument(file.id, file.userId, parsed);

      this.logger.log('Generated chunks', { fileId: file.id, count: chunkDtos.length });

      failure = 'storage_failed';
      const metadata: ParseCompletion = {
        parsedAt: new Date(),
        parserName: databaseText(parsed.parser.name),
        parserVersion: databaseText(parsed.parser.version),
        chunkerVersion: chunkDtos[0]?.chunkerVersion ?? null,
      };
      const { bucket, key, hash, size: storedSize } = file;
      const chunks = await this.chunkService.replaceForFile(file.userId, file.id, chunkDtos, {
        ...metadata,
        source: { bucket, key, hash, size: storedSize },
      });
      if (chunks == null) {
        // A sibling completed or the stored source changed during extraction.
        return;
      }

      completed = { id: file.id, userId: context.userId, ...metadata };
      chunkIds = chunks.map((chunk) => chunk.id);
    } catch (err) {
      // Parser, storage and DB errors may contain document text. Keep
      // retries intact while bounding diagnostics in the DB, logs and queue.
      const reason =
        failure === 'service_error' && err instanceof Error ? storedFailureReason(err.message) : 'failed';
      const message = reason === 'failed' ? failure : reason;

      this.logger.warn('Document parse failed', {
        fileId: file.id,
        error: message,
      });

      await this.updateParseStatus(file, ParseStatus.FAILED, message);

      // The parser refused this file (too large, an archive bomb, out of time
      // or memory). Retrying would send the same bytes back for the same
      // answer on every retry in DOCUMENT_PARSING_RETRY, half an hour of them;
      // the failure is recorded on the file.
      if (err instanceof UnparseableDocumentError) {
        return;
      }

      // Rethrow so the OnEvent wrapper's ack.fail() fires — swallowing here
      // would ack.done() the job and lose pg-boss retry/dead-letter for what
      // may be a transient failure (object storage, parser sidecar, DB write).
      // eslint-disable-next-line preserve-caught-error -- the cause can leak document contents in job output
      throw new Error(message);
    }

    // Extraction succeeded. A queue outage must never turn it into a failed
    // parse, which would replace these chunk ids on the next delivery.
    if (chunkIds.length) {
      await this.enqueueIndexing(completed, chunkIds);
    }

    this.logger.log('Document parse complete', { fileId: file.id, chunks: chunkIds.length });
  }

  /**
   * At-least-once delivery. A retry replays all batches, even if pg-boss
   * accepted some before the interruption. The indexer upserts by chunk id.
   */
  private async enqueueIndexing(file: CompletedParse, chunkIds?: string[]): Promise<void> {
    let ids = chunkIds;
    try {
      if (ids == null) {
        const { parsedAt, parserName, parserVersion, chunkerVersion } = file;
        if (parsedAt == null || parserName == null || parserVersion == null || chunkerVersion == null) {
          throw new Error(INDEX_FAILED);
        }

        ids = await this.chunkService.pendingIndexIds(file.userId, file.id, {
          parsedAt,
          parserName,
          parserVersion,
          chunkerVersion,
        });
        // Only a nonempty extraction gets an outstanding marker. Missing or
        // mismatched rows must never be acknowledged as a successful handoff.
        if (!ids.length) {
          throw new Error(INDEX_FAILED);
        }
      }

      for (let offset = 0; offset < ids.length; offset += CHUNKS_PER_EVENT) {
        const jobs = await this.eventService.send(DocumentParsedEvent, {
          fileId: file.id,
          userId: file.userId,
          chunkIds: ids.slice(offset, offset + CHUNKS_PER_EVENT),
        });
        if (!jobs.length) {
          throw new Error(INDEX_FAILED);
        }
      }

      await this.updateIndexMarker(file, null, ids);
    } catch {
      // A failed marker write leaves the previous marker retryable. Neither
      // the original error nor a database exception belongs in the job log.
      await this.updateIndexMarker(file, INDEX_FAILED, ids).catch(() => undefined);
      this.logger.warn('Document indexing handoff failed', { fileId: file.id, error: INDEX_FAILED });
      throw new Error(INDEX_FAILED);
    }
  }

  /** A late retry cannot reopen a settled handoff or settle a newer parse. */
  private async updateIndexMarker(file: CompletedParse, marker: typeof INDEX_FAILED | null, ids?: string[]) {
    const [, affected] = await this.chunkRepository.manager.query<[unknown[], number]>(
      `UPDATE ci.files
          SET parse_error = $2
        WHERE parse_status = $1 AND parse_error IN ($3, $4)
          AND parsed_at IS NOT DISTINCT FROM $5
          AND parser_name IS NOT DISTINCT FROM $6
          AND parser_version IS NOT DISTINCT FROM $7
          AND chunker_version IS NOT DISTINCT FROM $8
          AND id = $9 AND user_id = $10 AND deleted_at IS NULL
          AND ($11::uuid[] IS NULL OR $11::uuid[] = ARRAY(
            SELECT c.id FROM ci.file_chunks c
             WHERE c.file_id = $9 AND c.user_id = $10 ORDER BY c.chunk_index, c.id
          ))`,
      [
        ParseStatus.COMPLETED,
        marker,
        INDEX_PENDING,
        INDEX_FAILED,
        file.parsedAt,
        file.parserName,
        file.parserVersion,
        file.chunkerVersion,
        file.id,
        file.userId,
        ids ?? null,
      ],
    );
    if (marker == null && affected !== 1) {
      // An old job cannot acknowledge a handoff whose ids changed in flight.
      throw new Error(INDEX_FAILED);
    }
  }

  private async updateParseStatus(
    file: File,
    status: ParseStatus.PROCESSING | ParseStatus.SKIPPED | ParseStatus.FAILED,
    parseError?: string,
  ): Promise<boolean> {
    const [, affected] = await this.chunkRepository.manager.query<[unknown[], number]>(
      `UPDATE ci.files
         SET parse_status = $1, parse_error = $2,
             parsed_at = NULL, parser_name = NULL, parser_version = NULL, chunker_version = NULL
       WHERE id = $3 AND user_id = $4 AND deleted_at IS NULL
         AND parse_status IS DISTINCT FROM 'completed'
         AND (bucket, key, hash, size) IS NOT DISTINCT FROM ($5::text, $6::uuid, $7::text, $8::bigint)`,
      [
        status,
        parseError == null ? null : databaseText(parseError),
        file.id,
        file.userId,
        file.bucket,
        file.key,
        file.hash,
        file.size,
      ],
    );

    return affected === 1;
  }
}
