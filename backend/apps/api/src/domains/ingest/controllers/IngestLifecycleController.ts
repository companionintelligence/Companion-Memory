import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import {
  CAPTURE_SCOPE,
  READ_CAPABILITY,
  RequireCapability,
  RequireScopes,
  WRITE_CAPABILITY,
} from '@ci/common/decorators';
import { JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { ValidationPipe } from '@ci/common/pipes';
import {
  MaintenanceOrchestratorService,
  type OrchestrateSummary,
  SearchIndexBackfillService,
  type SearchIndexBackfillResult,
} from '@ci/domains/maintenance';

import { stagesForFinish } from '../owedStages';
import { type IngestStatusSnapshot, IngestStatusService } from '../services/IngestStatusService';
import { type IngestFinishRequest, ingestFinishSchema } from '../types';

/**
 * Bulk-ingest lifecycle for the `/v1` machine-ingest plane. The bulk endpoints
 * (POST /v1/{events,communications,contents,things,browser-activity,
 * positions}) all defer indexing — no per-row *CreatedEvent fan-out — so a bulk
 * load is a three-step conversation a client can hold entirely on `/v1/*`,
 * never needing the operator-facing `/api/maintenance/*` paths:
 *
 *   1. POST the batches;
 *   2. POST /v1/ingest/finish — run the post-load enrichment + embed backfill
 *      (the full MaintenanceOrchestratorService chain, a stage subset, or just
 *      the search-index sweep with `searchIndexOnly`);
 *   3. poll GET /v1/ingest/status until the search-index queue drains.
 *
 * `finish` is synchronous-JSON only (no NDJSON streaming) — a streaming client
 * can use POST /api/maintenance/orchestrate?stream=1, which this delegates to
 * the same service. One orchestration per user at a time: a second `finish`
 * while one runs is a 409 (thrown by the orchestrator itself).
 */
@UseGuards(JwtOrApiKeyAuthGuard)
@Controller('v1/ingest')
export class IngestLifecycleController {
  constructor(
    private readonly maintenanceOrchestratorService: MaintenanceOrchestratorService,
    private readonly searchIndexBackfillService: SearchIndexBackfillService,
    private readonly ingestStatusService: IngestStatusService,
  ) {}

  // `write`, not the class default: an empty-scope key skips scope enforcement
  // entirely (apiKeyScopeEnforcement returns early only for non-api-key
  // principals), so capability is the ONLY axis standing between a read-only
  // key and this orchestration. Declared per route because `status` below is a
  // genuine read and a class-level `write` would wrongly refuse it.
  //
  // Open to the capture scope: step 2 belongs to whoever did step 1, and the
  // bulk endpoints are capture routes.
  @Post('finish')
  @RequireScopes(CAPTURE_SCOPE)
  @RequireCapability(WRITE_CAPABILITY)
  async finish(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(ingestFinishSchema)) body: IngestFinishRequest,
  ): Promise<OrchestrateSummary | SearchIndexBackfillResult> {
    const serviceContext = toServiceContext(context);

    // Cheap path: just the search-index embed backfill sweep, bypassing the
    // orchestrator. `entityTypes` scopes the sweep to the types the bulk load
    // touched (#1671); omitted, it sweeps every backfillable type uncapped.
    // Only the caller's rows: this route is open to any capture key, and the
    // unscoped sweep (POST /api/maintenance/search-index/backfill) is the
    // administrator's appliance-wide job.
    if (body.searchIndexOnly === true) {
      return this.searchIndexBackfillService.backfill({
        entityTypes: body.entityTypes,
        userId: serviceContext.userId,
      });
    }

    // Full (or stage-subset) enrichment chain, canonical order — same call
    // POST /api/maintenance/orchestrate makes, minus the GPS naming leg, which
    // only the nightly schedule or an administrator starts (`stagesForFinish`).
    const stages = stagesForFinish(body.stages);

    if (stages.length === 0) {
      return { ok: true, legs: [], totalDurationMs: 0 };
    }

    return this.maintenanceOrchestratorService.orchestrate(serviceContext.userId, { stages });
  }

  @Get('status')
  @RequireCapability(READ_CAPABILITY)
  async status(
    @Context() context: RequestContext,
    @Query('scope') scope?: string,
  ): Promise<IngestStatusSnapshot> {
    const serviceContext = toServiceContext(context);

    return this.ingestStatusService.snapshot({
      userId: serviceContext.userId,
      scope: scope === 'appliance' ? 'appliance' : 'user',
    });
  }
}
