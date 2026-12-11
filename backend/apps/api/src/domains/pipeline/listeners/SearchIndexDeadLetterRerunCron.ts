import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { EmbeddingGenerationService } from '@ci/common/embeddings';
import { LoggerService } from '@ci/common/logging';
import { Cron } from '@ci/common/schedule';
// The leaves, not the search-ingress barrel, which loads every listener.
import { SEARCH_INDEX_QUEUE } from '@ci/domains/search-ingress/constants';
import { searchIndexRecordIsLive } from '@ci/domains/search-ingress/deadLetterRecords';

import { SEARCH_INDEX_RERUN_BATCH, SEARCH_INDEX_RERUN_CRON, SEARCH_INDEX_RERUN_LIMIT } from '../constants';
import { PipelineRunService } from '../services/PipelineRunService';

/** What one pass found and did. */
export interface SearchIndexRerunOutcome {
  /** Letters that met every condition except, possibly, the model. */
  due: number;

  /** Whether the embedding model answered. `null` when nothing was due, so it was not asked. */
  modelAnswered: boolean | null;

  /** Letters sent back to the search-index queue. */
  rerun: number;

  /** Letters whose send failed; their claim is released and a later pass tries them again. */
  failed: number;

  /**
   * Letters claimed after a send had failed. The pass stops at that failure
   * and releases them unsent, for a later pass.
   */
  notSent: number;
}

/**
 * Sends search-index dead letters back to the queue once the embedding model
 * answers again.
 *
 * Indexing a record embeds its text. The embedding model is the part that
 * goes away: Ollama restarting, a model reloading, a machine asleep. The
 * search-index queue retries for about an hour (`SEARCH_INDEX_QUEUE_OPTIONS`),
 * so a letter there means the model was gone for longer than that. Until this
 * existed nothing sent those letters again. The records stayed out of
 * search with nothing on screen to say why. Indexing is safe to repeat: the
 * listeners upsert and skip a record whose text has not changed.
 *
 * Each pass:
 *
 *  1. Picks up to {@link SEARCH_INDEX_RERUN_BATCH} letters, oldest first, that
 *     failed on the search-index queue, have not been replayed, came from work
 *     replayed fewer than {@link SEARCH_INDEX_RERUN_LIMIT} times and whose
 *     record and account still exist (`searchIndexRecordIsLive`). Letters from
 *     every other queue are never looked at.
 *  2. If there are none it stops there, without calling the model.
 *  3. Asks the embedder to embed one short text
 *     (`EmbeddingGenerationService.checkEmbedder`). No answer, no rerun; the
 *     next pass asks again.
 *  4. Replays the letters through `PipelineRunService.replayDeadLettersForAppliance`,
 *     the same claim and emit as the Jobs page's Replay, so each letter is
 *     stamped `replayed_at` and its work goes back to the queue it failed on.
 *     The first letter that cannot be sent ends the pass. The rest are
 *     released for a later one rather than each failing the same way.
 *
 * A rerun that fails again comes back, an hour or so later, as a new letter
 * whose `replay_count` is one higher (`DeadLetterReaperListener.reap` reads
 * the replay's singleton key). At the limit a letter stays a dead letter,
 * listed on the Jobs page as before, until someone replays it by hand.
 */
@Injectable()
export class SearchIndexDeadLetterRerunCron {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly pipelineRunService: PipelineRunService,
    private readonly embeddingGenerationService: EmbeddingGenerationService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(SearchIndexDeadLetterRerunCron.name);
  }

  // `exclusive`: a pass that waits on a slow model must not have the next tick
  // pick the same letters before it has claimed them.
  @Cron(SEARCH_INDEX_RERUN_CRON, { name: 'SearchIndexDeadLetterRerunCron.rerunOnSchedule', exclusive: true })
  async rerunOnSchedule(): Promise<void> {
    // Nothing awaits a @Cron method. A failed pass leaves every letter where it
    // was. The next tick tries again.
    try {
      await this.rerun();
    } catch (err: unknown) {
      this.logger.error(
        'Rerunning search-index dead letters failed; will try again on the next tick',
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }

  /** One pass. Public so a test can run it without the schedule. */
  async rerun(batch: number = SEARCH_INDEX_RERUN_BATCH): Promise<SearchIndexRerunOutcome> {
    const due = await this.dueLetters(batch);

    if (due.length === 0) {
      return { due: 0, modelAnswered: null, rerun: 0, failed: 0, notSent: 0 };
    }

    const check = await this.embeddingGenerationService.checkEmbedder();

    if (!check.ok) {
      this.logger.log('Search-index dead letters are waiting for the embedding model to answer', {
        due: due.length,
        reason: check.reason,
      });

      return { due: due.length, modelAnswered: false, rerun: 0, failed: 0, notSent: 0 };
    }

    const result = await this.pipelineRunService.replayDeadLettersForAppliance(due, {
      maxReplayCount: SEARCH_INDEX_RERUN_LIMIT,
    });

    // One line per pass, whatever happened. A send that failed stopped the pass
    // (`replayDeadLettersForAppliance`), so the first failure's reason is the
    // only one there is.
    this.logger.warn('Reran search-index dead letters now that the embedding model answers', {
      due: due.length,
      rerun: result.replayed.length,
      failed: result.failed.length,
      notSent: result.notAttempted.length,
      // Replayed by hand or by an overlapping pass between the pick and the claim.
      skipped: result.skipped.length,
      ...(result.failed.length > 0 ? { sendFailure: result.failed[0].reason } : {}),
    });

    return {
      due: due.length,
      modelAnswered: true,
      rerun: result.replayed.length,
      failed: result.failed.length,
      notSent: result.notAttempted.length,
    };
  }

  /**
   * The letters this pass may rerun, oldest first.
   *
   * The record and account check is part of the statement rather than a
   * filter after it, so letters whose record is gone never fill the batch and
   * hold back the ones behind them. They stay dead letters, as they would have
   * without this pass. A letter can name its account directly (`user_id`, from
   * the payload's `userId` or `ownerId`); most search-index payloads name only
   * the record. The record's owner is checked instead.
   */
  private async dueLetters(limit: number): Promise<string[]> {
    const rows = await this.dataSource.query<Array<{ id: string }>>(
      `SELECT d.id
         FROM ci.pipeline_dead_letters d
        WHERE d.queue = $1
          AND d.replayed_at IS NULL
          AND d.replay_count < $2
          AND (d.user_id IS NULL
               OR EXISTS (SELECT 1 FROM ci.users u WHERE u.id = d.user_id AND u.deleted_at IS NULL))
          AND ${searchIndexRecordIsLive('d')}
        ORDER BY d.failed_at, d.id
        LIMIT $3`,
      [SEARCH_INDEX_QUEUE, SEARCH_INDEX_RERUN_LIMIT, limit],
    );

    return rows.map((row) => row.id);
  }
}
