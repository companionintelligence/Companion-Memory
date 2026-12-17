import { Injectable } from '@nestjs/common';

import { FeatureService } from '@ci/common/feature';
import { LoggerService } from '@ci/common/logging';
import { EventService, OnEvent, PGBossEventService } from '@ci/domains/events';
import {
  BACKFILLABLE_ENTITIES,
  MaintenanceOrchestratorService,
  type BackfillableEntity,
  type OrchestrateSummary,
  type SearchIndexBackfillResult,
} from '@ci/domains/maintenance';

import { IngestCoalesceEvent, type IngestCoalescePayload } from '../events';
import { COALESCE_STAGES } from '../owedStages';

export const INGEST_COALESCE_QUEUE = 'ingest-coalesce';
export const INGEST_COALESCE_DELAY_SECONDS = 60;

// Only slow automatic searches need a breather. A first run, eviction, or
// restart falls back to the normal full sweep, including checkpoint recovery.
const SLOW_SEARCH_MS = 30_000;
const POSITION_INTERVAL_MS = 15 * 60_000;
const MAX_RECENT_USERS = 256;

/**
 * Server-side finish: after bulk `/v1` materialize, enqueue a delayed singleton
 * so enrichment still runs if the client never calls finish.
 */
@Injectable()
export class IngestCoalesceService {
  private readonly recentPositions = new Map<string, { until: number; queued: boolean }>();

  constructor(
    private readonly eventService: EventService,
    private readonly featureService: FeatureService,
    private readonly orchestrator: MaintenanceOrchestratorService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(IngestCoalesceService.name);
  }

  async schedule(userId: string): Promise<void> {
    if (!(await this.featureService.isFeatureEnabled('ingest.selfHeal'))) {
      return;
    }

    await this.enqueue(userId, INGEST_COALESCE_DELAY_SECONDS);
  }

  @OnEvent(IngestCoalesceEvent, {
    queue: INGEST_COALESCE_QUEUE,
    // `policy: 'short'` is what makes the singletonKey `enqueue()` sends
    // (keyed by userId) actually refuse a duplicate — pg-boss's default
    // `standard` policy stores a singletonKey but never enforces it. Every
    // send on this queue carries a userId key, so `short` is safe queue-wide.
    queueOptions: { policy: 'short', expireInSeconds: 3600, retryLimit: 3, retryDelay: 60 },
  })
  async run(payload: IngestCoalescePayload): Promise<void> {
    const { userId, positionCatchUp } = payload;

    if (positionCatchUp && !(await this.featureService.isFeatureEnabled('ingest.selfHeal'))) {
      this.recentPositions.delete(userId);

      return;
    }

    if (this.orchestrator.isRunning(userId)) {
      this.logger.log('Coalesce deferred — orchestrator already running', { userId });
      const queued = await this.enqueue(userId, INGEST_COALESCE_DELAY_SECONDS, positionCatchUp);
      if (positionCatchUp && !queued) {
        throw new Error('Could not reschedule position catch-up');
      }

      return;
    }

    try {
      const deferred = !positionCatchUp && (await this.deferPosition(userId));
      let entityTypes: BackfillableEntity[] | undefined;
      if (positionCatchUp) {
        entityTypes = ['position'];
      } else if (deferred) {
        entityTypes = BACKFILLABLE_ENTITIES.filter((type) => type !== 'position');
      }

      const summary = await this.orchestrator.orchestrate(userId, {
        stages: positionCatchUp ? ['search_index'] : [...COALESCE_STAGES],
        ...(entityTypes ? { options: { searchIndex: { entityTypes } } } : {}),
      });

      if (!deferred) {
        const completed = this.recordPositionSweep(userId, summary);
        // The orchestrator reports errors and skips in-band. Let pg-boss retry
        // an inconclusive trailing job even when no more uploads arrive.
        if (positionCatchUp && !completed) {
          throw new Error('Position catch-up did not finish');
        }
      }

      this.logger.log('Coalesce finished', {
        userId,
        ok: summary.ok,
        legs: summary.legs.length,
        totalDurationMs: summary.totalDurationMs,
      });
    } catch (error) {
      this.logger.warn('Coalesce failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private recordPositionSweep(userId: string, summary: OrchestrateSummary): boolean {
    this.recentPositions.delete(userId);
    const leg = summary.legs.find(({ leg }) => leg === 'search_index');
    const result = leg?.result as Partial<SearchIndexBackfillResult> | undefined;
    if (
      !leg?.ok ||
      result?.skipped ||
      result?.errors?.position !== undefined ||
      typeof result?.perType?.position !== 'number'
    ) {
      return false;
    }

    // LocalEventService executes delayed sends inline, so only use this
    // optimization when a persistent queue can acknowledge the trailing job.
    if (leg.durationMs >= SLOW_SEARCH_MS && this.eventService instanceof PGBossEventService) {
      if (this.recentPositions.size >= MAX_RECENT_USERS) {
        const oldest = this.recentPositions.keys().next();
        if (!oldest.done) {
          this.recentPositions.delete(oldest.value);
        }
      }

      this.recentPositions.set(userId, { until: Date.now() + POSITION_INTERVAL_MS, queued: false });
    }

    return true;
  }

  private async deferPosition(userId: string): Promise<boolean> {
    const recent = this.recentPositions.get(userId);
    if (!recent) {
      return false;
    }

    const remaining = recent.until - Date.now();
    if (remaining <= 0 || remaining > POSITION_INTERVAL_MS) {
      this.recentPositions.delete(userId);

      return false;
    }

    // Reserve one full history pass before omitting positions. Never slide
    // the deadline with new traffic or infer freshness from event timestamps:
    // a late upload can change a cell years before the latest position.
    if (!recent.queued) {
      try {
        recent.queued = await this.enqueue(userId, Math.ceil(remaining / 1000), true);
      } catch {
        this.logger.warn('Position catch-up enqueue failed, keeping positions in this sweep');
      }
    }

    return recent.queued;
  }

  private async enqueue(userId: string, startAfterSeconds: number, positionCatchUp?: true): Promise<boolean> {
    const ids = await this.eventService.send(
      IngestCoalesceEvent,
      positionCatchUp ? { userId, positionCatchUp } : { userId },
      {
        queue: INGEST_COALESCE_QUEUE,
        singletonKey: positionCatchUp ? `position:${userId}` : userId,
        startAfter: startAfterSeconds,
      },
    );

    return ids.length > 0;
  }
}
