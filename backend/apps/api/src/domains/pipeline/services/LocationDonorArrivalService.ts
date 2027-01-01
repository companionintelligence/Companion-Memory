import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { LoggerService } from '@ci/common/logging';
import { DEFAULT_JOB_PRIORITY, EventService } from '@ci/domains/events';

import { DEFAULT_SLICE_SIZE, MAX_SLICE_SIZE, STAGE_IDS, type PipelineQueue } from '../constants';
import { PipelineSliceEvent } from '../events';
import {
  donorInWindowSql,
  ESTIMATE_MAX_GAP_HOURS,
  NO_DONOR_IN_WINDOW,
} from '../stages/enrich/EstimateLocationStage';
import type { PipelineSlicePayload } from '../types';

import { BackpressureService } from './BackpressureService';
import { PipelineStateService } from './PipelineStateService';
import { StageRegistry } from './StageRegistry';

/**
 * Rows found and re-opened per statement. One page is one index range scan of
 * `ci.events` plus a probe per row, then one UPDATE of at most this many
 * ledger rows by primary key, each in its own short transaction. A location
 * history covering years is many small statements and never one long one.
 */
export const DONOR_ARRIVAL_PAGE = MAX_SLICE_SIZE;

/** What one request did. */
export interface DonorArrivalResult {
  /** Ledger rows moved back to stale. */
  reopened: number;
  /** Of those, ids handed to the stage's queue now. The rest wait for its sweep. */
  dispatched: number;
}

interface PageRow {
  id: string;
  /** `start_time` in UTC to the microsecond, so the keyset resumes exactly. */
  start_time: string;
}

/**
 * New locations re-open the "nothing nearby" answers they could change.
 *
 * `enrich.estimate_location` lends a photo (or any other event that says the
 * user was somewhere) the coordinate of the nearest GPS fix or located event
 * within {@link ESTIMATE_MAX_GAP_HOURS}. A photo with nothing that close is
 * recorded `skipped: no_donor_in_window` at the stage's version. THE ONE
 * RULE never offers it again. That is right until the corpus changes, which
 * an import does: photos first, then the location history covering the same
 * days. Every one of those photos stays off the map.
 * A version bump would fix it by re-running every photo on every appliance.
 *
 * So the import says what it wrote (`EstimateLocationReopenRequestEvent`:
 * the owner with the first and last instant of the positions and located
 * events its push wrote) and this re-opens, on the ledger, only the rows
 * the stage recorded {@link NO_DONOR_IN_WINDOW} that
 *
 *  - start within {@link ESTIMATE_MAX_GAP_HOURS} of that span,
 *  - the stage still applies to (its own predicate, so a re-opened row is
 *    one its sweep will offer; `PipelineStateService.reopenChangedSources`
 *    explains why that matters for `coverage()`),
 *  - were decided at the current version (a row below it is stale already),
 *  - and have a donor NOW ({@link donorInWindowSql}, the write's own donor
 *    test). The span is a bound, not a claim that every hour in it has a
 *    location: a run with two GPX tracks a year apart spans the year, and
 *    only the photos near a track are re-opened.
 *
 * Nothing else is touched: an estimate already written is `done`, a photo a
 * person placed is the stage's `has_own_location` or was never a candidate,
 * and every other skip has its own reason. The stage re-decides each
 * re-opened row from scratch, so a hand-placed row that was recorded
 * `no_donor_in_window` before the person placed it comes back
 * `has_own_location` with its coordinate untouched.
 *
 * Then it hands the re-opened ids to the stage's queue as slices, the same
 * payload `PipelineDispatchService` builds, as far as {@link BackpressureService}
 * admits. Only those ids, never a sweep: a sweep would also start the stage on
 * every never-decided row of the user, ahead of `enrich.geocode`, which
 * `STAGE_DEPENDENCIES` exists to prevent. What is not admitted stays re-opened
 * and the stage's nightly sweep takes it.
 *
 * Idempotent. A row re-opened and not yet re-decided sits at version 0, which
 * the version clause excludes, so a repeated request re-opens nothing twice.
 * A slice that was already running on a row when this ran completes with what
 * it read before the import committed (`reopen()` leaves a live claim alone);
 * that window is one slice long.
 */
@Injectable()
export class LocationDonorArrivalService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly stateService: PipelineStateService,
    private readonly stageRegistry: StageRegistry,
    private readonly backpressure: BackpressureService,
    private readonly eventService: EventService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(LocationDonorArrivalService.name);
  }

  /**
   * Re-open and dispatch the `no_donor_in_window` rows of `userId` that the
   * locations written between `from` and `to` (ISO instants, inclusive) can
   * now place.
   */
  async reopenNear(
    userId: string,
    from: string,
    to: string,
    pageSize: number = DONOR_ARRIVAL_PAGE,
  ): Promise<DonorArrivalResult> {
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new Error(`reopenNear page size must be a positive integer, got ${String(pageSize)}`);
    }

    const stage = this.stageRegistry.get(STAGE_IDS.ENRICH_ESTIMATE_LOCATION);
    const predicate =
      stage.source.predicate != null && stage.source.predicate.trim().length > 0
        ? stage.source.predicate
        : 'TRUE';
    const gapSeconds = Math.round(ESTIMATE_MAX_GAP_HOURS * 3600);
    const queue = stage.queue as PipelineQueue;

    // The page below reads `ci.events` by name, so it is for this stage's one
    // ledger type and no other.
    if (stage.entityTypes.length !== 1) {
      throw new Error(`${stage.id} declares ${stage.entityTypes.length} entity types; expected exactly one`);
    }

    const [entityType] = stage.entityTypes;

    // Read once, before the first page. A request is one import's worth of
    // news. The queue drains while the pages run, so a second reading
    // would only ever admit more than the first and the nightly sweep is
    // there for the difference.
    let grant = await this.backpressure.admissible(queue);

    let reopened = 0;
    let dispatched = 0;
    let cursor: PageRow | null = null;

    for (;;) {
      // `ci.events` by `events_user_time_idx`, keyset on (start_time,
      // event_id): each page starts where the last one ended, so the work is
      // the window once, whatever its length. The window bounds are computed
      // here, from the stage's own constant, rather than by the importer.
      const rows: PageRow[] = await this.dataSource.query(
        `SELECT s.event_id::text AS id,
                to_char(s.start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start_time
           FROM ci.events s
          WHERE s.user_id = $1::uuid
            AND s.start_time >= COALESCE($4::timestamptz, $2::timestamptz - make_interval(secs => $9::float8))
            AND s.start_time <= $3::timestamptz + make_interval(secs => $9::float8)
            AND ($4::timestamptz IS NULL OR (s.start_time, s.event_id) > ($4::timestamptz, $5::uuid))
            AND (${predicate})
            AND EXISTS (
                  SELECT 1
                    FROM ci.pipeline_state ps
                   WHERE ps.entity_type = $6
                     AND ps.entity_id = s.event_id
                     AND ps.stage = $7
                     AND ps.status = 'skipped'
                     AND ps.reason = $8
                     AND ps.stage_version >= $10::int)
            AND ${donorInWindowSql('s', { user: '$1::uuid', gapSeconds: '$9::float8' })}
          ORDER BY s.start_time, s.event_id
          LIMIT $11::int`,
        [
          userId,
          from,
          to,
          cursor?.start_time ?? null,
          cursor?.id ?? null,
          entityType,
          stage.id,
          NO_DONOR_IN_WINDOW,
          gapSeconds,
          stage.version,
          pageSize,
        ],
      );

      if (rows.length === 0) {
        break;
      }

      const ids = rows.map((row) => row.id);

      reopened += await this.stateService.reopen(entityType, stage.id, ids);

      if (grant > 0) {
        const slices = this.slicesFor(stage.id, entityType, userId, ids).slice(0, grant);

        await this.eventService.sendMany(queue, slices, { priority: DEFAULT_JOB_PRIORITY });

        grant -= slices.length;
        dispatched += slices.reduce((total, job) => total + (job.data.ids as string[]).length, 0);
      }

      if (rows.length < pageSize) {
        break;
      }

      const last = rows[rows.length - 1];

      // The keyset is strictly increasing by construction (the text forms
      // sort as the values do); if it ever is not, this would page the same
      // rows forever.
      const advanced =
        cursor == null ||
        last.start_time > cursor.start_time ||
        (last.start_time === cursor.start_time && last.id > cursor.id);

      if (!advanced) {
        throw new Error(
          `Location donor re-open failed to advance its cursor (${cursor?.start_time}/${cursor?.id} -> ` +
            `${last.start_time}/${last.id}).`,
        );
      }

      cursor = last;
    }

    if (reopened > 0) {
      this.logger.log('Re-opened location estimates that new locations can now place', {
        userId,
        from,
        to,
        reopened,
        dispatched,
      });
    }

    return { reopened, dispatched };
  }

  /** The re-opened ids as slice jobs, byte for byte what the sweep enqueues. */
  private slicesFor(
    stageId: string,
    entityType: string,
    userId: string,
    ids: readonly string[],
  ): Array<{ name: string; data: Record<string, unknown> }> {
    const slices: Array<{ name: string; data: Record<string, unknown> }> = [];

    for (let offset = 0; offset < ids.length; offset += DEFAULT_SLICE_SIZE) {
      const payload: PipelineSlicePayload = {
        stage: stageId,
        entityType,
        userId,
        ids: ids.slice(offset, offset + DEFAULT_SLICE_SIZE),
        // Belongs to no run, like an arrival slice: a run is a unit of work
        // the control tick planned and finalises. This is not one.
        runId: null,
        shardId: null,
      };

      slices.push({ name: PipelineSliceEvent, data: { ...payload } });
    }

    return slices;
  }
}
