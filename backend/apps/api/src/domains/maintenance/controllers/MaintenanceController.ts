import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { z } from 'zod/v3';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { FULL_CAPABILITY, READ_CAPABILITY, RequireCapability, WRITE_CAPABILITY } from '@ci/common/decorators';
import { ApplianceAdminGuard, JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { summarizeDatabaseError } from '@ci/common/persistence';
import { ValidationPipe } from '@ci/common/pipes';
import config from '@ci/configuration';
import { UNFURL_SWEEP_QUEUE, UnfurlSweepRequestEvent } from '@ci/domains/embed/events';
import { EventService as SignallingEventService } from '@ci/domains/events';
import {
  FILE_PREVIEW_SWEEP_QUEUE,
  FilePreviewSweepRequestEvent,
  VIDEO_PLAYBACK_SWEEP_QUEUE,
  VideoPlaybackSweepRequestEvent,
} from '@ci/domains/files';
import { reverseBackfillSql } from '@ci/domains/geocode';
import { EventEntity } from '@ci/domains/memory';
import { EstimateLocationBatchRequestEvent, GeocodeBatchRequestEvent } from '@ci/domains/memory/events';
import {
  EmbeddingEntity,
  type OrphanCleanupResult,
  OrphanCleanupService,
  type TruncateSearchIndexResult,
} from '@ci/domains/search-ingress';
import { INDEXABLE_ENTITIES, type IndexableEntity } from '@ci/domains/search-next';

import { SEARCH_INDEX_BACKFILL_QUEUE, SearchIndexBackfillRequestEvent } from '../events';
import { ESTIMATE_LOCATION_QUEUE } from '../listeners/EstimateLocationBatchListener';
import {
  type CommunicationLinkBackfillProgress,
  type CommunicationLinkBackfillResult,
  CommunicationLinkBackfillService,
} from '../services/CommunicationLinkBackfillService';
import { DerivedRelationshipService } from '../services/DerivedRelationshipService';
import {
  type DeterministicEdgeBackfillProgress,
  type DeterministicEdgeBackfillResult,
  DeterministicEdgeBackfillService,
} from '../services/DeterministicEdgeBackfillService';
import { DETERMINISTIC_EDGE_RULE_IDS } from '../services/deterministicEdgeMatrix';
import {
  type EmbedCoverageReport,
  EmbedCoverageTelemetryService,
} from '../services/EmbedCoverageTelemetryService';
import {
  type EntityIdentifierBackfillResult,
  EntityIdentifierBackfillService,
} from '../services/EntityIdentifierBackfillService';
import {
  type EventParticipantBackfillProgress,
  type EventParticipantBackfillResult,
  EventParticipantBackfillService,
} from '../services/EventParticipantBackfillService';
import {
  type ExternalIdKindIntegrityReport,
  ExternalIdKindIntegrityService,
} from '../services/ExternalIdKindIntegrityService';
import { GraphEnrichmentReviewService } from '../services/GraphEnrichmentReviewService';
import {
  type GraphEnrichmentProgressCounts,
  type GraphEnrichmentResult,
  GraphEnrichmentService,
} from '../services/GraphEnrichmentService';
import { type HealSelfCollationResult, HealSelfCollationService } from '../services/HealSelfCollationService';
import { type IngestResetResult, IngestResetService } from '../services/IngestResetService';
import {
  DEFAULT_ESTIMATE_SOURCE_SYSTEMS,
  DEFAULT_MAX_GAP_HOURS,
  LocationEstimateService,
} from '../services/LocationEstimateService';
import {
  MaintenanceOrchestratorService,
  ORCHESTRATE_STAGES,
  type OrchestrateSummary,
} from '../services/MaintenanceOrchestratorService';
import { NoteContentFoldService } from '../services/NoteContentFoldService';
import {
  type PersonStubBackfillResult,
  PersonStubBackfillService,
} from '../services/PersonStubBackfillService';
import { RelationshipNormalizeService } from '../services/RelationshipNormalizeService';
import {
  BACKFILLABLE_ENTITIES,
  type SearchIndexBackfillResult,
  SearchIndexBackfillService,
  PIPELINE_COVERED_STAGES,
} from '../services/SearchIndexBackfillService';
import {
  type SummaryBackfillProgressEvent,
  type SummaryBackfillResult,
  SummaryBackfillService,
} from '../services/SummaryBackfillService';

const geocodeLocationsSchema = z.object({
  /** Max events to geocode in this batch (default: config.geocoding.batchSize). */
  limit: z.coerce.number().int().min(1).max(5000).optional(),
  /**
   * Re-attempt NULL-coordinate events INCLUDING ones a prior run tagged virtual
   * or negative-cached, busting the geocode cache so the provider is re-queried.
   * Use after a key change or a denylist/heuristic fix. Default false: skip
   * already-virtual rows and serve negative results from cache.
   */
  retryNull: z.boolean().optional(),
});

const estimateLocationsSchema = z.object({
  /** Max coordinate-less events to fill in this batch (default 500). */
  limit: z.coerce.number().int().min(1).max(20000).optional(),
  /**
   * Max time gap (hours) between a candidate event and its donor location; a
   * candidate with no real location within this window is left unestimated.
   * Default 24 (the "Balanced" scope).
   */
  maxGapHours: z.coerce.number().positive().max(720).optional(),
  /**
   * Restrict candidates to these source_systems (physical-presence events).
   * Defaults to the built-in allowlist (calendar/photos/purchases/transport/
   * fitness) so messages/social posts are never estimated.
   */
  sourceSystems: z.array(z.string().min(1)).min(1).optional(),
  /**
   * Forced re-sweep: also reconsider events that already carry a prior estimate
   * (`metadata.location_source = 'estimated'`). Use after new donor sources land
   * (e.g. a wave of GPS positions) so frozen estimates get re-coordinated against
   * the richer pool. Predicate-relax — rows whose new donor lookup returns
   * nothing keep their old estimate, so the map never regresses mid-sweep.
   * Default false (standard incremental, NULL-only behaviour).
   */
  forced: z.coerce.boolean().optional(),
});

// Body for POST /api/maintenance/search-index/cleanup-orphans. All optional;
// defaults sweep every indexable type and actually delete (not a dry run).
const cleanupOrphansSchema = z.object({
  /** Rows deleted per statement; bounds lock/WAL footprint. Default 5000. */
  batchSize: z.coerce.number().int().min(1).max(100000).optional(),
  /** Restrict the sweep to these entity types (default: all). */
  entityTypes: z.array(z.enum(INDEXABLE_ENTITIES)).min(1).optional(),
  /** Count orphans without deleting (sizing pass). */
  dryRun: z.boolean().optional(),
});

type CleanupOrphansRequest = z.infer<typeof cleanupOrphansSchema>;

// Body for POST /api/maintenance/search-index/truncate. Destructive — requires
// an explicit confirm so it cannot be triggered by an empty/accidental POST.
const truncateSearchIndexSchema = z.object({
  confirm: z.literal(true),
});

// Body for POST /api/maintenance/search-index/backfill. All optional: defaults
/**
 * The entity types the pipeline's index stages own (the keys of
 * PIPELINE_COVERED_STAGES): what a sweep request may name. The listener
 * refuses unknown names asynchronously, where a caller never sees it, so the
 * check happens here as a 400.
 */
const PIPELINE_INDEXED_ENTITIES = Object.keys(PIPELINE_COVERED_STAGES) as [string, ...string[]];

const searchIndexSweepSchema = z.object({
  /** Restrict the sweep to these types (default: every type the pipeline indexes). */
  entityTypes: z.array(z.enum(PIPELINE_INDEXED_ENTITIES)).min(1).optional(),
});

// sweep every backfillable ingest type with no per-type cap. Re-emits each
// un-indexed row's create event onto the search-index queue only.
const searchIndexBackfillSchema = z.object({
  /** Restrict the sweep to these entity types (default: all backfillable types). */
  entityTypes: z.array(z.enum(BACKFILLABLE_ENTITIES)).min(1).optional(),
  /** Source rows scanned + re-emitted per page (default 1000). */
  batchSize: z.coerce.number().int().min(1).max(50000).optional(),
  /** Hard cap on rows re-emitted PER entity type (default: unbounded). */
  limitPerType: z.coerce.number().int().min(1).optional(),
});

type SearchIndexBackfillRequest = z.infer<typeof searchIndexBackfillSchema>;

// Body for POST /api/maintenance/backfill-summaries. All optional: with no
// range the service derives [start, end) from the user's own activity
// MIN/MAX(time), capped at `maxDays` (default 400) so an option-less call has
// a bounded blast radius — see SummaryBackfillService for why re-running is
// the intended way to cover a wider range.
const backfillSummariesSchema = z.object({
  /** Lower bound (inclusive). Defaults to the earliest activity on record. */
  startTime: z.coerce.date().optional(),
  /** Upper bound (exclusive). Defaults to the latest activity, capped at the current UTC hour. */
  endTime: z.coerce.date().optional(),
  /** Hard cap on the [start, end) span this call acts on (default 400 days). */
  maxDays: z.coerce.number().int().min(1).max(3650).optional(),
  /** Per-phase (hourly/daily/weekly/monthly) drain timeout in ms (default 20 minutes). */
  drainTimeoutMs: z.coerce
    .number()
    .int()
    .min(1000)
    .max(6 * 60 * 60 * 1000)
    .optional(),
});

type BackfillSummariesRequest = z.infer<typeof backfillSummariesSchema>;

/**
 * How often the backfill-summaries stream writes a `{type:'tick'}` line while
 * a phase drains. A phase can wait on the model for many minutes without
 * anything else to report. The appliance gateway closes a response that
 * stays silent for 300 seconds. Same cadence as the orchestrate stream's ticks.
 */
export const SUMMARY_BACKFILL_HEARTBEAT_MS = 10_000;

// Body for POST /api/maintenance/backfill-media-dimensions. All optional: caps
// how many ORIGINAL image/video files this batch records width/height for.
const backfillMediaDimensionsSchema = z.object({
  /** Max files to probe + record in this batch (default: MEDIA_DIMENSIONS_DEFAULT_LIMIT). */
  limit: z.coerce.number().int().min(1).max(50000).optional(),
});

type BackfillMediaDimensionsRequest = z.infer<typeof backfillMediaDimensionsSchema>;

/** Backfillable types, as a Set, for lenient `?types=` filtering. */
const BACKFILLABLE_ENTITY_SET: ReadonlySet<string> = new Set(BACKFILLABLE_ENTITIES);

// Query for GET /api/maintenance/search-index/embedded-count. `types` is an
// optional CSV of BACKFILLABLE_ENTITIES (e.g. "communication,event"). Unknown
// tokens are dropped silently rather than 400'd: the importer's drain poller
// treats any non-200 as "endpoint unavailable" and abandons the animation, so a
// stray type must not break the count. Absent (or all-unknown) => count every type.
const embeddedCountQuerySchema = z.object({
  types: z
    .string()
    .optional()
    .transform((value) =>
      value === undefined
        ? undefined
        : value
            .split(',')
            .map((type) => type.trim())
            .filter((type) => BACKFILLABLE_ENTITY_SET.has(type)),
    ),
});

type EmbeddedCountQuery = z.infer<typeof embeddedCountQuerySchema>;

/** Indexable types, as a Set, for lenient `?types=` filtering on /search/coverage. */
const INDEXABLE_ENTITY_SET: ReadonlySet<string> = new Set(INDEXABLE_ENTITIES);

// Query for GET /api/maintenance/search/coverage. `types` is an optional CSV of
// INDEXABLE_ENTITIES (e.g. "content,event"). Unknown tokens are dropped silently
// (same lenience as embedded-count). Absent (or all-unknown) => measure every
// indexable type.
const coverageQuerySchema = z.object({
  types: z
    .string()
    .optional()
    .transform((value) =>
      value === undefined
        ? undefined
        : value
            .split(',')
            .map((type) => type.trim())
            .filter((type): type is IndexableEntity => INDEXABLE_ENTITY_SET.has(type)),
    ),
});

type CoverageQuery = z.infer<typeof coverageQuerySchema>;

interface EmbeddedCountResponse {
  /** Total `ci_search.embeddings` rows matching the (optional) type filter. */
  count: number;
  /** Per-`entity_type` row counts (only the matched types appear). */
  perType: Record<string, number>;
}

// Body for POST /api/maintenance/ingest/reset. Destructive across ALL users'
// ingested data, so the confirm is an exact literal (not a boolean) — anything
// else 400s in the ValidationPipe before the handler runs.
const ingestResetSchema = z.object({
  confirm: z.literal('RESET_ALL_INGESTED_DATA'),
});

interface IngestStatusResponse {
  /** Row counts of the bulk-ingest destination tables. */
  tables: {
    communications: number;
    events: number;
    content: number;
    objects: number;
    browser_activity: number;
  };
  searchIndex: {
    /** `ci_search.embeddings` rows per entity_type. */
    embeddingsByType: Record<string, number>;
    /** `ci_search.index_skips` rows per entity_type (examined, not embedded). */
    skipsByType: Record<string, number>;
    /** Pending/in-flight/failed jobs on the search-index pgboss queue. */
    queue: { created: number; active: number; failed: number };
  };
  /** ISO timestamp the snapshot was taken. */
  at: string;
}

type GeocodeLocationsRequest = z.infer<typeof geocodeLocationsSchema>;

type EstimateLocationsRequest = z.infer<typeof estimateLocationsSchema>;

// Body for POST /api/maintenance/link-communications. All optional: with no
// time range the job derives the bound from the data's own MIN/MAX(time) and
// walks the whole history in windows. A range is cheaper/safer on the
// hypertable. Dates accept ISO strings (coerced to Date).
const linkCommunicationsSchema = z.object({
  /** Lower bound (inclusive) on communication `time`. */
  startTime: z.coerce.date().optional(),
  /** Upper bound (exclusive) on communication `time`. */
  endTime: z.coerce.date().optional(),
  /** Window width in days (default 7). Each window is one bounded read+update. */
  windowDays: z.coerce.number().int().min(1).max(365).optional(),
  /** Max candidate rows examined per window (default 5000). */
  windowLimit: z.coerce.number().int().min(1).max(50000).optional(),
});

type LinkCommunicationsRequest = z.infer<typeof linkCommunicationsSchema>;

// Body for POST /api/maintenance/extract-people-from-communications. Same shape
// as the link-communications body: identical windowing semantics, identical
// MIN/MAX-derived bounds when no range is supplied.
const extractPeopleFromCommunicationsSchema = linkCommunicationsSchema;

type ExtractPeopleFromCommunicationsRequest = z.infer<typeof extractPeopleFromCommunicationsSchema>;

// Body for POST /api/maintenance/index-entity-identifiers. The scan is over
// ordinary entity rows, not a hypertable, so a bounded page size is sufficient.
const indexEntityIdentifiersSchema = z.object({
  /** Maximum active Person rows read per page (default 1000). */
  pageSize: z.coerce.number().int().min(1).max(5000).optional(),
});

type IndexEntityIdentifiersRequest = z.infer<typeof indexEntityIdentifiersSchema>;

// Body for POST /api/maintenance/materialize-edges. All optional: with no time
// range each matrix rule derives its own bounds from its candidates' MIN/MAX
// time and walks the whole history in windows. `rules` restricts the run to a
// subset of the deterministic-edge matrix (unknown ids 400 here).
const materializeEdgesSchema = z.object({
  /** Lower bound (inclusive) on the source rows' time column. */
  startTime: z.coerce.date().optional(),
  /** Upper bound (exclusive) on the source rows' time column. */
  endTime: z.coerce.date().optional(),
  /** Window width in days (default 30). Each window is one bounded insert. */
  windowDays: z.coerce.number().int().min(1).max(365).optional(),
  /** Subset of the deterministic-edge matrix to run (default: all rules). */
  rules: z.array(z.enum(DETERMINISTIC_EDGE_RULE_IDS)).min(1).optional(),
});

type MaterializeEdgesRequest = z.infer<typeof materializeEdgesSchema>;

// Body for POST /api/maintenance/link-events. All optional. ci.events isn't a
// hypertable, so there's no time-window knob to expose — just the per-page
// candidate cap. Defaults sweep every candidate ci.events row for the user.
const linkEventsSchema = z.object({
  /** Max candidate rows examined per page (default 2000). */
  pageSize: z.coerce.number().int().min(1).max(50000).optional(),
});

type LinkEventsRequest = z.infer<typeof linkEventsSchema>;

const healSelfCollationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  dryRun: z.boolean().optional(),
});

type HealSelfCollationRequest = z.infer<typeof healSelfCollationSchema>;

// Query for GET /api/maintenance/graph-enrichment-proposals.
const graphEnrichmentProposalsQuerySchema = z.object({
  status: z.enum(['pending', 'accepted', 'rejected']).optional(),
  category: z.enum(['preference', 'family_relation', 'general_relation']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  after: z.string().optional(),
});

type GraphEnrichmentProposalsQuery = z.infer<typeof graphEnrichmentProposalsQuerySchema>;

// Body for POST /api/maintenance/extract-graph. All optional: caps how much of
// the user's own data the LLM extraction samples per run. Re-runnable.
const extractGraphSchema = z.object({
  /** Max communications to sample (default 200). */
  maxCommunications: z.coerce.number().int().min(0).max(5000).optional(),
  /** Max events to sample (default 100). */
  maxEvents: z.coerce.number().int().min(0).max(5000).optional(),
  /** Override the Ollama model (default: the background PROMPT_MODEL). */
  model: z.string().min(1).optional(),
});

type ExtractGraphRequest = z.infer<typeof extractGraphSchema>;

// Body for POST /api/maintenance/orchestrate. `stages` is a subset of the
// canonical ORCHESTRATE_STAGES vocabulary (unknown names 400 here); execution
// order is ALWAYS canonical regardless of body order. Each `options.<leg>`
// object is validated with the SAME schema as the leg's standalone endpoint,
// then forwarded verbatim to the leg service.
const orchestrateSchema = z.object({
  stages: z.array(z.enum(ORCHESTRATE_STAGES)).min(1).optional(),
  options: z
    .object({
      extractPeople: extractPeopleFromCommunicationsSchema.optional(),
      indexEntityIdentifiers: indexEntityIdentifiersSchema.optional(),
      linkCommunications: linkCommunicationsSchema.optional(),
      linkEvents: linkEventsSchema.optional(),
      healSelfCollation: healSelfCollationSchema.optional(),
      materializeEdges: materializeEdgesSchema.optional(),
      extractGraph: extractGraphSchema.optional(),
      geocode: geocodeLocationsSchema.optional(),
      reverseGeocode: geocodeLocationsSchema.optional(),
      estimateLocations: estimateLocationsSchema.optional(),
      mediaDimensions: backfillMediaDimensionsSchema.optional(),
      searchIndex: searchIndexBackfillSchema.optional(),
      backfillSummaries: backfillSummariesSchema.optional(),
    })
    .optional(),
  /** Stop the chain on the first leg error (default false: fail-soft, continue). */
  abortOnError: z.boolean().optional(),
  /** When present, the search_index leg polls the embedded count until drained or timeout. */
  searchIndexDrain: z
    .object({
      timeoutMs: z.coerce
        .number()
        .int()
        .min(1)
        .max(3 * 60 * 60 * 1000)
        .optional(),
    })
    .optional(),
});

type OrchestrateRequest = z.infer<typeof orchestrateSchema>;

interface GeocodeLocationsResponse {
  jobId: string | null;
  estimatedEventCount: number;
  status: 'enqueued' | 'noop';
}

interface BackfillMediaDimensionsResponse {
  jobId: string | null;
  estimatedFileCount: number;
  status: 'enqueued' | 'noop';
}

/** The dedicated PGBoss queue the geocode listener consumes. */
const GEOCODE_QUEUE = 'geocode';

/** Default batch size for the location estimator when the body omits a limit. */
const ESTIMATE_DEFAULT_LIMIT = 500;

/**
 * The `error` line a streamed run ends with when it throws.
 *
 * A database error's own message names internal relations and constraints, or
 * on a connection failure the server's address, and the stream is answered to
 * any account holding a write key. So a database failure is told by its kind
 * and code, and its message goes to the log. Anything else (a service's own
 * message) is passed on as before.
 */
function streamErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const summary = summarizeDatabaseError(err);

  if (summary == null) {
    return message;
  }

  Logger.error(`A streamed maintenance run failed in the database: ${message}`, 'MaintenanceController');

  return summary.kind === 'unavailable'
    ? `The database was unavailable during this run (${summary.code}).`
    : `The database refused a write in this run (SQLSTATE ${summary.code}).`;
}

/**
 * Operator-facing maintenance endpoints. POST /api/maintenance/geocode-locations
 * enqueues a forward-geocode backfill (geodata-plan Phase 1): it counts the
 * candidate events (location_name present, coordinates missing) and emits a
 * {@link GeocodeBatchRequestEvent} onto the geocode queue for the batch listener
 * to process out-of-band.
 */
@UseGuards(JwtOrApiKeyAuthGuard)
// `write` for the whole controller: every route here mutates — backfills,
// sweeps, re-index passes — and until now NONE of them asked about capability,
// so a key the settings UI describes as "Read-only - cannot record or change
// anything" could run all 31. Scope enforcement does not cover this: an
// empty-scope key skips it entirely (apiKeyScopeEnforcement returns early only
// for non-api-key principals), which leaves capability as the only axis, and
// nothing was reading it.
//
// Capability only, no `@RequireScopes`: adding one would newly refuse keys
// carrying some other scope, which is a wider change than #1780 asks for and
// would also pull this controller into apiKeyCapabilityCoverage.test.ts's
// scanned set. The five GET routes below re-declare `read` so a class-level
// `write` does not wrongly refuse a status check.
@RequireCapability(WRITE_CAPABILITY)
// The appliance gateway and the standalone Vite proxy both strip the public
// `/api` prefix before forwarding to Nest. Keep the controller path aligned
// with the path the API actually receives so `/api/maintenance/*` works in
// every supported local and deployed entry point.
@Controller('maintenance')
export class MaintenanceController {
  constructor(
    private readonly signallingEventService: SignallingEventService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly orphanCleanupService: OrphanCleanupService,
    private readonly entityIdentifierBackfillService: EntityIdentifierBackfillService,
    private readonly communicationLinkBackfillService: CommunicationLinkBackfillService,
    private readonly personStubBackfillService: PersonStubBackfillService,
    private readonly eventParticipantBackfillService: EventParticipantBackfillService,
    private readonly healSelfCollationService: HealSelfCollationService,
    private readonly deterministicEdgeBackfillService: DeterministicEdgeBackfillService,
    private readonly relationshipNormalizeService: RelationshipNormalizeService,
    private readonly derivedRelationshipService: DerivedRelationshipService,
    private readonly noteContentFoldService: NoteContentFoldService,
    private readonly graphEnrichmentService: GraphEnrichmentService,
    private readonly graphEnrichmentReviewService: GraphEnrichmentReviewService,
    private readonly searchIndexBackfillService: SearchIndexBackfillService,
    private readonly summaryBackfillService: SummaryBackfillService,
    private readonly embedCoverageTelemetryService: EmbedCoverageTelemetryService,
    private readonly externalIdKindIntegrityService: ExternalIdKindIntegrityService,
    private readonly locationEstimateService: LocationEstimateService,
    private readonly ingestResetService: IngestResetService,
    private readonly maintenanceOrchestratorService: MaintenanceOrchestratorService,
  ) {}

  @Post('geocode-locations')
  async geocodeLocations(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(geocodeLocationsSchema)) body: GeocodeLocationsRequest,
  ): Promise<GeocodeLocationsResponse> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { jobId: null, estimatedEventCount: 0, status: 'noop' };
    }

    // Default batch size follows config.geocoding.batchSize (env GEOCODING_BATCH_SIZE).
    const limit = body.limit ?? config.geocoding.batchSize;
    const retryNull = body.retryNull ?? false;

    // Estimate how many events this batch will touch, capped at the batch limit.
    // Mirror the listener's candidate filter: by default skip rows already
    // tagged virtual; with retryNull they are re-attempted and counted.
    const countQuery = this.dataSource
      .getRepository(EventEntity)
      .createQueryBuilder('event')
      .where('event.user_id = :userId', { userId })
      .andWhere('event.location_name IS NOT NULL')
      .andWhere("btrim(event.location_name) <> ''")
      .andWhere('event.location_coordinates IS NULL');

    if (!retryNull) {
      countQuery.andWhere("COALESCE(event.metadata->>'location_source', '') <> 'virtual'");
    }

    const candidateCount = await countQuery.getCount();

    const estimatedEventCount = Math.min(candidateCount, limit);

    if (estimatedEventCount === 0) {
      return { jobId: null, estimatedEventCount: 0, status: 'noop' };
    }

    const jobIds = await this.signallingEventService.send(
      GeocodeBatchRequestEvent,
      { userId, limit, retryNull },
      { queue: GEOCODE_QUEUE },
    );

    return {
      jobId: jobIds[0] ?? null,
      estimatedEventCount,
      status: jobIds.length > 0 ? 'enqueued' : 'noop',
    };
  }

  /**
   * Rebuild the derived email/phone/name index from existing Person properties
   * and repair/provision the owner's self Person. This is additive and
   * idempotent: source entities are not deleted or merged.
   */
  @Post('index-entity-identifiers')
  async indexEntityIdentifiers(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(indexEntityIdentifiersSchema)) body: IndexEntityIdentifiersRequest,
  ): Promise<EntityIdentifierBackfillResult> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return {
        examined: 0,
        identifiersSeen: 0,
        entitiesWithIdentifiers: 0,
        identifiersIndexed: 0,
        selfEntityId: null,
        errors: [],
      };
    }

    return this.entityIdentifierBackfillService.backfill(userId, { pageSize: body.pageSize });
  }

  /**
   * Reverse-geocode backfill (geodata-plan Phase 2): the inverse of
   * geocode-locations. Counts events that HAVE measured coordinates (photo EXIF
   * / GPS) but no readable location_name, and emits a
   * {@link GeocodeBatchRequestEvent} with direction 'reverse' so the batch
   * listener resolves a place name for each — turning bare map pins into labels.
   * Estimated coordinates are not counted: the listener refuses to name them.
   */
  @Post('reverse-geocode-locations')
  async reverseGeocodeLocations(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(geocodeLocationsSchema)) body: GeocodeLocationsRequest,
  ): Promise<GeocodeLocationsResponse> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { jobId: null, estimatedEventCount: 0, status: 'noop' };
    }

    const limit = body.limit ?? config.geocoding.batchSize;
    const retryNull = body.retryNull ?? false;

    // Candidate set: exactly what GeocodeBatchListener's auto-selection names.
    // Coordinates present and name missing (the inverse of the forward
    // backfill's filter), less what the listener refuses: estimated
    // coordinates, home and work and events with a PlaceId (those are
    // enrich.event_reverse's to name).
    const countQuery = this.dataSource
      .getRepository(EventEntity)
      .createQueryBuilder('event')
      .where('event.user_id = :userId', { userId });
    const { always, autoSelection } = reverseBackfillSql('event');

    for (const predicate of [...always, ...autoSelection]) {
      countQuery.andWhere(predicate);
    }

    const candidateCount = await countQuery.getCount();

    const estimatedEventCount = Math.min(candidateCount, limit);

    if (estimatedEventCount === 0) {
      return { jobId: null, estimatedEventCount: 0, status: 'noop' };
    }

    const jobIds = await this.signallingEventService.send(
      GeocodeBatchRequestEvent,
      { userId, limit, retryNull, direction: 'reverse' },
      { queue: GEOCODE_QUEUE },
    );

    return {
      jobId: jobIds[0] ?? null,
      estimatedEventCount,
      status: jobIds.length > 0 ? 'enqueued' : 'noop',
    };
  }

  /**
   * On-demand `enrich.unfurl` sweep: link previews (title, poster, duration)
   * for Spotify/YouTube/Netflix/etc. content, via oEmbed, Wikidata/Wikipedia
   * and OpenGraph. The stage itself runs automatically — daily, metered, capped
   * per run (`STAGE_SCHEDULES[STAGE_IDS.ENRICH_UNFURL]`) — but a large existing
   * corpus (tens of thousands of plays) takes several days to fully cover at
   * that cap, and this endpoint requests an EXTRA sweep right now rather than
   * waiting for the next scheduled tick.
   *
   * Fire-and-forget, same shape as the importer's own post-push kick
   * (`PushStage.kickUnfurlSweep`): it emits {@link UnfurlSweepRequestEvent},
   * which `UnfurlSweepRequestListener` turns into a
   * `PipelineDispatchService.startSweep` call. No count is estimated up front
   * — the ledger decides what is stale when the sweep actually runs — and a
   * sweep requested while one is already queued collapses onto it
   * (`singletonKey`), so calling this repeatedly is harmless.
   */
  @Post('unfurl-sweep')
  async unfurlSweep(@Context() context: RequestContext): Promise<{ status: 'enqueued' | 'noop' }> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { status: 'noop' };
    }

    await this.signallingEventService.send(
      UnfurlSweepRequestEvent,
      { userId, requestedBy: 'maintenance-api' },
      { queue: UNFURL_SWEEP_QUEUE, singletonKey: `unfurl-sweep:${userId}` },
    );

    return { status: 'enqueued' };
  }

  /**
   * Temporal location-estimation backfill (geodata-plan Phase 3). Fills
   * location_coordinates for coordinate-less physical-presence events from the
   * nearest-in-time real location within a bounded gap (LifeScope-style), so the
   * long tail of unlocated events gets onto the map. Counts the eligible
   * candidates and emits an {@link EstimateLocationBatchRequestEvent}. Run LAST
   * in the maintenance chain (after geocoding) so it only fills what nothing else
   * could resolve. Idempotent — never overwrites real coordinates, never chains
   * an estimate off another estimate.
   */
  /**
   * On-demand `enrich.file_preview` sweep: render the PREVIEW variant for
   * every ORIGINAL image/video of the caller's that has none. The stage runs
   * on its own daily cadence too; this asks for it now — after a connector
   * import whose thumbnails came up blank, say. Idempotent per user: the
   * request queue is `policy: 'short'` keyed on the user, so a second click
   * while one is queued is a no-op.
   */
  @Post('file-preview-sweep')
  async filePreviewSweep(@Context() context: RequestContext): Promise<{ status: 'enqueued' | 'noop' }> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { status: 'noop' };
    }

    await this.signallingEventService.send(
      FilePreviewSweepRequestEvent,
      { userId, requestedBy: 'maintenance-api' },
      { queue: FILE_PREVIEW_SWEEP_QUEUE, singletonKey: `file-preview-sweep:${userId}` },
    );

    return { status: 'enqueued' };
  }

  /**
   * On-demand `enrich.video_playback` sweep: transcode the browser-playable
   * PLAYBACK rendition for every stored video of the caller's whose codec
   * needs one (HEVC etc.) and has none. Same shape and idempotency as
   * `file-preview-sweep`; the sweep serialises the transcodes, so on a large
   * library it runs for an hour or more in the background.
   */
  @Post('video-playback-sweep')
  async videoPlaybackSweep(@Context() context: RequestContext): Promise<{ status: 'enqueued' | 'noop' }> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { status: 'noop' };
    }

    await this.signallingEventService.send(
      VideoPlaybackSweepRequestEvent,
      { userId, requestedBy: 'maintenance-api' },
      { queue: VIDEO_PLAYBACK_SWEEP_QUEUE, singletonKey: `video-playback-sweep:${userId}` },
    );

    return { status: 'enqueued' };
  }

  @Post('estimate-locations')
  async estimateLocations(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(estimateLocationsSchema)) body: EstimateLocationsRequest,
  ): Promise<GeocodeLocationsResponse> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { jobId: null, estimatedEventCount: 0, status: 'noop' };
    }

    const limit = body.limit ?? ESTIMATE_DEFAULT_LIMIT;
    const maxGapHours = body.maxGapHours ?? DEFAULT_MAX_GAP_HOURS;
    const sourceSystems = body.sourceSystems ?? [...DEFAULT_ESTIMATE_SOURCE_SYSTEMS];
    const forced = body.forced === true;

    const candidateCount = await this.locationEstimateService.countCandidates(
      userId,
      sourceSystems,
      Math.round(maxGapHours * 3600),
      forced,
    );
    const estimatedEventCount = Math.min(candidateCount, limit);

    if (estimatedEventCount === 0) {
      return { jobId: null, estimatedEventCount: 0, status: 'noop' };
    }

    const jobIds = await this.signallingEventService.send(
      EstimateLocationBatchRequestEvent,
      { userId, limit, maxGapHours, sourceSystems, forced },
      { queue: ESTIMATE_LOCATION_QUEUE },
    );

    return {
      jobId: jobIds[0] ?? null,
      estimatedEventCount,
      status: jobIds.length > 0 ? 'enqueued' : 'noop',
    };
  }

  /**
   * Media-dimensions backfill. Records `ci.files.width`/`height` for ORIGINAL
   * image/video files that still lack them — the existing corpus, ingested
   * before the preview pass started capturing dimensions. Counts the files with
   * no width that the `enrich.media_dimensions` stage still has work for (no
   * ledger answer at its current version, or a failed probe whose retry is due)
   * and emits a `MediaDimensionsBackfillRequestEvent` for the files-domain
   * listener to process out-of-band. Once recorded, EventType.mediaWidth/
   * mediaHeight and the drawer "Dimensions" row light up with no frontend
   * change. Idempotent + resumable: re-run until estimatedFileCount is 0.
   *
   * The work is the orchestrator's `media_dimensions` leg, called as is, so the
   * endpoint and the nightly leg cannot drift apart again.
   */
  @Post('backfill-media-dimensions')
  async backfillMediaDimensions(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(backfillMediaDimensionsSchema)) body: BackfillMediaDimensionsRequest,
  ): Promise<BackfillMediaDimensionsResponse> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { jobId: null, estimatedFileCount: 0, status: 'noop' };
    }

    return this.maintenanceOrchestratorService.runMediaDimensionsLeg(userId, { limit: body.limit });
  }

  /**
   * People-linking backfill. Resolves communications' raw participant strings
   * (participants_metadata.from / .to) to graph entities via the normalized
   * entity_identifiers index, filling from_entity_id / to_entity_ids where they
   * are NULL. Re-runnable, idempotent (only touches NULL link columns), creates
   * no stub Person entities. Bounded per time-window so it never triggers the
   * all-chunk hypertable scan. Operator-triggered; safe to run repeatedly as new
   * identifiers arrive.
   *
   * PREREQUISITE: the identifier index must be populated. A contact importer
   * (Google Contacts, Apple Contacts, etc.) ordinarily seeds it, but when a
   * corpus lands without one — emails/phones live only in communications — the
   * index is empty and every lookup misses. Run
   * POST /api/maintenance/extract-people-from-communications first to extract
   * stub Person entities + identifiers from the communications themselves; then
   * this endpoint can link the rows to them.
   */
  @Post('link-communications')
  async linkCommunications(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(linkCommunicationsSchema)) body: LinkCommunicationsRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('stream') stream?: string,
    @Headers('accept') accept?: string,
  ): Promise<CommunicationLinkBackfillResult | void> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    const empty: CommunicationLinkBackfillResult = {
      examined: 0,
      fromLinked: 0,
      toLinked: 0,
      edgeDecisionsReopened: 0,
      windows: 0,
      range: null,
    };

    // Opt-in streaming (NDJSON): one {type:'progress'} line per window then a
    // final {type:'result'} line. When NOT requested, behave exactly as before:
    // a single synchronous JSON result. Same JwtOrApiKeyAuthGuard either way.
    if (wantsStream(stream, accept)) {
      return this.streamNdjson<CommunicationLinkBackfillResult>(req, res, async (emit) => {
        if (typeof userId !== 'string') {
          return empty;
        }

        return this.communicationLinkBackfillService.backfill(userId, {
          startTime: body.startTime,
          endTime: body.endTime,
          windowDays: body.windowDays,
          windowLimit: body.windowLimit,
          onProgress: (partial: CommunicationLinkBackfillProgress) => emit({ type: 'progress', ...partial }),
        });
      });
    }

    if (typeof userId !== 'string') {
      return empty;
    }

    return this.communicationLinkBackfillService.backfill(userId, {
      startTime: body.startTime,
      endTime: body.endTime,
      windowDays: body.windowDays,
      windowLimit: body.windowLimit,
    });
  }

  /**
   * Person-stub backfill from communications. Scans
   * `ci.communications.participants_metadata.{from,to,cc,bcc}`, classifies each
   * distinct raw participant as email/phone via the shared normalization rule,
   * and creates a stub Person entity + `ci.entity_identifiers` row for every
   * identifier the index doesn't yet cover. The foundation step that lets
   * /link-communications resolve raw participants to entity_ids on a corpus
   * with no contact-importer history. Idempotent (entities dedupe on the
   * linked-key partial unique index; identifiers dedupe on the unique index).
   * Bounded per time-window for hypertable safety.
   *
   * Run this BEFORE /link-communications. A contact importer that later pushes
   * the same email lands on its own linked_table, so it does not collide with
   * the stubs and the identifier index keeps pointing at whichever Person was
   * created first (a real merge is out of scope; tracked separately).
   */
  @Post('extract-people-from-communications')
  async extractPeopleFromCommunications(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(extractPeopleFromCommunicationsSchema))
    body: ExtractPeopleFromCommunicationsRequest,
  ): Promise<PersonStubBackfillResult> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return {
        examined: 0,
        identifiersSeen: 0,
        identifiersExisting: 0,
        identifiersForgotten: 0,
        peopleCreated: 0,
        identifiersIndexed: 0,
        errors: [],
        windows: 0,
        range: null,
      };
    }

    return this.personStubBackfillService.backfill(userId, {
      startTime: body.startTime,
      endTime: body.endTime,
      windowDays: body.windowDays,
      windowLimit: body.windowLimit,
    });
  }

  /**
   * People-linking backfill for ci.events. Parses organizer + attendee emails
   * out of `event.metadata` (organizerEmail / participants[].email and friends),
   * resolves them against the normalized ci.entity_identifiers index, and fills
   * `organizer_entity_id` / `participant_entity_ids` where they are NULL/empty.
   * Re-runnable, idempotent (only touches NULL/empty link columns), creates no
   * stub Person entities. Run AFTER the entity_identifiers/Person index has been
   * populated so the resolver has something to hit; safe to re-run as more
   * Person identifiers arrive. Operator-triggered.
   */
  @Post('link-events')
  async linkEvents(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(linkEventsSchema)) body: LinkEventsRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('stream') stream?: string,
    @Headers('accept') accept?: string,
  ): Promise<EventParticipantBackfillResult | void> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    const empty: EventParticipantBackfillResult = {
      examined: 0,
      organizersLinked: 0,
      participantsLinked: 0,
      edgeDecisionsReopened: 0,
      pages: 0,
    };

    // Opt-in streaming (NDJSON): one {type:'progress'} line per page then a
    // final {type:'result'} line. When NOT requested, behave exactly as before:
    // a single synchronous JSON result. Same JwtOrApiKeyAuthGuard either way.
    if (wantsStream(stream, accept)) {
      return this.streamNdjson<EventParticipantBackfillResult>(req, res, async (emit) => {
        if (typeof userId !== 'string') {
          return empty;
        }

        return this.eventParticipantBackfillService.backfill(userId, {
          pageSize: body.pageSize,
          onProgress: (partial: EventParticipantBackfillProgress) => emit({ type: 'progress', ...partial }),
        });
      });
    }

    if (typeof userId !== 'string') {
      return empty;
    }

    return this.eventParticipantBackfillService.backfill(userId, {
      pageSize: body.pageSize,
    });
  }

  /**
   * Fold owner-representing Person stubs into the self Person when Autonomy
   * trust allows (`person_self_merge` / hands_off auto). Otherwise counts
   * candidates for Memory → People review. Idempotent; safe to re-run.
   */
  @Post('heal-self-collation')
  async healSelfCollation(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(healSelfCollationSchema)) body: HealSelfCollationRequest,
  ): Promise<HealSelfCollationResult> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return {
        selfEntityId: null,
        trustMode: 'balanced',
        examined: 0,
        merged: 0,
        reviewed: 0,
        skipped: 0,
        errors: [],
        mergedSourceIds: [],
      };
    }

    return this.healSelfCollationService.heal(userId, {
      limit: body.limit,
      dryRun: body.dryRun,
    });
  }

  /**
   * Deterministic edge materialization. Projects the deterministic-edge matrix
   * (communications' from/to link columns, events' organizer/participants/
   * location) into `ci.relationships`, resolving both endpoints through their
   * merge tombstone so edges land on the canonical, deduplicated person/place.
   * This is what makes the graph traversal (which only walks ci.relationships)
   * actually see a person's emails, event attendance, and event locations.
   * Re-runnable and idempotent (directed-uniqueness index + ON CONFLICT DO
   * NOTHING; only new edges are counted / recorded as graph deltas). Run AFTER
   * link-communications / link-events, which fill the columns this projects.
   * Operator-triggered; never auto-run.
   */
  @Post('materialize-edges')
  async materializeEdges(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(materializeEdgesSchema)) body: MaterializeEdgesRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('stream') stream?: string,
    @Headers('accept') accept?: string,
  ): Promise<DeterministicEdgeBackfillResult | void> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    const empty: DeterministicEdgeBackfillResult = { edgesCreated: 0, rules: [] };

    // Opt-in streaming (NDJSON): one {type:'progress'} line per window then a
    // final {type:'result'} line. When NOT requested, a single synchronous JSON
    // result. Same JwtOrApiKeyAuthGuard either way.
    if (wantsStream(stream, accept)) {
      return this.streamNdjson<DeterministicEdgeBackfillResult>(req, res, async (emit) => {
        if (typeof userId !== 'string') {
          return empty;
        }

        return this.deterministicEdgeBackfillService.backfill(userId, {
          startTime: body.startTime,
          endTime: body.endTime,
          windowDays: body.windowDays,
          rules: body.rules,
          onProgress: (partial: DeterministicEdgeBackfillProgress) => emit({ type: 'progress', ...partial }),
        });
      });
    }

    if (typeof userId !== 'string') {
      return empty;
    }

    return this.deterministicEdgeBackfillService.backfill(userId, {
      startTime: body.startTime,
      endTime: body.endTime,
      windowDays: body.windowDays,
      rules: body.rules,
    });
  }

  /**
   * #1947 stage A — rewrite alias relationship types, deactivate IS, stamp
   * bidirectional flags. Idempotent.
   */
  @Post('normalize-relationships')
  async normalizeRelationships(@Context() context: RequestContext) {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { renamed: 0, swapped: 0, deletedIs: 0, bidirectionalStamped: 0 };
    }

    return this.relationshipNormalizeService.normalize(userId);
  }

  /**
   * #1947 stages C–D — L2 aggregates (COMMUNICATES_WITH, FREQUENTS) and
   * household Group reification. Idempotent.
   */
  @Post('derive-relationships')
  async deriveRelationships(@Context() context: RequestContext) {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { communicatesWith: 0, frequents: 0, groupsReified: 0 };
    }

    return this.derivedRelationshipService.derive(userId);
  }

  /**
   * Fold ci.notes into CTI Content nodes (Note→Content, provenance user_created).
   */
  @Post('fold-notes')
  async foldNotes(@Context() context: RequestContext) {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    if (typeof userId !== 'string') {
      return { notesFolded: 0 };
    }

    return this.noteContentFoldService.fold(userId);
  }

  /**
   * Graph-LLM enrichment. Samples the signed-in user's own communications +
   * events, runs the LOCAL Ollama model over the content to extract personal
   * preferences (liked/disliked concepts) and close/family relationships, then
   * writes them into the graph via the idempotent bulkIngestGraph path:
   *   - preferences -> `Concept` nodes (properties.type set to the tool vocab) +
   *     PREFERS/DISLIKES edges from the owner's self entity;
   *   - family relations -> SPOUSE/PARENT_OF/... edges between EXISTING Person
   *     nodes (resolved by name; skipped if a person isn't already in the graph).
   * This is what makes getUserPreferences / getEntertainmentPreferences /
   * getFamilyMembers return data on imported (importer-only) graphs. Re-runnable
   * and idempotent. Operator-triggered; never auto-run.
   */
  @Post('extract-graph')
  async extractGraph(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(extractGraphSchema)) body: ExtractGraphRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('stream') stream?: string,
    @Headers('accept') accept?: string,
  ): Promise<GraphEnrichmentResult | void> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    const unauthenticated: GraphEnrichmentResult = {
      sampledRecords: 0,
      preferencesExtracted: 0,
      familyRelationsExtracted: 0,
      familyRelationsResolved: 0,
      conceptsWritten: 0,
      preferenceEdgesWritten: 0,
      familyEdgesWritten: 0,
      generalEdgesWritten: 0,
      reviewQueued: 0,
      errors: ['extract-graph requires an authenticated user'],
    };

    // Opt-in streaming (NDJSON): one {type:'progress'} line per LLM chunk (incl.
    // failed chunks, so the bar never stalls on an Ollama error) then a final
    // {type:'result'} line. When NOT requested, the response is the existing
    // single synchronous JSON. Same JwtOrApiKeyAuthGuard either way.
    if (wantsStream(stream, accept)) {
      return this.streamNdjson<GraphEnrichmentResult>(req, res, async (emit) => {
        if (typeof userId !== 'string') {
          return unauthenticated;
        }

        return this.graphEnrichmentService.enrich(userId, {
          maxCommunications: body.maxCommunications,
          maxEvents: body.maxEvents,
          model: body.model,
          onProgress: (chunksDone: number, chunksTotal: number, partial: GraphEnrichmentProgressCounts) =>
            emit({ type: 'progress', chunksDone, chunksTotal, ...partial }),
        });
      });
    }

    if (typeof userId !== 'string') {
      return unauthenticated;
    }

    return this.graphEnrichmentService.enrich(userId, {
      maxCommunications: body.maxCommunications,
      maxEvents: body.maxEvents,
      model: body.model,
    });
  }

  /**
   * The review queue `extract-graph` files a batch to instead of discarding it
   * when `PersonalizationService.decideAction` returns `'review'` (hands_off
   * below its auto-promote threshold, or balanced/cautious on any graph
   * connection). Defaults to `status=pending`. `entities`/`relationships` on
   * each row are the exact `bulkIngestGraph` batch the accept endpoint below
   * would replay.
   */
  @Get('graph-enrichment-proposals')
  @RequireCapability(READ_CAPABILITY)
  async listGraphEnrichmentProposals(
    @Context() context: RequestContext,
    @Query(new ValidationPipe(graphEnrichmentProposalsQuerySchema)) query: GraphEnrichmentProposalsQuery,
  ) {
    return this.graphEnrichmentReviewService.findProposals(toServiceContext(context), {
      status: query.status,
      category: query.category,
      limit: query.limit,
      after: query.after,
    });
  }

  /**
   * Accept one pending proposal: replays its `entities`/`relationships` batch
   * through the same `GraphIngestService.ingest` path the auto-apply branch of
   * `extract-graph` uses, then marks it `accepted`. 404s for a proposal that
   * doesn't exist, isn't this user's, or was already resolved.
   */
  @Post('graph-enrichment-proposals/:id/accept')
  async acceptGraphEnrichmentProposal(@Context() context: RequestContext, @Param('id') id: string) {
    const result = await this.graphEnrichmentReviewService.accept(toServiceContext(context), id);

    if (!result) {
      throw new NotFoundException('Graph enrichment proposal not found or already resolved');
    }

    return result;
  }

  /**
   * Reject one pending proposal. Nothing is written to the graph. 404s for a
   * proposal that doesn't exist, isn't this user's, or was already resolved.
   */
  @Post('graph-enrichment-proposals/:id/reject')
  async rejectGraphEnrichmentProposal(@Context() context: RequestContext, @Param('id') id: string) {
    const proposal = await this.graphEnrichmentReviewService.reject(toServiceContext(context), id);

    if (!proposal) {
      throw new NotFoundException('Graph enrichment proposal not found or already resolved');
    }

    return proposal;
  }

  /**
   * One-shot enrichment orchestrator. Runs the requested maintenance legs (all
   * ten by default) back-to-back in canonical order — extract_people →
   * link_communications → link_events → materialize_edges → extract_graph →
   * geocode → reverse_geocode → estimate_locations → media_dimensions →
   * search_index —
   * calling the same leg services as the standalone endpoints, with per-leg
   * option passthrough. Fail-soft by default (a leg error is reported and the
   * chain continues); `abortOnError: true` stops the chain and reports the rest
   * 'skipped'. With `?stream=1` (or Accept: application/x-ndjson) the response
   * is an NDJSON stream of leg-start / leg-progress / leg-result / leg-error /
   * tick / done lines; otherwise a single synchronous JSON summary. One
   * orchestration per user at a time — a second call while one runs is a 409.
   */
  @Post('orchestrate')
  async orchestrate(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(orchestrateSchema)) body: OrchestrateRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('stream') stream?: string,
    @Headers('accept') accept?: string,
  ): Promise<OrchestrateSummary | void> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    const empty: OrchestrateSummary = { ok: false, legs: [], totalDurationMs: 0 };

    // Overlap guard, checked BEFORE the stream headers are committed so the
    // second caller gets a real 409 (inside streamNdjson the 200 has already
    // been written). The service re-checks atomically when it acquires.
    if (typeof userId === 'string' && this.maintenanceOrchestratorService.isRunning(userId)) {
      throw new ConflictException({ error: 'orchestration already running' });
    }

    if (wantsStream(stream, accept)) {
      return this.streamNdjson<OrchestrateSummary>(req, res, async (emit) => {
        if (typeof userId !== 'string') {
          return empty;
        }

        return this.maintenanceOrchestratorService.orchestrate(userId, body, emit);
      });
    }

    if (typeof userId !== 'string') {
      return empty;
    }

    return this.maintenanceOrchestratorService.orchestrate(userId, body);
  }

  /**
   * Search-index hygiene (#2), ORPHAN-CLEANUP phase. Deletes
   * `ci_search.embeddings` / `ci_search.vectors` rows whose `entity_id` no longer
   * exists in its source table (per the entity-source map). Re-runnable and
   * batched so it is safe online; pass `{ "dryRun": true }` to count first.
   * Complements the per-event cascade-delete the search listeners now do on
   * `*RemovedEvent` — this reaps the historical orphans those never covered.
   */
  // Appliance-wide (it walks every user's index rows), so it is the administrator's call,
  // not any signed-in household member's. See ApplianceAdminGuard for the unclaimed-box rule.
  // `full`, not the class-level `write`: it deletes index rows, and `write` is "nothing that
  // deletes".
  @UseGuards(ApplianceAdminGuard)
  @RequireCapability(FULL_CAPABILITY)
  @Post('search-index/cleanup-orphans')
  async cleanupSearchOrphans(
    @Body(new ValidationPipe(cleanupOrphansSchema)) body: CleanupOrphansRequest,
  ): Promise<OrphanCleanupResult> {
    return this.orphanCleanupService.cleanOrphans({
      batchSize: body.batchSize,
      entityTypes: body.entityTypes as IndexableEntity[] | undefined,
      dryRun: body.dryRun,
    });
  }

  /**
   * Search-index hygiene (#2), RESET phase. Truncates BOTH `ci_search` index
   * tables wholesale. A data reset that clears `ci.*` must also do this (or it
   * re-orphans the entire index). Destructive — requires `{ "confirm": true }`.
   */
  // Wipes BOTH search tables for EVERY user. Administrator only, and `full` from an api key:
  // the class-level `write` let an admin's default key wipe the whole index.
  @UseGuards(ApplianceAdminGuard)
  @RequireCapability(FULL_CAPABILITY)
  @Post('search-index/truncate')
  async truncateSearchIndex(
    @Body(new ValidationPipe(truncateSearchIndexSchema)) body: { confirm: true },
  ): Promise<TruncateSearchIndexResult> {
    // The ValidationPipe enforces the `confirm: true` guard; the value isn't otherwise used.
    void body;

    return this.orphanCleanupService.truncateSearchIndex();
  }

  /**
   * Post-load search-index BACKFILL. Bulk ingest writes directly to `ci.<table>`
   * and no longer emits a per-row `*CreatedEvent` (the per-row pgboss fan-out was
   * the dominant cost at import volume), so freshly bulk-loaded rows are not yet
   * embedded. This finds rows with no `ci_search.embeddings` entry and re-emits
   * their create event onto the `search-index` queue ONLY — the existing
   * `*SearchIndexListener` does the (idempotent) embedding + tsvector upsert and
   * the batched-Ollama buffer amortises the embed calls. Re-runnable + incremental.
   * Run it after a bulk import (and after link-communications / extract-graph).
   */
  // Re-embeds across every user; a heavy, appliance-wide job. Administrator only.
  @UseGuards(ApplianceAdminGuard)
  @Post('search-index/backfill')
  async backfillSearchIndex(
    @Body(new ValidationPipe(searchIndexBackfillSchema)) body: SearchIndexBackfillRequest,
  ): Promise<SearchIndexBackfillResult> {
    return this.searchIndexBackfillService.backfill({
      entityTypes: body.entityTypes,
      batchSize: body.batchSize,
      limitPerType: body.limitPerType,
    });
  }

  /**
   * Request the pipeline's search-index sweep for the caller's own rows: the
   * SAME event an import's push stage emits when it finishes
   * (`SearchIndexBackfillRequestEvent`, consumed by the pipeline domain's
   * `SearchIndexSweepRequestListener`), for every type the pipeline indexes
   * unless `entityTypes` narrows it. The sweep re-runs each index stage whose
   * recorded version is behind the current one, which is how a corpus picks up
   * a bumped stage without waiting for the next import — the way
   * `ci_search.mobile_search_documents` (20261019212935) reaches an existing install.
   *
   * Per-user by design, like every pipeline sweep, so no admin guard: a user
   * re-indexing their own rows is local Postgres work. `search-index/backfill`
   * above is the other lane — rows the pipeline has never seen.
   */
  @Post('search-index/sweep')
  async requestSearchIndexSweep(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(searchIndexSweepSchema)) body: { entityTypes?: string[] },
  ): Promise<{ jobId: string | null; userId: string; entityTypes: string[] }> {
    const { userId } = toServiceContext(context);
    const entityTypes = body.entityTypes ?? PIPELINE_INDEXED_ENTITIES;

    const jobIds = await this.signallingEventService.send(
      SearchIndexBackfillRequestEvent,
      { userId, entityTypes, requestedBy: 'maintenance:search-index/sweep' },
      { queue: SEARCH_INDEX_BACKFILL_QUEUE },
    );

    return { jobId: jobIds[0] ?? null, userId, entityTypes };
  }

  /**
   * Historical summary backfill. `ci.summary`'s hourly/daily/weekly/monthly
   * functions only ever run against "now" (see PythonFunctionCrons), so
   * bulk-imported content dated before a user's onboarding never gets a
   * summary — this dispatches one summary job per missing UTC hour/day/week/
   * month in range, draining each level before cascading to the next (a
   * rollup needs its children to already exist). Re-runnable and idempotent;
   * see SummaryBackfillService for why it deliberately does not touch the
   * dossier. With no range given it derives one from the user's own activity,
   * capped at `maxDays` (default 400) — call again with `startTime` advanced
   * to cover a wider span. Can run for a long time on a wide range; opt into
   * `?stream=1` (or Accept: application/x-ndjson) for per-phase progress.
   */
  @Post('backfill-summaries')
  async backfillSummaries(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(backfillSummariesSchema)) body: BackfillSummariesRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('stream') stream?: string,
    @Headers('accept') accept?: string,
  ): Promise<SummaryBackfillResult | void> {
    const serviceContext = toServiceContext(context);
    const userId = serviceContext.userId;

    const empty: SummaryBackfillResult = {
      range: null,
      daysWithActivity: 0,
      daysAlreadySummarized: 0,
      daysWithoutLandedHourly: [],
      truncated: false,
      hourly: { enqueued: 0, deduped: 0, landed: 0, expected: 0, drained: true },
      daily: { enqueued: 0, deduped: 0, landed: 0, expected: 0, drained: true },
      weekly: { enqueued: 0, deduped: 0, landed: 0, expected: 0, drained: true },
      monthly: { enqueued: 0, deduped: 0, landed: 0, expected: 0, drained: true },
    };

    if (wantsStream(stream, accept)) {
      return this.streamNdjson<SummaryBackfillResult>(
        req,
        res,
        async (emit) => {
          if (typeof userId !== 'string') {
            return empty;
          }

          return this.summaryBackfillService.backfill(userId, {
            startTime: body.startTime,
            endTime: body.endTime,
            maxDays: body.maxDays,
            drainTimeoutMs: body.drainTimeoutMs,
            onProgress: (partial: SummaryBackfillProgressEvent) => emit({ type: 'progress', ...partial }),
          });
        },
        { heartbeatMs: SUMMARY_BACKFILL_HEARTBEAT_MS },
      );
    }

    if (typeof userId !== 'string') {
      return empty;
    }

    return this.summaryBackfillService.backfill(userId, {
      startTime: body.startTime,
      endTime: body.endTime,
      maxDays: body.maxDays,
      drainTimeoutMs: body.drainTimeoutMs,
    });
  }

  /**
   * Stage-6 embed-drain gauge (import-progress redesign, plan items 21-23). The
   * /search-index/backfill sweep returns `enqueued` (rows QUEUED on the
   * `search-index` pgboss queue), but the embeds drain out-of-band as the
   * listeners run. The importer polls THIS endpoint to drive its stage-6 bar from
   * a real embedded count instead of leaving it indeterminate: it reads the total,
   * subtracts a baseline taken right after the sweep, and animates toward `enqueued`.
   *
   * Returns the number of `ci_search.embeddings` rows, optionally restricted to the
   * CSV `?types=` (BACKFILLABLE_ENTITIES vocab). The count is GLOBAL — not
   * user-scoped — to mirror the backfill it tracks (which re-emits across all
   * users' un-indexed rows). The leading column of the table's
   * `UNIQUE (entity_type, entity_id)` index is `entity_type`, so the GROUP BY (and
   * the type filter) is index-served. Best-effort by contract: the importer
   * degrades gracefully if this is absent/erroring.
   */
  @Get('search-index/embedded-count')
  @RequireCapability(READ_CAPABILITY)
  async embeddedCount(
    @Query(new ValidationPipe(embeddedCountQuerySchema)) query: EmbeddedCountQuery,
  ): Promise<EmbeddedCountResponse> {
    const types = query.types && query.types.length > 0 ? query.types : undefined;

    const builder = this.dataSource
      .getRepository(EmbeddingEntity)
      .createQueryBuilder('embedding')
      .select('embedding.entityType', 'entityType')
      .addSelect('COUNT(*)', 'count')
      .groupBy('embedding.entityType');

    if (types) {
      builder.where('embedding.entityType IN (:...types)', { types });
    }

    const rows = await builder.getRawMany<{ entityType: string; count: string }>();

    const perType: Record<string, number> = {};
    let count = 0;
    for (const row of rows) {
      // COUNT(*) comes back as a bigint string from the pg driver.
      const n = Number(row.count);
      perType[row.entityType] = n;
      count += n;
    }

    return { count, perType };
  }

  /**
   * Embed-coverage telemetry (memory-and-search plan gap G2 / issue #1239). For
   * each search `entity_type`, reports how many source rows exist (`total`), how
   * many carry a `ci_search.embeddings` row (`embedded`), and the ratio in
   * [0, 1]. `alarms` lists the types with source rows but zero embeddings — the
   * coverage holes PR #1605 found by hand (e.g. content 0/366,862, event 6.5%).
   *
   * Pure observability: no writes, no retrieval-path change. Counts are GLOBAL
   * (not user-scoped), matching /search-index/embedded-count. Optional CSV
   * `?types=content,event` narrows the measurement; unknown tokens are ignored.
   * A metrics scraper can poll this and page on a non-empty `alarms`.
   */
  @Get('search/coverage')
  @RequireCapability(READ_CAPABILITY)
  async searchCoverage(
    @Query(new ValidationPipe(coverageQuerySchema)) query: CoverageQuery,
  ): Promise<EmbedCoverageReport> {
    const types = query.types && query.types.length > 0 ? query.types : undefined;

    return this.embedCoverageTelemetryService.computeCoverage(types);
  }

  /**
   * Integrity check for the `ci.content.external_id_kind` discriminator
   * (defect F22): every row stamped `'file'` must resolve against `ci.files`.
   *
   * `external_id` holds either a `ci.files.id` or an opaque source-native
   * reference, and no FK can enforce the difference while both live in one
   * column — so the stamp is the only contract, and until now nothing checked
   * it. That is how migration 20260818215331 shipped an "everything that is not
   * Spotify is a file id" rule that labelled every Amazon Music / Audible /
   * Kindle / Prime Video URI as a file id.
   *
   * `orphanFileRows` is the assertion; `malformedFileRows` is the subset that
   * is not even UUID-shaped, which distinguishes a mislabel (a URI stamped
   * 'file' — run migration 20260818235804) from a dangling-but-plausible id (a
   * file row that was deleted). Pure observability: no writes, counts are
   * GLOBAL, matching /search/coverage.
   *
   * Appliance-wide, so the administrator's (ApplianceAdminGuard): its `sample`
   * lists other accounts' content ids and external ids (Audible / Kindle URIs
   * among them), which any signed-in account or read key used to receive.
   */
  @UseGuards(ApplianceAdminGuard)
  @Get('content/external-id-kind')
  @RequireCapability(READ_CAPABILITY)
  async contentExternalIdKindIntegrity(): Promise<ExternalIdKindIntegrityReport> {
    return this.externalIdKindIntegrityService.check();
  }

  /**
   * Ingest observability snapshot: row counts of the bulk-ingest destination
   * tables plus the search-index side (embeddings + skip markers per type, and
   * the search-index queue depth from pgboss). One call answers "did the import
   * land, and how far along is the index?" — the plain count(*) on the
   * communications hypertable is ~1-2s at 1M rows, acceptable for an ops
   * endpoint hit by hand or a poller.
   */
  @Get('ingest-status')
  @RequireCapability(READ_CAPABILITY)
  async ingestStatus(): Promise<IngestStatusResponse> {
    const [tableRows, embeddingRows, skipRows, queueRows] = await Promise.all([
      this.dataSource.query<
        Array<{
          communications: string;
          events: string;
          content: string;
          objects: string;
          browser_activity: string;
        }>
      >(
        `SELECT
           (SELECT count(*) FROM ci.communications)   AS communications,
           (SELECT count(*) FROM ci.events)           AS events,
           (SELECT count(*) FROM ci.content)          AS content,
           (SELECT count(*) FROM ci.objects)        AS objects,
           (SELECT count(*) FROM ci.browser_activity) AS browser_activity`,
      ),
      this.dataSource.query<Array<{ entity_type: string; count: string }>>(
        `SELECT entity_type, count(*) AS count FROM ci_search.embeddings GROUP BY entity_type`,
      ),
      this.dataSource.query<Array<{ entity_type: string; count: string }>>(
        `SELECT entity_type, count(*) AS count FROM ci_search.index_skips GROUP BY entity_type`,
      ),
      this.dataSource.query<Array<{ state: string; count: string }>>(
        `SELECT state, count(*) AS count
           FROM pgboss.job
          WHERE name = 'search-index' AND state IN ('created', 'active', 'failed')
          GROUP BY state`,
      ),
    ]);

    const toByType = (rows: Array<{ entity_type: string; count: string }>) =>
      Object.fromEntries(rows.map((row) => [row.entity_type, Number(row.count)]));

    const queue = { created: 0, active: 0, failed: 0 };
    for (const row of queueRows) {
      queue[row.state as keyof typeof queue] = Number(row.count);
    }

    const tables = tableRows[0];

    return {
      tables: {
        communications: Number(tables?.communications ?? 0),
        events: Number(tables?.events ?? 0),
        content: Number(tables?.content ?? 0),
        objects: Number(tables?.objects ?? 0),
        browser_activity: Number(tables?.browser_activity ?? 0),
      },
      searchIndex: {
        embeddingsByType: toByType(embeddingRows),
        skipsByType: toByType(skipRows),
        queue,
      },
      at: new Date().toISOString(),
    };
  }

  /**
   * Guarded full ingest reset. Truncates (one transaction) every bulk-ingest
   * destination table, the communications dedup table in lockstep with the
   * hypertable (TRUNCATE skips the AFTER DELETE trigger — leaving it populated
   * is the "0 comms on re-import" incident), the whole ci_search index
   * (embeddings/vectors/index_skips), and deletes the not-yet-run search-index
   * queue jobs. Requires the exact confirm literal. Returns counts-before per
   * table. The importer's own watermark (`ci_server.last_push`) must be reset
   * separately; see db/postgres/INGEST_RESET_RUNBOOK.md.
   *
   * It truncates, so it cannot take one user's rows and leave another's. The
   * service therefore REFUSES when any table it would clear still holds another
   * account's data, checked inside the reset's own transaction; the confirm
   * literal proves the caller meant it, not that they were entitled to
   * everyone else's memory. The caller's uploaded files, document chunks, chat
   * attachments, reminders, capture log and planning candidates go with it,
   * because they hang off the cleared rows (see IngestResetService).
   */
  // `full`, not the class-level `write`: this one TRUNCATES. `capabilityAllows`
  // refuses anything that removes data below `full`, which is the same line
  // `memory.forget` sits behind — a read-only key being able to truncate its
  // own ingested data was the sharpest instance of the gap #1780 describes.
  // The confirm literal proves intent; it was never an authorization check.
  //
  // Administrator only. The appliance has an admin role now, and a wipe of
  // whole tables is the operator's call, not any household member's.
  @UseGuards(ApplianceAdminGuard)
  @Post('ingest/reset')
  @RequireCapability(FULL_CAPABILITY)
  async resetIngest(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(ingestResetSchema)) body: { confirm: 'RESET_ALL_INGESTED_DATA' },
  ): Promise<IngestResetResult> {
    // The ValidationPipe enforces the confirm literal; the value isn't otherwise used.
    void body;

    const { userId } = toServiceContext(context);

    if (typeof userId !== 'string') {
      throw new BadRequestException('An authenticated user is required to reset ingested data');
    }

    return this.ingestResetService.reset({ userId });
  }

  /**
   * Shared NDJSON streamer for the opt-in streaming maintenance endpoints. Writes
   * one JSON line per `emit(...)` call (the per-tick {type:'progress'} frames),
   * then a final {type:'result', ...result} line, then ends the response. Runs
   * the work via `@Res({ passthrough: false })`-style manual writes; the handler
   * returns `void` so Nest does not also try to serialize a body. With
   * `heartbeatMs` it also writes a `{type:'tick', at}` line that often until the
   * result, for work that can go quiet for longer than the gateway waits.
   */
  private async streamNdjson<TResult extends object>(
    req: Request,
    res: Response,
    run: (emit: (line: Record<string, unknown>) => void) => Promise<TResult>,
    options: { heartbeatMs?: number } = {},
  ): Promise<void> {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();

    let clientGone = false;
    req.on('close', () => {
      clientGone = true;
    });

    const emit = (line: Record<string, unknown>) => {
      if (clientGone || res.writableEnded) {
        return;
      }

      res.write(`${JSON.stringify(line)}\n`);
    };

    const heartbeat =
      options.heartbeatMs != null
        ? setInterval(() => emit({ type: 'tick', at: new Date().toISOString() }), options.heartbeatMs)
        : undefined;
    heartbeat?.unref?.();

    try {
      const result = await run(emit);
      emit({ type: 'result', ...result });
    } catch (err) {
      emit({ type: 'error', error: streamErrorMessage(err) });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) {
        res.end();
      }
    }
  }
}

/**
 * A request opts into NDJSON streaming via `?stream=1` (any truthy-ish value
 * except '0'/'false') OR an `Accept: application/x-ndjson` header. Anything else
 * (the default) gets the back-compat synchronous JSON response.
 */
function wantsStream(stream: string | undefined, accept: string | undefined): boolean {
  if (typeof stream === 'string' && stream !== '' && stream !== '0' && stream !== 'false') {
    return true;
  }

  return typeof accept === 'string' && accept.toLowerCase().includes('application/x-ndjson');
}
