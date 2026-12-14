import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  In,
  IsNull,
  Repository,
  type EntityManager,
  type FindOptionsWhere,
  type ObjectLiteral,
  type SelectQueryBuilder,
  type WhereExpressionBuilder,
} from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { type ServiceContext, SYSTEM_USER, type UserServiceContext } from '@ci/common/context';
import {
  type HourlyActivityOptions,
  touchedHourlyBucketsSql,
  type BulkInsertResult,
  appendRecordSources,
  bulkInsertIdempotent,
  INGEST_REFRESH_COLUMNS,
  keysetPaginate,
  keysetSeek,
  type KeysetPageArgs,
  type KeysetCountOptions,
  type KeysetPage,
  type OwnedLink,
  OWNED_TABLES,
  refuseForeignLinks,
  refuseForeignLinksByRow,
} from '@ci/common/persistence';
import { EventService } from '@ci/domains/events';
import { FileRemovedEvent } from '@ci/domains/files/events';
import { ContentCreatedEvent, ContentRemovedEvent, ContentUpdatedEvent } from '@ci/domains/memory/events';
import type { EntityIdentifier, IndexableEntity } from '@ci/domains/search-next';

import { BaseEntity } from '../entities/BaseEntity';
import { ContentBaseEntity } from '../entities/ContentBaseEntity';
import { Content, ContentEntity } from '../entities/ContentEntity';
import { EventEntity } from '../entities/EventEntity';
import { classifyExternalId, EXTERNAL_ID_UUID_SHAPE } from '../externalIdKind';
import { ledgerPlatform } from '../identity';
import { CreateContentDto, SearchContentDto, UpdateContentDto } from '../types';

import { CalendarEventService } from './CalendarEventService';
import {
  MEDIA_KINDS_SQL,
  PLATFORMS_SQL,
  UNLEDGERED_SOURCE_SYSTEMS_SQL,
  contentTypeFilterSql,
  contentTypeOptions,
  distinctColumnSql,
  effectiveSourceSystemPredicate,
  noteMirrorSql,
} from './contentFacetsSql';
import { type PurgedContentAggregates, purgeContentAggregates, purgeFilesWrappedBy } from './contentPurge';
import { CtiAggregate, detailChanged } from './CtiAggregate';
import { drainStoredObjectDeletes, STORED_OBJECTS, type StoredObjects } from './filePurge';
import { GraphDeltaWriter, changedFieldsBetween } from './GraphDeltaWriter';
import { clearHbpeLinks, deleteEdges, deleteLedgerRows } from './purgeTeardown';
import { nothingWrapped } from './wrappedFilePurge';

/** The provenance triple shared by a content row and the event it auto-links to. */
/** Scoped filter for {@link ContentService.findPage}: the content library's pickers. */
export interface FindContentsFilter {
  /** Free text: a case-insensitive substring of the title, the text or the URL. */
  query?: string;
  /**
   * Content type options to keep — the values `contentFacets.types` offers:
   * raw `ci.content.type` values (post, note, like, …) and, for `media` rows,
   * the kind their mimetype says (image, video, audio, or `media` for the
   * rest). See contentFacetsSql.contentTypeFilterSql.
   */
  types?: string[];
  /** `ci.content.mimetype` values to keep. */
  mimetypes?: string[];
  /** `ci.content.source_system` values to keep — the How filter. */
  sourceSystems?: string[];
}

/** What the library's pickers can offer — see {@link ContentService.getFacets}. */
export interface ContentFacets {
  types: string[];
  mimetypes: string[];
  sourceSystems: string[];
}

type Triple = { sourceType: string; sourceSystem: string | null; sourceId: string };

/**
 * Stable string key for a triple, matching the NULL-safe semantics of the lookup
 * below (a null source_system is its own bucket). Used to join input rows to the
 * events fetched in one set-based query.
 */
const tripleKey = (t: Triple): string => `${t.sourceType}\u0000${t.sourceSystem ?? ''}\u0000${t.sourceId}`;

/**
 * Hourly UTC per-user content count. Declared locally so this domain carries
 * no dependency on aggregating consumers; they enforce the shape structurally
 * where they consume it.
 */
export interface HourlyContentCount {
  userId: string;
  bucketStart: Date;
  count: number;
}

/**
 * The events a write names explicitly, for {@link refuseForeignLinks}. `ci.content.event_id`'s key
 * only asks that the event exists. The link made from a matching triple needs no check: it is
 * looked up among the caller's own events.
 */
function contentLinks(rows: readonly CreateContentDto[]): OwnedLink[] {
  return [
    {
      field: 'event_id',
      table: 'ci.events',
      key: 'event_id',
      ownerColumn: 'user_id',
      ids: rows.map((row) => row.event?.id),
    },
    fileLink(
      rows.map((row) =>
        wrappedFileId(row.external_id, row.external_id_kind ?? classifyExternalId(row.external_id)),
      ),
    ),
  ];
}

/**
 * The stored file a content row would wrap, given its `external_id` and the kind it is written with, or
 * `undefined` when it wraps none. The same rule the purge applies when it decides what a row wraps
 * (`planWrappedFiles`): a uuid-shaped id whose kind is `'file'` or unclassified, and never one marked
 * `'external_uri'`. Lower case, because a file's id is, and the cast to a uuid accepts capitals.
 */
function wrappedFileId(
  externalId: string | null | undefined,
  kind: string | null | undefined,
): string | undefined {
  if (!externalId || !EXTERNAL_ID_UUID_SHAPE.test(externalId) || (kind != null && kind !== 'file')) {
    return undefined;
  }

  return externalId.toLowerCase();
}

/**
 * The files a write would have content wrap, for {@link refuseForeignLinks}. A content row that wraps a
 * file is what decides that the file goes when the content is deleted (`ContentService.remove`, `purge`),
 * and the purge only ever takes the deleter's own files; but a row that wrapped somebody else's file
 * would still show it, and keep it in use. So a writer may only point content at a file of its own. An
 * id that names no file passes ({@link OwnedLink.unknownIdsPass}): a remote platform's own id can be a
 * uuid too.
 */
function fileLink(ids: ReadonlyArray<string | undefined>): OwnedLink {
  return { field: 'external_id', ...OWNED_TABLES.files, ids, unknownIdsPass: true };
}

/**
 * Spanning-aggregate service for the content CTI split: content is ONE logical
 * entity persisted as a `ci.entities` base row (discriminated 'Content',
 * see {@link ContentBaseEntity}) plus a `ci.content` detail row sharing the same
 * uuid. The base row is the SOLE owner of `title` (stored as `name`); the detail
 * row carries body/url/mimetype. Writes touch both rows in one transaction;
 * reads compose the egress {@link Content} from the pair with one batched
 * base-row fetch.
 */
/**
 * {@link effectiveSourceSystemPredicate} for the query builder: rows whose
 * effective source system is in the named `IN` parameter.
 */
function effectiveSourceSystemSql(alias: string, param: string): string {
  return effectiveSourceSystemPredicate(alias, (expression) => `${expression} IN (:...${param})`);
}

/**
 * How long one user's unledgered-source-system arm is remembered. Long enough
 * that a library browse (every page load asks) pays the anti-join once, short
 * enough that a re-import that ledgers legacy rows shows up within minutes.
 */
const UNLEDGERED_TTL_MS = 5 * 60_000;

/**
 * The `source_type`, `event_type` and `category` of the event a phone capture dates its file with. The
 * same values as `CAPTURE_SOURCE_TYPE`, `CAPTURE_EVENT_TYPE` and `CAPTURE_EVENT_CATEGORY` in
 * `CaptureContentListener`, which imports this service and so can't be imported here. `source_type`
 * alone is not enough: `POST /v1/events` stamps `capture` on every event a client sends without one,
 * with the client's payload as its metadata.
 */
const CAPTURE_EVENT_SOURCE_TYPE = 'capture';
const CAPTURE_EVENT_TYPE = 'media';
const CAPTURE_EVENT_CATEGORY = 'capture';

/** The event a removed item hung off and whose files may go: what {@link ContentService.purgeCaptureEvent} checks. */
interface RemovedItemEvent {
  eventId: string;
  ownerId: string;
}

/**
 * Of these events, the ones that are still nothing but a phone capture's, once the purge has locked them
 * ({@link ContentService.purgeCaptureEvent}). An event is, when all of these hold:
 *
 *  - it is the owner's, a capture made it (`source_type`, `event_type` and `category`) and it names one
 *    of the files the delete took;
 *  - no content row and no file is still linked to it;
 *  - nobody has put people, an organizer or a task on it. Nobody has nested it under another event or
 *    another event under it. No live link to it was made by hand either. The edges
 *    `deterministicEdgeMatrix` derives from the rows (a content row's `DOCUMENTS`, the place's
 *    `LOCATED_AT`) carry `derived_from` and say nothing the rows don't, so they don't count;
 *  - nothing but a capture delivered it: an import or a connection that ledgered the same event keeps it;
 *  - nobody has edited it: the title and times are still the ones the capture gave it (`source_title`,
 *    `source_start_time` and `source_end_time`, which only a re-delivery of the same file moves along),
 *    there is no description, no tag or category and it is not locked. No pipeline stage writes those
 *    on a capture event. A place is not checked: the geocoder sets the same place columns a person does
 *    and leaves no mark a person's edit can be told from.
 */
async function captureEventsStillTheirOwn(
  manager: EntityManager,
  eventIds: string[],
  ownerId: string,
  deletedFileIds: string[],
): Promise<string[]> {
  const rows: Array<{ event_id: string }> = await manager.query(
    `SELECT e.event_id
       FROM ci.events e
       JOIN ci.entities b ON b.entity_id = e.event_id
      WHERE e.event_id = ANY($1::uuid[])
        AND e.user_id = $2
        AND e.source_type = $3
        AND e.event_type = $5
        AND e.category = $6
        AND e.metadata ->> 'FileId' = ANY($4::text[])
        AND cardinality(COALESCE(e.participant_entity_ids, '{}')) = 0
        AND e.organizer_entity_id IS NULL
        AND e.task_id IS NULL
        AND e.parent_event_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ci.events k WHERE k.parent_event_id = e.event_id)
        AND NOT EXISTS (SELECT 1 FROM ci.content c WHERE c.event_id = e.event_id)
        AND NOT EXISTS (SELECT 1 FROM ci.files f WHERE f.event_id = e.event_id)
        AND NOT EXISTS (
              SELECT 1 FROM ci.relationships r
               WHERE (r.from_entity_id = e.event_id OR r.to_entity_id = e.event_id)
                 AND r.is_active IS NOT FALSE
                 AND NOT (COALESCE(r.properties, '{}'::jsonb) ? 'derived_from'))
        AND NOT EXISTS (
              SELECT 1 FROM ci.record_sources s
               WHERE s.user_id = e.user_id
                 AND s.record_table = 'events'
                 AND s.record_id = e.event_id
                 AND s.source_type <> $3)
        AND b.name IS NOT DISTINCT FROM e.source_title
        AND e.start_time IS NOT DISTINCT FROM e.source_start_time
        AND e.end_time IS NOT DISTINCT FROM e.source_end_time
        AND btrim(COALESCE(b.description, '')) = ''
        AND cardinality(COALESCE(e.tags, '{}')) = 0
        AND e.is_locked IS NOT TRUE
        AND NOT EXISTS (SELECT 1 FROM ci_search.entity_tag t WHERE t.entity_id = e.event_id)
        AND NOT EXISTS (SELECT 1 FROM ci_search.entity_categories g WHERE g.entity_id = e.event_id)`,
    [
      eventIds,
      ownerId,
      CAPTURE_EVENT_SOURCE_TYPE,
      deletedFileIds,
      CAPTURE_EVENT_TYPE,
      CAPTURE_EVENT_CATEGORY,
    ],
  );

  return rows.map((row) => row.event_id);
}

@Injectable()
export class ContentService {
  private readonly aggregate: CtiAggregate<ContentEntity, ContentBaseEntity>;

  private readonly unledgeredCache = new Map<string, { values: string[]; expiresAt: number }>();

  private readonly logger = new Logger(ContentService.name);

  constructor(
    @InjectRepository(ContentEntity)
    private readonly contentRepository: Repository<ContentEntity>,
    @InjectRepository(ContentBaseEntity)
    private readonly contentBaseRepository: Repository<ContentBaseEntity>,
    @InjectRepository(EventEntity)
    private readonly eventRepository: Repository<EventEntity>,
    private readonly eventService: EventService,
    private readonly graphDeltaWriter: GraphDeltaWriter,
    /**
     * The object store, which {@link purge} deletes the stored files of a photo from. Optional so that a
     * service built without one still does everything else; a purge that would have to delete stored
     * bytes and has no store is refused before it changes anything.
     */
    @Optional() @Inject(STORED_OBJECTS) private readonly storedObjects?: StoredObjects,
    /**
     * What purges the event a phone capture made for a file, once deleting the item has taken the
     * file ({@link purgeCaptureEvent}). Optional so that suites can build the service by hand; one
     * built without it leaves that event, as the service did before.
     */
    @Optional() private readonly calendarEvents?: CalendarEventService,
  ) {
    this.aggregate = new CtiAggregate({
      detailRepository: this.contentRepository,
      detailEntity: ContentEntity,
      baseEntity: ContentBaseEntity,
      baseRepository: this.contentBaseRepository,
      linkedTable: 'content',
      scopedWhere: (context, id) => ({
        id,
        ...(context.userId !== SYSTEM_USER && {
          user: { id: context.userId },
        }),
      }),
    });
  }

  /**
   * Composes egress content from detail rows plus one batched fetch of their
   * base rows (the owners of title), preserving input order.
   */
  private composeMany(entities: ContentEntity[]): Promise<Content[]> {
    return this.aggregate.composeMany(entities, (entity, base) => ContentEntity.toEgressType(entity, base));
  }

  /**
   * Map a CreateContentDto onto ContentEntity columns (title stays on the base
   * row).
   *
   * `external_id_kind` is stamped HERE, not by the callers, because this is the
   * one choke point every write path funnels through: `create` (GraphQL
   * createContent, ETL transforms) and `createManyDetailed` (the importer's
   * PushStage, the /v1/contents bulk plane, GraphQL createContents) both build
   * their entities from this method. A caller that knows what it is writing
   * still wins — the importer stamps 'file' for an uploaded blob and
   * 'external_uri' for a source URI, and the ETL transforms stamp
   * SOURCE_NATIVE_EXTERNAL_ID_KIND for a bare platform id that no shape test
   * could recognise. Everything else falls back to `classifyExternalId`, so a
   * write path nobody has updated (and any future one) still produces a
   * classified row instead of depending on the next backfill migration.
   */
  private toDetailFields(
    item: CreateContentDto,
    id: string,
    context: UserServiceContext,
    event?: { id: string },
  ): ContentEntity {
    return this.contentRepository.create({
      id,
      type: item.type,
      text: item.text ?? undefined,
      url: item.url ?? undefined,
      mimetype: item.mimetype ?? undefined,
      externalId: item.external_id ?? undefined,
      externalIdKind: item.external_id_kind ?? classifyExternalId(item.external_id) ?? undefined,
      sourceUrl: item.source_url ?? undefined,
      sourceData: item.source_data ?? undefined,
      sourceType: item.source_type ?? undefined,
      sourceSystem: item.source_system ?? undefined,
      sourceId: item.source_id ?? undefined,
      connectionId: item.connection_id ?? undefined,
      // Both mappings of `event_id`, from the one value, so the save cannot be handed two.
      event,
      eventId: event?.id,
      userId: context.userId,
    });
  }

  /**
   * The identity-pair lookup shared by the find-before-insert check and
   * the race-loss fallback in {@link create} — mirrors
   * EventService.createOne's sourceWhere / CommunicationService's. Matches
   * (source_system, source_id) only: source_type is provenance, and a row
   * written by the other pipeline is a hit
   * (docs/design/cross-pipeline-identity.md).
   */
  private sourceWhereFor(
    context: UserServiceContext,
    item: Pick<CreateContentDto, 'source_type' | 'source_system' | 'source_id'>,
  ): FindOptionsWhere<ContentEntity> | null {
    return item.source_id
      ? {
          userId: context.userId,
          sourceSystem: item.source_system ?? IsNull(),
          sourceId: item.source_id,
        }
      : null;
  }

  async create(
    context: UserServiceContext,
    data: CreateContentDto | CreateContentDto[],
    options?: { emitCreated?: boolean },
  ): Promise<Content[]> {
    const isSingle = !Array.isArray(data);
    const dataArray: CreateContentDto[] = isSingle ? [data] : data;
    // Bulk ingest (createMany) passes emitCreated:false: at import volume the
    // per-row ContentCreatedEvent pgboss fan-out was the dominant cost, so search
    // indexing for bulk-loaded rows is deferred to the post-load batch embed
    // (POST /api/maintenance/search-index/backfill). Interactive create() still emits.
    const emitCreated = options?.emitCreated ?? true;

    await refuseForeignLinks(
      this.contentRepository.manager,
      context.userId,
      contentLinks(dataArray),
      'content',
    );

    // TODO: Some of these can fail, we need to return partial success here?
    return Promise.all(
      dataArray.map(async (item) => {
        // Idempotency: re-sending an existing (source_type, source_system,
        // source_id) triple must return the existing row instead of hitting
        // content_source_identity_uniq's unhandled 23505 — this per-row path
        // (GitHub/Reddit ETL transforms, MemoryController) has no ON CONFLICT
        // handling of its own, unlike createMany's set-based upsert.
        const sourceWhere = this.sourceWhereFor(context, item);
        if (sourceWhere) {
          const existing = await this.contentRepository.findOne({ where: sourceWhere });
          if (existing) {
            await this.ledgerArrival(context, existing.id, item);

            return this.composeOneExisting(existing);
          }
        }

        const id = item.id ?? uuidv7();

        let contentResult: ContentEntity;
        try {
          contentResult = await this.contentRepository.manager.transaction(async (manager) => {
            await manager.getRepository(ContentBaseEntity).save(
              this.aggregate.createBaseRow(manager, {
                id,
                userId: context.userId,
                name: item.title ?? null,
                description: null,
              }),
            );

            const detail = this.toDetailFields(item, id, context, item.event);
            const saved = await manager.getRepository(ContentEntity).save(detail);

            await this.graphDeltaWriter.entityCreated({
              entityId: id,
              entityType: 'Content',
              name: item.title ?? null,
              ownerUserId: context.userId,
              changeSource: 'ContentService.create',
              changedByUserId: typeof context.userId === 'string' ? context.userId : null,
              manager,
            });

            return saved;
          });
        } catch (err) {
          // Lost a race to a concurrent insert of the same triple — fetch and
          // return the winner rather than surfacing the raw 23505.
          if (sourceWhere && (err as { code?: string })?.code === '23505') {
            const existing = await this.contentRepository.findOne({ where: sourceWhere });
            if (existing) {
              await this.ledgerArrival(context, existing.id, item);

              return this.composeOneExisting(existing);
            }
          }

          throw err;
        }

        await this.ledgerArrival(context, contentResult.id, item);

        if (emitCreated) {
          await this.eventService.send(ContentCreatedEvent, {
            contentId: contentResult.id,
          });
        }

        return ContentEntity.toEgressType(contentResult, {
          name: item.title ?? null,
          description: null,
        });
      }),
    );
  }

  /**
   * Ledger one arrival of a content row (insert, dedup hit, or lost race —
   * all three evidence the record; see ci.record_sources). No-op on an
   * incomplete triple. Mirrors CommunicationService.ledgerArrival.
   */
  private async ledgerArrival(
    context: UserServiceContext,
    recordId: string,
    item: Pick<
      CreateContentDto,
      'source_type' | 'source_system' | 'source_id' | 'source_platform' | 'connection_id'
    >,
  ): Promise<void> {
    if (!item.source_type || !item.source_system || !item.source_id) {
      return;
    }

    await appendRecordSources(this.contentRepository.manager, { table: 'content', userId: context.userId }, [
      {
        recordId,
        sourceType: item.source_type,
        sourceSystem: item.source_system,
        sourceId: item.source_id,
        connectionId: item.connection_id ?? null,
        importRunId: context.importRunId ?? null,
        platform: ledgerPlatform(item.source_system, item.source_platform),
      },
    ]);
  }

  /** Composes one existing detail row's egress Content, for the dedup-hit paths in {@link create}. */
  private async composeOneExisting(entity: ContentEntity): Promise<Content> {
    const [content] = await this.composeMany([entity]);

    return content;
  }

  /**
   * Batch, idempotent content ingest for the importer. Dedupes on the provenance
   * triple (user_id, source_type, source_system, source_id) — like
   * CalendarEventService.create / ItemService.createMany — via one set-based
   * INSERT ... ON CONFLICT DO NOTHING instead of the old per-row findOne + save
   * loop. The old path did, per row, up to 2 SELECTs (triple dedup + event
   * lookup) and 1 INSERT, fanned out unbounded — ~2M+ round trips at 1M rows.
   * This path is a fixed handful of statements per batch: one event-link SELECT,
   * one existence SELECT, one multi-row INSERT, one hydrate SELECT (see
   * {@link bulkInsertIdempotent}). Paired with the content_source_identity_uniq
   * partial unique index, which also absorbs a lost insert race (23505).
   * No fields are refreshed on a re-sync — INGEST_REFRESH_COLUMNS.content is
   * intentionally empty (find-or-return).
   *
   * Event link: an explicit `event.id` (e.g. the id returned by createEvent)
   * wins. Otherwise, when the item carries a source triple, the matching event in
   * ci.events with the SAME (user_id, source_type, source_system, source_id) is
   * found and content.event_id is set to it, so a content row pushed with the same
   * provenance as its event auto-links. If nothing matches, event_id stays null.
   * This resolution is now a single set-based lookup over the whole batch rather
   * than a per-row findOne, preserving the exact semantics (link only on an exact
   * triple match, scoped to the user; leave NULL otherwise).
   *
   * Bulk ingest does NOT emit a per-row ContentCreatedEvent by default: the
   * per-row pgboss fan-out was the dominant cost at import volume, so search
   * indexing for bulk-loaded rows is deferred to the post-load batch embed
   * (POST /api/maintenance/search-index/backfill). The single-record
   * `createContent` mutation passes `emitCreated: true` so an interactive create
   * still indexes live — but only rows this call actually INSERTED emit (a re-send
   * that finds an existing row is a no-op), mirroring CalendarEventService/ItemService.
   *
   * Returns the created-or-existing rows in input order.
   */
  async createMany(
    context: UserServiceContext,
    data: CreateContentDto[],
    options?: { emitCreated?: boolean },
  ): Promise<Content[]> {
    return (await this.createManyDetailed(context, data, options)).map(({ entity }) => entity);
  }

  /**
   * Same ingest as {@link createMany}, reporting which rows this call actually
   * INSERTED rather than found already present.
   *
   * The batch paths upsert, so a re-sent row resolves silently and is
   * indistinguishable in the returned entities from one written for the first
   * time. The importer needs the difference: without it a push of 7,339 content
   * records that collapsed onto 2,354 rows reports 7,339 writes, and its
   * "already saved" count reads zero on an import that was almost entirely
   * repeats.
   */
  async createManyDetailed(
    context: UserServiceContext,
    data: CreateContentDto[],
    options?: { emitCreated?: boolean },
  ): Promise<Array<BulkInsertResult<Content>>> {
    if (data.length === 0) {
      return [];
    }

    const emitCreated = options?.emitCreated ?? false;

    await refuseForeignLinksByRow(
      this.contentRepository.manager,
      context.userId,
      data,
      contentLinks,
      'content',
    );

    // Set-based event auto-link: resolve every triple-carrying row's event in ONE
    // query up front, so the per-entity `event` relation can be stamped before the
    // bulk insert (replacing the old per-row resolveEventByTriple findOne).
    const eventIdByTriple = await this.resolveEventIdsByTriple(context, data);

    const withIds = data.map((item) => ({ ...item, id: item.id ?? uuidv7() }));

    const entities = withIds.map((item) => {
      // Explicit event wins; otherwise auto-link by the shared provenance triple.
      let event = item.event;
      if (!event && item.source_type && item.source_id) {
        const eventId = eventIdByTriple.get(
          tripleKey({
            sourceType: item.source_type,
            sourceSystem: item.source_system ?? null,
            sourceId: item.source_id,
          }),
        );
        if (eventId) {
          event = { id: eventId };
        }
      }

      return this.toDetailFields(item, item.id, context, event);
    });

    // title is base-row data and never touches the detail table.
    const ingressById = new Map(withIds.map((item) => [item.id, { title: item.title ?? null }]));
    // Ledger platform per input row (entities[i] came from withIds[i]).
    const platformById = new Map(
      withIds.map((item) => [item.id, ledgerPlatform(item.source_system, item.source_platform)]),
    );

    const { detailResults, bases } = await this.contentRepository.manager.transaction(async (manager) => {
      const results = await bulkInsertIdempotent({
        repository: this.contentRepository,
        manager,
        entities,
        primaryKey: 'id',
        getTriple: (entity) => ({
          sourceType: entity.sourceType,
          sourceSystem: entity.sourceSystem,
          sourceId: entity.sourceId,
          sourcePlatform: platformById.get(entity.id) ?? null,
        }),
        // content_source_identity_uniq is user-scoped; scope the existence +
        // hydrate reads to the same user.
        scope: { userId: context.userId },
        conflictTarget: '(user_id, source_system, source_id) WHERE source_id IS NOT NULL',
        identityColumns: ['source_system', 'source_id'],
        sourceLedger: {
          table: 'content',
          userId: context.userId,
          importRunId: context.importRunId ?? null,
          getConnectionId: (entity) => entity.connectionId,
        },
        // Centralized refresh contract — currently empty, so conflicts stay
        // DO NOTHING find-or-return.
        conflictUpdateColumns: INGEST_REFRESH_COLUMNS.content,
      });

      const baseRows = results
        .filter(({ inserted }) => inserted)
        .map(({ entity }) => {
          const ingress = ingressById.get(entity.id);
          if (!ingress) {
            throw new Error(`No ingress row for inserted content ${entity.id}`);
          }

          return this.aggregate.createBaseRow(manager, {
            id: entity.id,
            userId: context.userId,
            name: ingress.title,
            description: null,
          });
        });

      await this.aggregate.insertBaseRows(manager, baseRows, '(entity_id) DO NOTHING');

      await this.graphDeltaWriter.recordMany(
        results
          .filter(({ inserted }) => inserted)
          .map(({ entity }) => {
            const ingress = ingressById.get(entity.id);

            return {
              nodeType: 'entity' as const,
              changeType: 'created' as const,
              entityId: entity.id,
              entityType: 'Content',
              ownerUserId: context.userId,
              changeSource: 'ContentService.createMany',
              changedByUserId: typeof context.userId === 'string' ? context.userId : null,
              changedFields: {
                name: { new: ingress?.title ?? null },
                description: { new: null },
                entity_type: { new: 'Content' },
                properties: { new: {} },
              },
            };
          }),
        manager,
      );

      const baseEntities = await this.aggregate.fetchBaseMap(
        results.map(({ entity }) => entity.id),
        manager,
      );

      return { detailResults: results, bases: baseEntities };
    });

    // Interactive single creates ask to index live (emitCreated:true); emit only
    // for rows genuinely inserted by THIS call so a re-send is a no-op. The bulk
    // importer leaves this false — its indexing is deferred to the backfill sweep.
    if (emitCreated) {
      for (const { entity, inserted } of detailResults) {
        if (inserted) {
          await this.eventService.send(ContentCreatedEvent, { contentId: entity.id });
        }
      }
    }

    return detailResults.map(({ entity, inserted }) => ({
      entity: ContentEntity.toEgressType(entity, bases.get(entity.id)),
      inserted,
    }));
  }

  /**
   * Set-based event auto-link resolution: given the whole input batch, run ONE
   * query to find every event in ci.events whose (user_id, source_type,
   * source_system, source_id) triple matches a triple-carrying input row, and
   * return a map from triple-key to event id. Replaces the old per-row
   * resolveEventByTriple findOne. `source_system` is matched NULL-safely (a NULL
   * system equals a NULL system, preserving the prior `sourceSystem ?? IsNull()`
   * semantics) via a two-armed `= :val` / `IS NULL` condition rather than
   * `IS NOT DISTINCT FROM` — Postgres cannot use a btree index (including
   * events_source_identity_uniq, the index this exact lookup is meant to hit) to
   * satisfy an `IS NOT DISTINCT FROM` qual, which turns this into a full scan of
   * the user's events once the table is large (see the identical fix + EXPLAIN
   * ANALYZE writeup in common/persistence/bulkUpsert.ts's tripleBrackets).
   * source_type and source_id are always non-null here (the loop below skips
   * rows missing either), so they can always use plain `=`. Only rows with both
   * source_type and source_id are considered (mirroring the old guard); rows
   * without a triple never auto-link.
   */
  private async resolveEventIdsByTriple(
    context: UserServiceContext,
    data: CreateContentDto[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();

    // Only rows with a full (source_type, source_id) pair AND no explicit event
    // need a triple lookup. Dedupe the triples so the OR-list stays compact.
    const triples = new Map<string, Triple>();
    for (const item of data) {
      if (item.event || !item.source_type || !item.source_id) {
        continue;
      }

      const triple: Triple = {
        sourceType: item.source_type,
        sourceSystem: item.source_system ?? null,
        sourceId: item.source_id,
      };
      triples.set(tripleKey(triple), triple);
    }

    if (triples.size === 0) {
      return result;
    }

    const distinctTriples = [...triples.values()];

    const events = await this.eventRepository
      .createQueryBuilder('event')
      .select(['event.id', 'event.sourceType', 'event.sourceSystem', 'event.sourceId'])
      .where('event.userId = :userId', { userId: context.userId })
      .andWhere(
        new Brackets((qb: WhereExpressionBuilder) => {
          distinctTriples.forEach((triple, i) => {
            const systemParam = `evt_system_${i}`;
            const systemCond =
              triple.sourceSystem == null
                ? 'event.sourceSystem IS NULL'
                : `event.sourceSystem = :${systemParam}`;

            qb.orWhere(
              `(event.sourceType = :evt_type_${i}` +
                ` AND ${systemCond}` +
                ` AND event.sourceId = :evt_id_${i})`,
              {
                [`evt_type_${i}`]: triple.sourceType,
                ...(triple.sourceSystem != null ? { [systemParam]: triple.sourceSystem } : {}),
                [`evt_id_${i}`]: triple.sourceId,
              },
            );
          });
        }),
      )
      .getMany();

    for (const event of events) {
      if (event.sourceType == null || event.sourceId == null) {
        continue;
      }

      const key = tripleKey({
        sourceType: event.sourceType,
        sourceSystem: event.sourceSystem,
        sourceId: event.sourceId,
      });
      // First match wins — the triple is unique per user via
      // events_source_identity_uniq, so there is at most one anyway.
      if (!result.has(key)) {
        result.set(key, event.id);
      }
    }

    return result;
  }

  async findAll(context: UserServiceContext): Promise<Content[]> {
    const entities = await this.contentRepository.find({
      where: {
        user: {
          id: context.userId,
        },
      },
    });

    return this.composeMany(entities);
  }

  /**
   * Keyset-paginated page for the GraphQL connection — ordered by (created_at,
   * id) DESC over the (user_id, created_at) index. Reads one page (+1 sentinel)
   * instead of the whole 194k-row table and drops the eager `user` join.
   */
  async findPage(
    context: UserServiceContext,
    args: KeysetPageArgs,
    filter: FindContentsFilter = {},
    options: KeysetCountOptions = {},
  ): Promise<KeysetPage<Content>> {
    const page = await keysetPaginate(this.contentRepository, args, {
      ...options,
      alias: 'content',
      timeProp: 'createdAt',
      userId: context.userId,
      // Same rule as findById/findByIds: a deleted event's photo must not resurface
      // in the paginated library (and must not inflate totalCount). A note's
      // Content mirror is a copy of the note with its HTML as text, so the
      // library leaves it out as the explorer's browse does.
      scope: (qb) =>
        this.applyContentsFilter(
          this.excludeNoteMirrors(this.excludeDeletedEventMedia(qb, 'content'), 'content'),
          'content',
          filter,
        ),
    });

    return {
      ...page,
      entities: await this.composeMany(page.entities),
    };
  }

  /**
   * The content library's filter facets: every distinct type (with `media`
   * rows offered by kind — image, video, audio — see contentFacetsSql),
   * `mimetype` and delivering platform the user's rows carry, each sorted. Built the way
   * the explorer's How list is (SourceSystemService) — from what is actually
   * in the rows, not a fixed vocabulary — over the same rows the library
   * pages, so every option offered matches something.
   *
   * "Platform", not `source_system`: for a platform-keyed row the two are the
   * same word, but a federated row (docs/design/cross-pipeline-identity.md
   * §3.2) carries the KIND there — every imported photo is `file`, whether it
   * came from Google Photos, WhatsApp or a folder — and the platform that
   * delivered it lives in the `ci.record_sources` ledger (§5). Measured live
   * 2026-09-21: 19,135 Google Photos rows, 172 WhatsApp rows and 1,713 folder
   * rows all offered as one `file` option. See {@link effectiveSourceSystemSql}.
   *
   * Read along indexes, not by scanning (contentFacetsSql.ts has the
   * measurements): three loose index scans that cost one probe per distinct
   * value and touch no shared memory. The one arm with no index to walk —
   * rows the ledger never saw, an anti-join over the library — runs serially
   * and is kept per user for {@link UNLEDGERED_TTL_MS}, because its answer
   * is about legacy rows and changes only when an import re-delivers them.
   */
  async getFacets(context: UserServiceContext): Promise<ContentFacets> {
    const params = [context.userId];
    const values = async (sql: string, extra: unknown[] = []): Promise<string[]> => {
      const rows: Array<{ v: string }> = await this.contentRepository.manager.query(sql, [
        ...params,
        ...extra,
      ]);

      return rows.map((row) => row.v);
    };

    const [rawTypes, mediaKinds, mimetypes, sourceSystems] = await Promise.all([
      values(distinctColumnSql('type')),
      values(MEDIA_KINDS_SQL),
      values(distinctColumnSql('mimetype')),
      this.getSourceSystems(context),
    ]);

    return { types: contentTypeOptions(rawTypes, mediaKinds), mimetypes, sourceSystems };
  }

  /**
   * Every platform that delivered one of the user's content rows, sorted —
   * the How picker's content options (SourceSystemService) and the facet of
   * the same name. The ledger's platform where it recorded one, else the
   * row's own `source_system`: a document a Dropbox sync fetched is `file` in
   * the column and `dropbox` only in the ledger, so a list read from the
   * column alone never offers Dropbox, however much arrived from it.
   */
  async getSourceSystems(context: UserServiceContext): Promise<string[]> {
    const unledgered = await this.unledgeredSourceSystems(context.userId);
    const rows: Array<{ v: string }> = await this.contentRepository.manager.query(PLATFORMS_SQL, [
      context.userId,
      unledgered,
    ]);

    return rows.map((row) => row.v);
  }

  /**
   * Which of these content rows a How selection keeps, by the same rule the
   * SQL paths filter with ({@link effectiveSourceSystemSql}). For the search
   * paths that pick their candidates first and narrow afterwards, where the
   * resolved row's own `source_system` cannot answer for a federated row.
   */
  async idsMatchingSourceSystems(
    context: ServiceContext,
    ids: string[],
    sourceSystems: string[],
  ): Promise<Set<string>> {
    if (ids.length === 0 || sourceSystems.length === 0) {
      return new Set();
    }

    const rows: Array<{ id: string }> = await this.contentRepository.manager.query(
      `SELECT c.id FROM ci.content c
        WHERE c.user_id = $1 AND c.id = ANY($2::uuid[])
          AND ${effectiveSourceSystemPredicate('c', (expression) => `${expression} = ANY($3::text[])`)}`,
      [context.userId, ids, sourceSystems],
    );

    return new Set(rows.map((row) => row.id));
  }

  /**
   * {@link UNLEDGERED_SOURCE_SYSTEMS_SQL} for one user, remembered for
   * {@link UNLEDGERED_TTL_MS}. Serial on purpose: `SET LOCAL` inside the
   * transaction keeps the anti-join's hash table in process-local memory
   * rather than the container's /dev/shm, which is what the parallel plan
   * would use and what ran out. A converged library answers `[]` here.
   */
  private async unledgeredSourceSystems(userId: string): Promise<string[]> {
    const cached = this.unledgeredCache.get(userId);

    if (cached != null && cached.expiresAt > Date.now()) {
      return cached.values;
    }

    const values = await this.contentRepository.manager.transaction(async (manager) => {
      await manager.query('SET LOCAL max_parallel_workers_per_gather = 0');

      const rows: Array<{ v: string }> = await manager.query(UNLEDGERED_SOURCE_SYSTEMS_SQL, [userId]);

      return rows.map((row) => row.v);
    });

    this.unledgeredCache.set(userId, { values, expiresAt: Date.now() + UNLEDGERED_TTL_MS });

    return values;
  }

  /** Drop the remembered unledgered arm for a user (or everyone), so the next facet read recomputes it. */
  forgetUnledgeredSourceSystems(userId?: string): void {
    if (userId == null) {
      this.unledgeredCache.clear();
    } else {
      this.unledgeredCache.delete(userId);
    }
  }

  /** The library's explicit filters, each an IN list over its column. */
  private applyContentsFilter<T extends ObjectLiteral>(
    query: SelectQueryBuilder<T>,
    alias: string,
    filter: FindContentsFilter,
  ): SelectQueryBuilder<T> {
    let scoped = query;

    const needle = filter.query?.trim();

    if (needle) {
      // The title is the base row's `name` (ci.entities, same id — CTI), so the
      // text search reaches it through a join rather than a column of its own.
      scoped = scoped
        .leftJoin(ContentBaseEntity, `${alias}_base`, `${alias}_base.id = ${alias}.id`)
        .andWhere(
          `(${alias}_base.name ILIKE :contentQuery OR ${alias}.text ILIKE :contentQuery OR ${alias}.url ILIKE :contentQuery)`,
          { contentQuery: `%${needle}%` },
        );
    }

    if (filter.types && filter.types.length > 0) {
      // Kinds, not raw column values — see contentTypeFilterSql.
      const { sql, parameters } = contentTypeFilterSql(alias, filter.types);

      scoped = scoped.andWhere(sql, parameters);
    }

    if (filter.mimetypes && filter.mimetypes.length > 0) {
      scoped = scoped.andWhere(`${alias}.mimetype IN (:...contentMimetypes)`, {
        contentMimetypes: filter.mimetypes,
      });
    }

    if (filter.sourceSystems && filter.sourceSystems.length > 0) {
      scoped = scoped.andWhere(effectiveSourceSystemSql(alias, 'contentSources'), {
        contentSources: filter.sourceSystems,
      });
    }

    return scoped;
  }

  /**
   * Hides the Content mirror `NoteContentFoldService` gives a note: same id as
   * the note, the note's stored HTML as its text. Wherever the note itself is
   * listed, or a list is of content the user brought in, the mirror is a second,
   * raw copy of the note. Keyed on the mirror's own base row
   * ({@link noteMirrorSql}), not on the note, so deleting the note does not
   * bring its copy back.
   */
  private excludeNoteMirrors<T extends ObjectLiteral>(
    query: SelectQueryBuilder<T>,
    alias: string,
  ): SelectQueryBuilder<T> {
    return query.andWhere(`NOT ${noteMirrorSql(alias)}`);
  }

  /**
   * Which of these content ids are a note's Content mirror (see
   * {@link excludeNoteMirrors}). For the search paths, which pick their
   * candidates from the index before any SQL scope applies.
   */
  async noteMirrorIds(context: UserServiceContext, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }

    const rows: Array<{ id: string }> = await this.contentRepository.manager.query(
      `SELECT e.entity_id AS id FROM ci.entities e
        WHERE e.entity_id = ANY($1::uuid[]) AND e.owner_user_id = $2 AND e.linked_table = 'notes'`,
      [ids, context.userId],
    );

    return new Set(rows.map((row) => row.id));
  }

  /**
   * Hides content that only exists as the media plumbing of a tombstoned event.
   *
   * A photo/video event carries its binary through a `ci.content` row
   * (type='media'), and that row is indexed in its own right. Deleting the event
   * is a soft delete (see {@link CalendarEventService.remove}), so the FK never fires
   * and the content row would otherwise keep showing the deleted photo in the
   * explorer. The LEFT JOIN keeps standalone content (`event_id IS NULL`)
   * visible, and restoring the event brings its media back with it.
   */
  private excludeDeletedEventMedia<T extends ObjectLiteral>(
    query: SelectQueryBuilder<T>,
    alias: string,
  ): SelectQueryBuilder<T> {
    return query
      .leftJoin(EventEntity, `${alias}_event`, `${alias}_event.event_id = ${alias}.event_id`)
      .andWhere(`(${alias}.event_id IS NULL OR ${alias}_event.is_deleted = false)`);
  }

  async findById(context: ServiceContext, id: string): Promise<Content | null> {
    let query = this.contentRepository.createQueryBuilder('content').where('content.id = :id', { id });

    if (context.userId !== SYSTEM_USER) {
      query = query.andWhere('content.user_id = :userId', { userId: context.userId });
    }

    const result = await this.excludeDeletedEventMedia(query, 'content').getOne();

    if (result == null) {
      return null;
    }

    const [content] = await this.composeMany([result]);

    return content;
  }

  async findByIds(context: ServiceContext, ids: string[]): Promise<(Content | null)[]> {
    if (ids.length === 0) {
      return [];
    }

    let query = this.contentRepository
      .createQueryBuilder('content')
      .where('content.id IN (:...ids)', { ids });

    if (context.userId !== SYSTEM_USER) {
      query = query.andWhere('content.user_id = :userId', { userId: context.userId });
    }

    const result = await this.excludeDeletedEventMedia(query, 'content').getMany();

    const contents = await this.composeMany(result);
    const map = new Map(contents.map((content) => [content.id, content]));

    return ids.map((id) => map.get(id) ?? null);
  }

  /**
   * Carry a file's generated label onto the content row(s) that wrap it.
   *
   * An imported photo is two rows: `ci.files` holds the bytes, and a `ci.content`
   * row of type `media` points at it through `external_id` (kind `'file'`). The
   * image describer writes its title and description onto the FILE only, and the
   * content row keeps the name the importer gave it — for a Takeout photo that
   * is the bare filename, `20251128_162850.jpg`, with a NULL text. The content
   * library's search (`findPage`) matches the base name, the text and the URL,
   * so measured live on 2026-09-21: 820 photos labelled "squirrel", every one
   * with a content row, and the library's "squirrel" search found none of them.
   *
   * The title becomes the base name (the filename is still on the file row, and
   * a timestamp name says nothing a label does not say better) and the
   * description becomes the text, so the same ILIKE that finds a YouTube title
   * finds a photo. Goes through {@link update} so the graph delta and the
   * search re-index fire exactly as they do for any other edit.
   *
   * Unclassified rows (`external_id_kind IS NULL`) whose external_id is this
   * file id are included: they predate the kind column and are files by shape.
   *
   * @returns The ids of the content rows updated (empty when the file has none).
   */
  async applyFileLabel(
    context: ServiceContext,
    fileId: string,
    label: { title: string; description: string },
  ): Promise<string[]> {
    const rows = (await this.findIdsByFileIds(context, [fileId])).get(fileId) ?? [];

    const updated: string[] = [];

    for (const row of rows) {
      const after = await this.update(context, row, { title: label.title, text: label.description });

      if (after) {
        updated.push(row);
      }
    }

    return updated;
  }

  /**
   * The content row(s) wrapping each of `fileIds`, as `file id -> content ids`.
   *
   * There is no FK from files to content; the link is `content.external_id`
   * holding a `ci.files` id with `external_id_kind = 'file'`. Unclassified rows
   * (`external_id_kind IS NULL`) are included — they predate the kind column and
   * a uuid-shaped external_id is a file by shape (see `classifyExternalId`).
   * Rows explicitly marked `'external_uri'` are never files, whatever they hold.
   *
   * Two callers: {@link applyFileLabel} writes a label onto every row of one
   * file; the search tool turns a page of file hits into `/content/<id>` links
   * for the model (a file has no page of its own) — one query per page, not one
   * per hit. Files with no row are absent from the map.
   */
  async findIdsByFileIds(context: ServiceContext, fileIds: string[]): Promise<Map<string, string[]>> {
    const byFile = new Map<string, string[]>();

    if (fileIds.length === 0) {
      return byFile;
    }

    const scope = context.userId !== SYSTEM_USER ? { userId: context.userId } : {};
    const rows = await this.contentRepository.find({
      select: { id: true, externalId: true },
      where: [
        { ...scope, externalId: In(fileIds), externalIdKind: 'file' },
        { ...scope, externalId: In(fileIds), externalIdKind: IsNull() },
      ],
      order: { createdAt: 'ASC' },
    });

    for (const row of rows) {
      if (row.externalId == null) {
        continue;
      }

      const ids = byFile.get(row.externalId) ?? [];
      ids.push(row.id);
      byFile.set(row.externalId, ids);
    }

    return byFile;
  }

  /**
   * The events behind a set of media search hits.
   *
   * A photo's searchable text (the labeler's title and description) lives on
   * its `file` row and, since {@link applyFileLabel}, on its `content` row —
   * never on the event that says WHEN it was taken. The event is what the
   * explorer's timeline shows, so "squirrel" between two dates found only
   * messages containing the word, while the heatmap (which buckets file hits
   * by their own timestamp) lit up for every photo. This is the bridge: content
   * ids map to their event through `content.event_id`; file ids first to the
   * content row(s) wrapping them (`external_id`, kind `'file'` or unclassified)
   * and then to that event. Rows with no event contribute nothing.
   *
   * @returns Distinct event ids, in no particular order.
   */
  async findEventIdsForMedia(
    context: ServiceContext,
    hits: { contentIds: readonly string[]; fileIds: readonly string[] },
  ): Promise<string[]> {
    if (hits.contentIds.length === 0 && hits.fileIds.length === 0) {
      return [];
    }

    let query = this.contentRepository
      .createQueryBuilder('content')
      .select('DISTINCT content.event_id', 'eventId')
      .where('content.event_id IS NOT NULL');

    if (context.userId !== SYSTEM_USER) {
      query = query.andWhere('content.user_id = :userId', { userId: context.userId });
    }

    const arms: string[] = [];

    if (hits.contentIds.length > 0) {
      arms.push('content.id IN (:...mediaContentIds)');
      query = query.setParameter('mediaContentIds', [...hits.contentIds]);
    }

    if (hits.fileIds.length > 0) {
      arms.push(
        "(content.external_id IN (:...mediaFileIds) AND (content.external_id_kind = 'file' OR content.external_id_kind IS NULL))",
      );
      query = query.setParameter('mediaFileIds', [...hits.fileIds]);
    }

    const rows = await query.andWhere(`(${arms.join(' OR ')})`).getRawMany<{ eventId: string }>();

    return rows.map((row) => row.eventId);
  }

  /**
   * Lightweight identifiers for the most-recent content, for the unified
   * search/explorer feed. Full entities are batch-resolved downstream.
   *
   * `excludeEventLinked` drops every row carrying an `event_id`. Such a row is
   * a FACET of an event the same feed already returns, not a separate memory:
   * on the QA appliance all 11,211 event-linked content rows are `type='media'`
   * and each one points at the very binary its event renders, so the browse
   * showed every photo twice — and, because content is ordered by `created_at`,
   * showed both copies ahead of the real timeline (all 11,211 were written after
   * the newest genuinely-dated memory). The event carries a real `start_time`;
   * the content row carries only the import's write time. Keeping the event and
   * dropping the facet loses nothing and un-buries the timeline.
   *
   * Applied only by the chronological browse. Query, tag and type-filtered
   * searches still return these rows — a user who searches for a photo, or
   * filters to Content, must still find it.
   *
   * `excludeNoteMirrors` drops the Content mirror `NoteContentFoldService`
   * gives a note: same id as the note, and the note's stored HTML as its text.
   * The feed already lists the note itself, so the mirror was a second copy of
   * every folded note with its markup on show.
   */
  async getEntitiesForContents(
    context: ServiceContext,
    options: {
      limit?: number;
      startTime?: Date;
      endTime?: Date;
      connectors?: string[];
      afterTime?: Date;
      afterId?: string;
      order?: 'ASC' | 'DESC';
      /** Drop rows that belong to an event (see the method docstring). */
      excludeEventLinked?: boolean;
      /** Drop the Content mirrors of notes (see the method docstring). */
      excludeNoteMirrors?: boolean;
    } = {},
  ): Promise<EntityIdentifier<IndexableEntity>[]> {
    let query = this.excludeDeletedEventMedia(
      this.contentRepository
        .createQueryBuilder('content')
        .select('content.id', 'id')
        .where('content.user_id = :userId', { userId: context.userId }),
      'content',
    );

    if (options.excludeEventLinked) {
      query = query.andWhere('content.event_id IS NULL');
    }

    if (options.excludeNoteMirrors) {
      query = this.excludeNoteMirrors(query, 'content');
    }

    // The How filter: keep rows from the named sources. Every browsed table
    // with a source_system column applies a clause like this (see
    // SearchResolver.searchByTimedEntities), so a source selected on /memory
    // narrows every kind it can, not just events. Content matches on the
    // platform that DELIVERED the row, as the library does — its column says
    // only `file` for a photo from Google Photos or a document from Dropbox.
    if (options.connectors && options.connectors.length > 0) {
      query = query.andWhere(effectiveSourceSystemSql('content', 'connectors'), {
        connectors: options.connectors,
      });
    }

    if (options.startTime) {
      query = query.andWhere('content.updated_at >= :startTime', { startTime: options.startTime });
    }

    if (options.endTime) {
      query = query.andWhere('content.updated_at <= :endTime', { endTime: options.endTime });
    }

    // Composite keyset: page strictly past (afterTime, afterId) in (updated_at, id), in
    // `order` — see keysetSeek. Without it the search feed re-fetched the same
    // top-N rows every page and dead-ended at `first * FETCH_MULTIPLIER` rows.
    const order = options.order ?? 'DESC';

    if (options.afterTime && options.afterId) {
      query = query.andWhere(
        ...keysetSeek('content.updated_at', 'content.id', order, options.afterTime, options.afterId),
      );
    }

    // Deterministic tiebreak so same-timestamp rows page consistently: the id runs the way the time does.
    query = query.orderBy('content.updated_at', order).addOrderBy('content.id', order);

    if (options.limit) {
      query = query.limit(options.limit);
    }

    const rows = await query.getRawMany<{ id: string }>();

    return rows.map((row) => ({ id: row.id, type: 'content' as IndexableEntity }));
  }

  /**
   * True total of content matching the same filters {@link getEntitiesForContents} applies
   * (minus the pagination-only `limit`/`order`/`afterTime`/`afterId`) — a real `COUNT(*)`, not
   * the length of one `limit`-bounded page of identifiers. See CalendarEventService.countEntitiesForEvents.
   */
  async countEntitiesForContents(
    context: ServiceContext,
    options: {
      startTime?: Date;
      endTime?: Date;
      connectors?: string[];
      excludeEventLinked?: boolean;
      excludeNoteMirrors?: boolean;
    },
  ): Promise<number> {
    let query = this.excludeDeletedEventMedia(
      this.contentRepository
        .createQueryBuilder('content')
        .where('content.user_id = :userId', { userId: context.userId }),
      'content',
    );

    if (options.excludeEventLinked) {
      query = query.andWhere('content.event_id IS NULL');
    }

    if (options.excludeNoteMirrors) {
      query = this.excludeNoteMirrors(query, 'content');
    }

    // The How filter: keep rows from the named sources. Every browsed table
    // with a source_system column applies a clause like this (see
    // SearchResolver.searchByTimedEntities), so a source selected on /memory
    // narrows every kind it can, not just events. Content matches on the
    // platform that DELIVERED the row, as the library does — its column says
    // only `file` for a photo from Google Photos or a document from Dropbox.
    if (options.connectors && options.connectors.length > 0) {
      query = query.andWhere(effectiveSourceSystemSql('content', 'connectors'), {
        connectors: options.connectors,
      });
    }

    if (options.startTime) {
      query = query.andWhere('content.updated_at >= :startTime', { startTime: options.startTime });
    }

    if (options.endTime) {
      query = query.andWhere('content.updated_at <= :endTime', { endTime: options.endTime });
    }

    return query.getCount();
  }

  /**
   * Batch-load content rows linked to each of `eventIds`, oldest first, so a
   * GraphQL DataLoader can resolve `Event.contents` in a single query. Keyed by
   * event id rather than returned positionally — an event with no content is
   * simply absent from the map, which no caller can zip its neighbour's rows
   * onto. Ownership is scoped through the event's `user_id` — same rationale as
   * {@link findMediaFilesByEventIds}.
   *
   * Two links are followed, because a content row has ONE `event_id` but may
   * stand for many events: every Audible session of a book, every Netflix
   * viewing of a title, shares the work's single content row, and only the
   * first session's id fits in the column. The rest are reachable through the
   * `Content -DOCUMENTS-> Event` edge the pipeline projects for each of them,
   * so without the second arm a drawer for the third viewing showed nothing.
   */
  async findByEventIds(context: UserServiceContext, eventIds: string[]): Promise<Map<string, Content[]>> {
    if (eventIds.length === 0) {
      return new Map();
    }

    const rows = await this.contentRepository.manager.query<Array<{ content_id: string; event_id: string }>>(
      `SELECT DISTINCT l.content_id, l.event_id
         FROM (
           SELECT c.id AS content_id, c.event_id
             FROM ci.content c
            WHERE c.event_id = ANY($1::uuid[])
           UNION ALL
           SELECT r.from_entity_id AS content_id, r.to_entity_id AS event_id
             FROM ci.relationships r
            WHERE r.to_entity_id = ANY($1::uuid[])
              AND r.relationship_type = 'DOCUMENTS'
              AND r.is_active IS DISTINCT FROM false
         ) l
         JOIN ci.events e ON e.event_id = l.event_id AND e.user_id = $2::uuid
         JOIN ci.content c ON c.id = l.content_id AND c.user_id = $2::uuid`,
      [eventIds, context.userId],
    );

    const contentIds = [...new Set(rows.map((row) => row.content_id))];
    if (contentIds.length === 0) {
      return new Map();
    }

    const entities = await this.contentRepository
      .createQueryBuilder('content')
      .leftJoinAndSelect('content.event', 'event')
      .where('content.id IN (:...contentIds)', { contentIds })
      .orderBy('content.created_at', 'ASC')
      .getMany();

    const contents = await this.composeMany(entities);
    const contentsMap = new Map<string, Content[]>();

    // Preserve created_at order within each event's list.
    for (const content of contents) {
      for (const link of rows) {
        if (link.content_id !== content.id) {
          continue;
        }

        const list = contentsMap.get(link.event_id);
        if (list) {
          if (!list.includes(content)) {
            list.push(content);
          }
        } else {
          contentsMap.set(link.event_id, [content]);
        }
      }
    }

    return contentsMap;
  }

  /**
   * Batch-resolve the media file linked to each of `eventIds`. Photo/video
   * events carry their binary via a `ci.content` row (type='media',
   * external_id = the ORIGINAL `ci.files` id) written by the importer's media
   * pass — there is no direct events->files FK. Returns one row per link,
   * oldest first, so a GraphQL loader can attach a thumbnail to an event
   * without a per-event query. See {@link EventMediaLoader}.
   *
   * `external_id` is NOT reliably a file id — type='media' also covers a
   * digital-purchase/play content row whose external_id is a source-native URI
   * (e.g. Spotify's spotify:track:<id>, stamped by push/inputs.ts toContentInput
   * when the record carries a URI). Those never carry an event_id today, so the
   * event join above happens to keep them out — but that is scoping by
   * accident, not by contract. `external_id_kind` is the actual contract (see
   * migration 20260818215331_add_content_external_id_kind): excluding rows
   * explicitly marked 'external_uri' means this query stays correct even if a
   * future source starts linking a URI-keyed content row to an event.
   * Unclassified rows (external_id_kind IS NULL — pre-migration or a write path
   * not yet updated) are let through unchanged, matching prior behaviour.
   *
   * Ownership is scoped through the joined event's `user_id` rather than
   * `content.user_id`. New inserts now populate `content.user_id` (see
   * ContentEntity.userId — it used to be mapped `insert: false`, which persisted
   * NULL), but pre-fix rows stay NULL until the backfill migration runs and the
   * dedupe "loser" rows it leaves behind never get an owner, so the event join is
   * the reliable scope here. The linked file is independently re-scoped to the
   * user by `FileService`.
   */
  async findMediaFilesByEventIds(
    context: UserServiceContext,
    eventIds: string[],
  ): Promise<{ eventId: string; fileId: string; mimetype: string | null }[]> {
    if (eventIds.length === 0) {
      return [];
    }

    return this.contentRepository
      .createQueryBuilder('content')
      .innerJoin('content.event', 'event')
      .select('content.event_id', 'eventId')
      .addSelect('content.external_id', 'fileId')
      .addSelect('content.mimetype', 'mimetype')
      .where('event.userId = :userId', { userId: context.userId })
      .andWhere('content.event_id IN (:...eventIds)', { eventIds })
      .andWhere("content.type = 'media'")
      .andWhere('content.external_id IS NOT NULL')
      .andWhere("content.external_id_kind IS DISTINCT FROM 'external_uri'")
      .orderBy('content.created_at', 'ASC')
      .getRawMany<{ eventId: string; fileId: string; mimetype: string | null }>();
  }

  async update(context: ServiceContext, id: string, data: UpdateContentDto): Promise<Content | null> {
    const updateData: Partial<ContentEntity> = {};

    if (data.external_id !== undefined || data.external_id_kind !== undefined) {
      await this.refuseForeignFileOnUpdate(context, id, data);
    }

    if (data.type !== undefined) {
      updateData.type = data.type;
    }

    if (data.text !== undefined) {
      updateData.text = data.text;
    }

    if (data.url !== undefined) {
      updateData.url = data.url;
    }

    if (data.mimetype !== undefined) {
      updateData.mimetype = data.mimetype;
    }

    if (data.external_id !== undefined) {
      updateData.externalId = data.external_id;
    }

    if (data.connection_id !== undefined) {
      updateData.connectionId = data.connection_id;
    }

    if (data.external_id_kind !== undefined) {
      updateData.externalIdKind = data.external_id_kind;
    } else if (data.external_id !== undefined) {
      // The kind describes the external_id it was derived from, so an update
      // that replaces external_id without saying the kind must re-derive it --
      // carrying the old classification forward would leave a row asserting
      // 'file' about a value that is now a source URI (or the reverse). When the
      // new value fits neither shape the honest answer is NULL (unclassified),
      // not the stale one.
      updateData.externalIdKind = classifyExternalId(data.external_id) ?? null;
    }

    if (data.source_url !== undefined) {
      updateData.sourceUrl = data.source_url;
    }

    // sourceData is declared on UpdateContentDto and passed by ContentResolver's
    // updateContent, but was never mapped here — every write to it was silently
    // dropped. Replaces the whole document rather than merging: the DTO carries
    // no patch semantics, so a merge would make key removal impossible.
    if (data.source_data !== undefined) {
      updateData.sourceData = data.source_data;
    }

    if (data.source_type !== undefined) {
      updateData.sourceType = data.source_type;
    }

    if (data.source_system !== undefined) {
      updateData.sourceSystem = data.source_system;
    }

    if (data.source_id !== undefined) {
      updateData.sourceId = data.source_id;
    }

    const basePatch: Partial<Pick<ContentBaseEntity, 'name'>> = {};
    if (data.title !== undefined) {
      basePatch.name = data.title;
    }

    const after = await this.aggregate.applyUpdate(
      context,
      id,
      {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        detail: updateData as any,
        base: basePatch,
      },
      {
        withinTx: async ({ manager, before, after: reloaded, baseBefore }) => {
          const base = await manager.getRepository(ContentBaseEntity).findOne({ where: { id } });
          // Only what moved: the drawer sends the title with every save.
          const changedFields: Record<string, { old?: unknown; new?: unknown }> = {
            ...changedFieldsBetween({ name: baseBefore?.name }, basePatch, Object.keys(basePatch)),
          };

          if (detailChanged(before, reloaded, Object.keys(updateData))) {
            changedFields.detail_updated = { new: true };
          }

          if (Object.keys(changedFields).length === 0) {
            return;
          }

          await this.graphDeltaWriter.entityUpdated({
            entityId: id,
            entityType: 'Content',
            name: base?.name ?? data.title ?? null,
            changedFields,
            ownerUserId: typeof context.userId === 'string' ? context.userId : null,
            changeSource: 'ContentService.update',
            changedByUserId: typeof context.userId === 'string' ? context.userId : null,
            manager,
          });
        },
      },
    );

    if (!after) {
      return null;
    }

    await this.eventService.send(ContentUpdatedEvent, {
      contentId: id,
    });

    const [content] = await this.composeMany([after]);

    return content;
  }

  /**
   * Refuses an update that would have this content wrap a file its owner does not own
   * ({@link fileLink}). The owner is the row's, so that a system caller is held to the same rule; the
   * half of the pair the update leaves alone is read from the row. A row that is not visible to the
   * caller is left to `update`, which answers `null` for it.
   */
  private async refuseForeignFileOnUpdate(
    context: ServiceContext,
    id: string,
    data: UpdateContentDto,
  ): Promise<void> {
    const row = await this.contentRepository.findOne({
      where: { id, ...(context.userId !== SYSTEM_USER && { userId: context.userId }) },
    });

    if (!row) {
      return;
    }

    const externalId = data.external_id !== undefined ? data.external_id : row.externalId;
    const kind =
      data.external_id_kind !== undefined
        ? data.external_id_kind
        : data.external_id !== undefined
          ? (classifyExternalId(data.external_id) ?? null)
          : row.externalIdKind;
    const fileId = wrappedFileId(externalId, kind);

    if (fileId === undefined) {
      return;
    }

    // A row with no owner may wrap no one's file: the nil uuid owns nothing.
    await refuseForeignLinks(
      this.contentRepository.manager,
      row.userId ?? '00000000-0000-0000-0000-000000000000',
      [fileLink([fileId])],
      'content update',
    );
  }

  /**
   * The app's delete, which the Explorer drawer and the `deleteContent` mutation
   * call: the content row and its `ci.entities` base row are destroyed, and
   * nothing restores them. A `deleted` graph delta records it, which carries the
   * title.
   *
   * **The stored file goes with it.** A photo or a document is two rows, and the
   * bytes are the part that IS the photo: the content row wraps a `ci.files` row
   * through `external_id`. That file, its variants, their `File` nodes, and the
   * edges, deltas, pipeline state, tags, categories and search rows keyed by any
   * of them are deleted exactly as `memory.forget`'s {@link purge} deletes them
   * ({@link purgeFilesWrappedBy}, the one sequence both paths run): when nothing
   * else uses the file, and kept when something does (a message's attachment,
   * another content row, a chat attachment, a live event; see
   * {@link planWrappedFiles}). Only the owner's own files are taken, whoever asks.
   *
   * The bytes are deleted after the transaction commits, never inside it
   * ({@link drainStoredObjectDeletes}): a failure in the delete rolls the rows
   * back with the bytes untouched, and a store that fails after the commit leaves
   * the objects queued for the retry sweep. So the delete answers `true` once the
   * rows are gone, and an object can outlive them until the sweep reaches it.
   *
   * **For a file-backed item, the edges and ledger rows that name the content go
   * too.** An edge to a photo that no longer exists points at nothing, and its
   * ledger row evidences nothing, so neither is kept. They are deleted in both
   * directions, with the deltas that recorded the edges. Content that wraps none
   * of the owner's files (a note, a link, a track) keeps its old behaviour
   * exactly: its edges and ledger rows stay where they are. Every item keeps the
   * node's own deltas and the `deleted` one this writes, which is what separates
   * this from a purge; the content's search rows and tags are left to the
   * {@link ContentRemovedEvent} listeners as before. Records that merely MENTION
   * the content (a receipt's document, an observation) are left alone.
   *
   * HBPE's links to the row are cleared in the same transaction. They reference it
   * with no `ON DELETE` action, so deleting clustered content, which is nearly all
   * of it, used to fail on a foreign key.
   *
   * **A capture's event can go with its file.** A photo, clip or recording saved
   * from the phone's Capture sheet is dated by a `media` event the capture made
   * for it, which names the file only in its metadata. Once the delete has taken
   * the file and committed, that event is purged in a step of its own, and only
   * while it is still nothing but the capture's: nothing else hangs off it and
   * nobody has edited it ({@link purgeCaptureEvent}). If that step fails the
   * event stays, the failure is logged and the delete still answers `true`. Any
   * other event an item hangs off stays.
   *
   * Deleting again is safe: the content is gone, so the second call answers
   * `false` and changes nothing.
   */
  async remove(context: ServiceContext, id: string): Promise<boolean> {
    let files = nothingWrapped();
    let queuedObjectIds: string[] = [];
    // Set inside the transaction; a cast so that TypeScript does not narrow it to null here.
    let itemEvent = null as RemovedItemEvent | null;

    const removed = await this.aggregate.remove(context, id, {
      withinTx: async ({ manager, before }) => {
        // Whose files may go is the content's owner's: the caller's, which the aggregate has already
        // scoped the row to, or, for a system caller, the row's own. A row with no owner has no files
        // that are anyone's to delete, and is deleted as it was.
        const ownerId = context.userId !== SYSTEM_USER ? context.userId : (before.userId ?? before.user?.id);

        if (ownerId) {
          ({ files, queuedObjectIds } = await purgeFilesWrappedBy(
            manager,
            ownerId,
            [id],
            { objects: this.storedObjects },
            async (plan) => {
              await clearHbpeLinks(manager, 'ci.content', [id]);

              // Only a file-backed item loses its edges and ledger rows; any other is deleted as before.
              if (plan.wrapping.includes(id)) {
                await deleteEdges(manager, [id]);
                await deleteLedgerRows(manager, [id], 'content');
              }
            },
          ));

          if (before.eventId) {
            itemEvent = { eventId: before.eventId, ownerId };
          }
        } else {
          await clearHbpeLinks(manager, 'ci.content', [id]);
        }

        const base = await manager.getRepository(ContentBaseEntity).findOne({ where: { id } });
        await this.graphDeltaWriter.entityDeleted({
          entityId: id,
          entityType: 'Content',
          name: base?.name ?? null,
          ownerUserId: ownerId,
          changeSource: 'ContentService.remove',
          changedByUserId: typeof context.userId === 'string' ? context.userId : null,
          manager,
        });
      },
    });

    if (!removed) {
      return false;
    }

    await this.drainQueuedObjects(queuedObjectIds);

    await this.sendAfterCommit(ContentRemovedEvent, { contentId: id });

    for (const fileId of files.fileIds) {
      await this.sendAfterCommit(FileRemovedEvent, { fileId });
    }

    if (itemEvent) {
      await this.purgeCaptureEvent(itemEvent, files.wrappedFileIds);
    }

    return true;
  }

  /**
   * Purges the event a phone capture made for a file that {@link remove} has just deleted.
   *
   * `CaptureContentListener` catalogues a capture as a content row and a `media` event that dates it.
   * The event names its file only in its metadata (`FileId`): `ci.files.event_id` stays empty, so the
   * file's purge never counts the event as a user of the file and never takes it either. Deleting the
   * photo used to leave that event behind, titled after the photo, with no picture and nothing related.
   *
   * The event goes only while it is still nothing but that capture's ({@link captureEventsStillTheirOwn}):
   * the owner's, made by a capture, for one of the files the delete took, with nothing else linked to it,
   * no people, organizer, task, nesting or hand-made link on it. No import or connection delivered it and
   * nobody renamed, moved, described, tagged or locked it. A file that was kept because something else
   * uses it keeps its event too. Purged the way the event's own purge goes
   * ({@link CalendarEventService.purge}), which says so to search and the timeline. It is decided inside
   * that purge once the event is locked, so a content row, a file or an edit to the event row waits for the
   * purge and fails once the event is gone. A graph edge, a ledger row or a tag has no foreign key to the
   * event, so one written in that moment is not held off.
   *
   * After the commit, on its own: the item and its file are gone whatever happens here, so a failure is
   * logged and the delete still answers `true`. The purge logs its own failed announcements and does not
   * throw for them, so a purge that throws has normally left the event as it was.
   */
  private async purgeCaptureEvent(itemEvent: RemovedItemEvent, deletedFileIds: string[]): Promise<void> {
    if (deletedFileIds.length === 0 || !this.calendarEvents) {
      return;
    }

    try {
      await this.calendarEvents.purge({ userId: itemEvent.ownerId }, [itemEvent.eventId], {
        onlyIf: (manager, eventIds) =>
          captureEventsStillTheirOwn(manager, eventIds, itemEvent.ownerId, deletedFileIds),
      });
    } catch (error) {
      this.logger.warn(
        `Deleted a captured item but purging the event its capture made (${itemEvent.eventId}) failed; it may still be there: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Deletes the objects a committed delete or purge queued ({@link drainStoredObjectDeletes}). Never
   * throws, for the store or for the database: the rows are already gone, and what it could not delete
   * stays queued for `StoredObjectDeletionSweepCron`, which is said here. A caller told that the delete
   * failed would retry something that is done.
   */
  private async drainQueuedObjects(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }

    try {
      const drained = await drainStoredObjectDeletes(this.contentRepository.manager, this.storedObjects, {
        ids,
      });

      if (drained.pending > 0) {
        this.logger.warn(
          `${drained.pending} stored object(s) could not be deleted yet and are queued for the retry sweep: ${drained.errors.join('; ')}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Could not finish deleting up to ${ids.length} stored object(s) after the commit; any not yet deleted stay queued for the retry sweep: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Announces a removal that has already committed. A send that fails is logged at error and does not
   * fail the call: the delete has happened, and each announcement is sent on its own, so one failure
   * does not stop the rest.
   */
  private async sendAfterCommit(
    event: typeof ContentRemovedEvent | typeof FileRemovedEvent,
    payload: { contentId: string } | { fileId: string },
  ): Promise<void> {
    try {
      await this.eventService.send(event, payload as never);
    } catch (error) {
      this.logger.error(
        `Could not announce a content removal that has already committed: ${String(event)} ${JSON.stringify(payload)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Permanently deletes content, with everything that only exists because of it.
   * This is `memory.forget`'s `archive_and_delete` for a `Content` node, and the
   * other end from {@link remove}: see {@link purgeContentAggregates} for what
   * goes, for what a plain delete of the base row would have failed on, and for
   * how it differs from `remove`.
   *
   * A photo's file goes with its content when nothing else uses it, and stays, reported
   * in `files.kept`, when something does: see {@link planWrappedFiles}. The files'
   * objects are queued in the transaction and deleted from the object store after it
   * commits ({@link purgeFilesWrappedBy}); what the store cannot delete then stays queued
   * for the retry sweep.
   *
   * Content attached to an event is purged like any other and the event is left
   * alone; purging the event is what takes its content with it
   * ({@link CalendarEventService.purge}).
   *
   * Everything is one transaction. Search is told afterwards, and the ids that
   * were not the caller's, or no longer exist, are simply left out of the result.
   * A failure leaves everything as it was, bytes included.
   *
   * @returns the ids that were purged, and what was done about the files they wrapped.
   */
  async purge(context: UserServiceContext, ids: string[]): Promise<PurgedContentAggregates> {
    const requested = Array.from(new Set(ids));

    if (requested.length === 0) {
      return { contentIds: [], files: nothingWrapped(), queuedObjectIds: [] };
    }

    const purged = await this.contentRepository.manager.transaction((manager) =>
      purgeContentAggregates(manager, context.userId, requested, { objects: this.storedObjects }),
    );

    await this.drainQueuedObjects(purged.queuedObjectIds);

    // The index rows were deleted in the transaction. This tells anything else
    // that listens, and is what announces a removal everywhere else in the app.
    for (const contentId of purged.contentIds) {
      await this.sendAfterCommit(ContentRemovedEvent, { contentId });
    }

    for (const fileId of purged.files.fileIds) {
      await this.sendAfterCommit(FileRemovedEvent, { fileId });
    }

    return purged;
  }

  /**
   * The content row a provenance triple already resolves to, if any.
   *
   * The per-row connector transforms cannot use `createMany`'s ON CONFLICT
   * path (it does not emit ContentCreatedEvent, so the row would not be
   * indexed until a manual backfill), and `search()` has no triple filter.
   * This is the read half of their find-then-update, mirroring
   * CommunicationService.findBySource.
   */
  async findBySource(
    context: ServiceContext,
    source: { source_type: string; source_system: string; source_id: string },
  ): Promise<Content | null> {
    const entity = await this.contentRepository.findOne({
      where: {
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
        sourceType: source.source_type,
        sourceSystem: source.source_system,
        sourceId: source.source_id,
      },
    });

    if (!entity) {
      return null;
    }

    const [content] = await this.composeMany([entity]);

    return content ?? null;
  }

  /**
   * Moves this user's content rows from one `source_system` to another, in
   * place, for a producer whose key changed system and kept its id. Each row
   * keeps its uuid, so the message that names it, its graph node and edges, its
   * search rows and HBPE's labels all still name it. The ledger rows that
   * recorded the old identity move too, `platform` included: the content
   * library's How filter reads the ledger before the column
   * ({@link effectiveSourceSystemSql}).
   *
   * Called ahead of an insert, it makes the insert find the moved row instead of
   * writing a second one beside it. That is how a Messenger attachment
   * catalogued under `facebook` (before #2912) converges when it arrives again:
   * migration 20261002005332 moved the rows present when it ran, and this
   * catches one that comes back later, from a portability archive exported
   * before it (an archive carries no schema version, so no migration reaches
   * its rows) or from a writer still running the old code.
   *
   * A row moves only while its new key is free. When both keys are taken, the
   * pair is a twin for that migration's teardown, and an import leaves it alone.
   *
   * `updated_at` is not touched: the explorer's chronological browse places
   * content by it ({@link getEntitiesForContents}), and a corrected label is
   * not a content change.
   *
   * @returns the ids of the rows that moved.
   */
  async rekeySourceSystem(
    context: UserServiceContext,
    rekey: { from: string; to: string; sourceIds: readonly string[] },
  ): Promise<string[]> {
    const sourceIds = Array.from(new Set(rekey.sourceIds));

    if (sourceIds.length === 0 || rekey.from === rekey.to) {
      return [];
    }

    // The platform each system's arrivals are ledgered under when the producer
    // names none, which is how `ledgerArrival` and `createManyDetailed` stamp it.
    const fromPlatform = ledgerPlatform(rekey.from);
    const toPlatform = ledgerPlatform(rekey.to);

    return this.contentRepository.manager.transaction(async (manager) => {
      const moved: Array<{ id: string; source_id: string }> = await manager.query(
        `WITH moved AS (
           UPDATE ci.content c
              SET source_system = $3
            WHERE c.user_id = $1
              AND c.source_system = $2
              AND c.source_id = ANY($4::text[])
              AND NOT EXISTS (
                SELECT 1
                  FROM ci.content taken
                 WHERE taken.user_id = c.user_id
                   AND taken.source_system = $3
                   AND taken.source_id = c.source_id)
           RETURNING c.id, c.source_id
         )
         SELECT id, source_id FROM moved`,
        [context.userId, rekey.from, rekey.to, sourceIds],
      );

      if (moved.length === 0) {
        return [];
      }

      const movedSourceIds = moved.map((row) => row.source_id);
      const params = [
        context.userId,
        rekey.from,
        rekey.to,
        moved.map((row) => row.id),
        movedSourceIds,
        fromPlatform,
        toPlatform,
      ];

      // The ledger's unique key leaves out `record_id`, so a row already holding
      // the new key would make the re-key collide. One that names a record that
      // is gone (`remove` leaves ledger rows behind) evidences nothing.
      await manager.query(
        `DELETE FROM ci.record_sources stale
          WHERE stale.user_id = $1
            AND stale.record_table = 'content'
            AND stale.source_system = $2
            AND stale.source_id = ANY($3::text[])
            AND NOT EXISTS (SELECT 1 FROM ci.content c WHERE c.id = stale.record_id)`,
        [context.userId, rekey.to, movedSourceIds],
      );
      // Anything else still holding it makes the old-key arrival redundant.
      await manager.query(
        `DELETE FROM ci.record_sources rs
          USING unnest($4::uuid[], $5::text[]) AS m(id, source_id)
          WHERE rs.user_id = $1
            AND rs.record_table = 'content'
            AND rs.record_id = m.id
            AND rs.source_system = $2
            AND rs.source_id = m.source_id
            AND EXISTS (
              SELECT 1
                FROM ci.record_sources held
               WHERE held.user_id = rs.user_id
                 AND held.record_table = 'content'
                 AND held.source_type = rs.source_type
                 AND held.source_system = $3
                 AND held.source_id = rs.source_id
                 AND held.platform IS NOT DISTINCT FROM
                       (CASE WHEN rs.platform IS NOT DISTINCT FROM $6::text THEN $7::text ELSE rs.platform END))`,
        params,
      );
      await manager.query(
        `UPDATE ci.record_sources rs
            SET source_system = $3,
                platform = CASE WHEN rs.platform IS NOT DISTINCT FROM $6::text THEN $7::text ELSE rs.platform END
           FROM unnest($4::uuid[], $5::text[]) AS m(id, source_id)
          WHERE rs.user_id = $1
            AND rs.record_table = 'content'
            AND rs.record_id = m.id
            AND rs.source_system = $2
            AND rs.source_id = m.source_id`,
        params,
      );

      return moved.map((row) => row.id);
    });
  }

  async search(context: ServiceContext, filters: SearchContentDto): Promise<Content[]> {
    // title lives on the CTI base row; join ci.entities so title filters and
    // egress composition share one query.
    let executable = this.contentRepository
      .createQueryBuilder('content')
      .innerJoin(BaseEntity, 'base', "base.entity_id = content.id AND base.entity_type = 'Content'")
      .addSelect('base.name', 'base_name')
      .addSelect('base.description', 'base_description');

    if (context.userId !== SYSTEM_USER) {
      executable = executable.andWhere('content.user_id = :userId', { userId: context.userId });
    }

    if (filters.type !== undefined) {
      executable = executable.andWhere('content.type = :type', { type: filters.type });
    }

    if (filters.title !== undefined) {
      executable = executable.andWhere('base.name = :title', { title: filters.title });
    }

    if (filters.text !== undefined) {
      executable = executable.andWhere('content.text = :text', { text: filters.text });
    }

    if (filters.url !== undefined) {
      executable = executable.andWhere('content.url = :url', { url: filters.url });
    }

    if (filters.mimetype !== undefined) {
      executable = executable.andWhere('content.mimetype = :mimetype', { mimetype: filters.mimetype });
    }

    if (filters.external_id !== undefined) {
      executable = executable.andWhere('content.external_id = :externalId', {
        externalId: filters.external_id,
      });
    }

    if (filters.source_url !== undefined) {
      executable = executable.andWhere('content.source_url = :sourceUrl', {
        sourceUrl: filters.source_url,
      });
    }

    const { entities, raw } = await executable.getRawAndEntities<{
      base_name: string | null;
      base_description: string | null;
    }>();

    return entities.map((entity, index) =>
      ContentEntity.toEgressType(entity, {
        name: raw[index]?.base_name ?? null,
        description: raw[index]?.base_description ?? null,
      }),
    );
  }

  /**
   * Hourly UTC activity buckets for the activity rollup: content counted by
   * creation time, per user. Rows without an owner are skipped.
   */
  async aggregateHourlyActivity(options: HourlyActivityOptions = {}): Promise<HourlyContentCount[]> {
    const query = this.contentRepository
      .createQueryBuilder('content')
      .select('content.userId', 'user_id')
      .addSelect(`date_trunc('hour', content.createdAt, 'UTC')`, 'bucket_start')
      .addSelect('COUNT(*)::int', 'count')
      .where('content.userId IS NOT NULL')
      .groupBy('user_id')
      .addGroupBy('bucket_start');

    if (options.changedSince) {
      query.andWhere(
        touchedHourlyBucketsSql(
          { user: 'content.userId', bucket: 'content.createdAt' },
          {
            table: 'ci.content',
            userColumn: 'user_id',
            bucketColumn: 'created_at',
            changed: 'src.updated_at',
          },
        ),
        { changedSince: options.changedSince },
      );
    }

    const rows: Array<{ user_id: string; bucket_start: Date; count: number }> = await query.getRawMany();

    return rows.map((row) => ({ userId: row.user_id, bucketStart: row.bucket_start, count: row.count }));
  }
}
