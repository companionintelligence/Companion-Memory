import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { LoggerService } from '@ci/common/logging';
import { serves } from '@ci/common/roles';
import { BACKFILL_JOB_PRIORITY, EventService } from '@ci/domains/events';
import { FileUploadedEvent, type FileUploadedPayload } from '@ci/domains/files/events';

import { DOCUMENT_PARSING_QUEUE, ParseStatus, PPTX_MIME_TYPE } from '../types';

import { DocumentParserService } from './DocumentParserService';

/** Long enough for pg-boss and the pool to settle after a deploy, as the boot sweeps elsewhere wait. */
const BOOT_DELAY_MS = 30_000;

type Candidate = { id: string; user_id: string; content_type: string; filename: string | null };

/**
 * Reads the PowerPoint decks that were passed over before the parser could read them.
 *
 * Such a deck was marked skipped, and nothing reads it again on its own: parsing
 * starts from FileUploadedEvent, and uploading the same bytes again is
 * deduplicated without one. Each is queued for parsing only, so the upload's other
 * steps (previews, memory) do not run again. Its passages are indexed as any are.
 *
 * A deck marked failed as an unsupported type is queued too: a parser still on
 * its old version during an update answers that way, and that is not retried.
 *
 * A deck that has been read is in neither state, so there is nothing to record.
 * It runs once after each start of a worker process, 30 seconds in.
 */
@Injectable()
export class SkippedDeckBackfillService implements OnApplicationBootstrap {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly parserService: DocumentParserService,
    private readonly eventService: EventService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(SkippedDeckBackfillService.name);
  }

  onApplicationBootstrap(): void {
    // Only one process needs to: two would queue the same decks twice.
    if (!serves('worker')) {
      return;
    }

    // Logged, never thrown: this must not stop the appliance from starting.
    setTimeout(() => {
      this.backfill().catch((err) => {
        this.logger.warn('Could not queue skipped PowerPoint decks for parsing', { err });
      });
    }, BOOT_DELAY_MS);
  }

  /** Every owner's decks, or only `ownerUserIds`' when given. Resolves to how many were queued. */
  async backfill(ownerUserIds?: string[]): Promise<number> {
    const candidates = await this.dataSource.query<Candidate[]>(
      `SELECT id, user_id, content_type, filename
         FROM ci.files
        WHERE (parse_status = $1 OR (parse_status = $2 AND parse_error = 'unsupported_type'))
          AND (content_type ILIKE $3 OR filename ILIKE '%.pptx')
          AND bucket IS NOT NULL AND key IS NOT NULL AND deleted_at IS NULL
          AND ($4::uuid[] IS NULL OR user_id = ANY($4::uuid[]))`,
      [ParseStatus.SKIPPED, ParseStatus.FAILED, `${PPTX_MIME_TYPE}%`, ownerUserIds ?? null],
    );
    // The parser's own rule, so nothing is queued that it would only skip again.
    const decks = candidates.filter((deck) =>
      this.parserService.canParse(deck.content_type, deck.filename ?? deck.id),
    );

    if (decks.length > 0) {
      // Before the send: a switched-off queue drops the jobs, and says so itself.
      this.logger.log('Sending PowerPoint decks that were passed over to be parsed', { count: decks.length });
      await this.eventService.sendMany(
        DOCUMENT_PARSING_QUEUE,
        decks.map((deck) => {
          const data: FileUploadedPayload = { fileId: deck.id, userId: deck.user_id, thingCapture: false };

          return { name: FileUploadedEvent, data };
        }),
        { priority: BACKFILL_JOB_PRIORITY },
      );
    }

    return decks.length;
  }
}
