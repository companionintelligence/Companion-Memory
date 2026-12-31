import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  Between,
  DataSource,
  In,
  IsNull,
  LessThanOrEqual,
  MoreThanOrEqual,
  Not,
  Raw,
  Repository,
} from 'typeorm';

import { SYSTEM_USER, type ServiceContext, type UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import {
  appendRecordSources,
  computeChunkSize,
  OWNED_TABLES,
  type OwnedLink,
  refuseForeignLinks,
  refuseForeignLinksByRow,
} from '@ci/common/persistence';

import {
  type ObjectObservation,
  ObjectObservationEntity,
  type ObservationBoundingBox,
} from '../entities/ObjectObservationEntity';
import type {
  CreateObjectObservationDto,
  FindObjectObservationsFilter,
  ResolveObjectObservationDto,
} from '../types';

import { LIVE_EVENT_SQL } from './CalendarEventService';

/**
 * The `metadata` key that puts a sighting a person unlinked back in the review
 * queue ({@link ObjectObservationService.sendBackToReview}). Any later answer
 * from a person ({@link ObjectObservationService.confirm}) takes it off.
 */
const SENT_BACK_TO_REVIEW = 'sentBackToReview';

/**
 * Denormalize a sighting onto the thing it is linked to.
 *
 * `last_seen_at` / `last_seen_place_entity_id` exist so the things list can
 * sort and filter without a per-row subquery over observations. Guarded on
 * the timestamp so an out-of-order backfill of old photos cannot walk a
 * thing's "last seen" backwards. The automatic resolution ladder
 * (`ObjectResolutionService`) and a person's answer
 * ({@link ObjectObservationService.confirm}) write it here. A thing minted from
 * a capture photo starts with it instead (`ThingVisionListener`).
 */
export async function touchObjectLastSeen(
  dataSource: DataSource,
  userId: string,
  objectId: string,
  observation: Pick<ObjectObservation, 'observedAt' | 'placeEntityId'>,
): Promise<void> {
  await dataSource.query(
    `UPDATE ci.objects
        SET last_seen_at = $3,
            last_seen_place_entity_id = COALESCE($4::uuid, last_seen_place_entity_id),
            updated_at = now()
      WHERE object_id = $2::uuid
        AND user_id = $1::uuid
        AND merged_into_object_id IS NULL
        AND (last_seen_at IS NULL OR last_seen_at < $3)`,
    [userId, objectId, observation.observedAt, observation.placeEntityId],
  );
}

/** Whether a person sent this sighting back to the review queue to say which thing it is. */
export function isSentBackToReview(observation: Pick<ObjectObservation, 'metadata'>): boolean {
  return observation.metadata?.[SENT_BACK_TO_REVIEW] === true;
}

/**
 * Decimal places a bbox is rounded to before it enters a detection key.
 *
 * Coordinates are normalized to 0..1, so three places is ~1 px on a 1000 px
 * edge. That is deliberately coarser than detector jitter (the same model over
 * the same JPEG re-decodes to boxes that differ in the fourth place) and far
 * finer than the gap between two distinct objects — which is the whole job of
 * this constant: absorb noise, never merge things.
 */
const DETECTION_KEY_BBOX_PRECISION = 3;

/**
 * Version tag on every derived detection key.
 *
 * Baked into the digest, so changing the derivation below produces keys that
 * cannot collide with keys already in the table. Bumping it re-keys every
 * detector-generated row: the next detector pass INSERTs rather than UPDATEs,
 * and the old rows are orphaned rather than silently mismatched. That is a
 * migration, not a routine change — bump it only with a plan for the old rows.
 */
const DETECTION_KEY_VERSION = 1;

/** Columns whose values a re-detection is allowed to refresh. */
const REFRESHABLE_COLUMNS = [
  'observed_at',
  'source_kind',
  'content_id',
  'file_id',
  'event_id',
  'place_entity_id',
  'location_coordinates',
  'label',
  'label_source',
  'detector',
  'detector_version',
  'detection_confidence',
  'bbox',
  'crop_content_id',
] as const;

/** What one {@link ObjectObservationService.createMany} call actually did. */
export interface ObjectObservationWriteResult {
  /** Rows that landed — inserted, or updated in place by their arbiter. */
  written: ObjectObservation[];
  /**
   * Rows that matched an existing sighting a HUMAN has confirmed, and were
   * therefore left exactly as they are. Not an error and not a failure: it is
   * the guard working. See {@link ObjectObservationService.createMany}.
   */
  protectedByConfirmation: number;
  /**
   * Rows that collapsed into an earlier row of the SAME batch because they
   * derived the same arbiter. Counted rather than silently dropped, because a
   * non-zero number here usually means a detector emitted the same box twice.
   */
  duplicatesInBatch: number;
  /**
   * Rows refused because they carried neither a provenance triple nor enough
   * material to derive a detection key. Never written — an unarbitered row
   * duplicates on every re-run, which is the failure this table's two partial
   * unique indexes exist to prevent.
   */
  rejectedUnarbitered: number;
}

/** A row, flattened for the `unnest` write. */
interface WritableRow {
  id: string | null;
  observedAt: Date;
  sourceKind: string;
  contentId: string | null;
  fileId: string | null;
  eventId: string | null;
  placeEntityId: string | null;
  lat: number | null;
  lon: number | null;
  label: string;
  labelSource: string | null;
  detector: string | null;
  detectorVersion: string | null;
  detectionConfidence: number | null;
  bbox: string | null;
  cropContentId: string | null;
  attributes: string;
  detectionKey: string | null;
  metadata: string;
  sourceType: string | null;
  sourceSystem: string | null;
  sourceId: string | null;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** A confidence is a number in [0, 1] or nothing. Anything else is nothing. */
function clampConfidence(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) {
    return null;
  }

  return Math.min(1, Math.max(0, value));
}

/** A bbox is four finite numbers or it is not a bbox. */
function validBbox(bbox: ObservationBoundingBox | null | undefined): ObservationBoundingBox | null {
  if (bbox == null) {
    return null;
  }

  const { x, y, w, h } = bbox;

  if (![x, y, w, h].every((value) => typeof value === 'number' && Number.isFinite(value))) {
    return null;
  }

  return { x, y, w, h };
}

/**
 * The idempotency arbiter for rows with no provenance triple, and the reason
 * this service — not its callers — owns it.
 *
 * ── Why two schemes ────────────────────────────────────────────────────────
 *
 * The migration describes the key as a digest of `(content_id, detector,
 * rounded bbox)`. That is exactly right for a detector that emits boxes, and it
 * is a data-loss bug for one that does not: `ThingVisionListener`'s Ollama vision
 * pass returns a LIST OF ITEMS WITH NO BOXES, so every object in the photo
 * would digest to the identical key and the whole image would collapse to one
 * observation — the same shape as the `hashItem` defect
 * `identity/naturalKey.ts` was written to fix, where a constant filename and no
 * record id collapsed a day of Netflix history into a single row.
 *
 * So the scheme is chosen by what the detector actually supplied, and NAMED in
 * the key so the two can never be confused:
 *
 *  - `box`   — an anchor, the detector, and the rounded box. Spatial identity.
 *    The label is deliberately NOT in it, so re-running a better model that
 *    relabels "cup" → "coffee mug" UPDATES the sighting instead of forking it.
 *  - `label` — an anchor, the detector, and the normalized label. Used only
 *    when there is no box, where the label is the sole discriminator available.
 *    The cost is the mirror image: a relabel here does fork the row, because
 *    nothing else distinguishes two sightings in the same image.
 *
 * `detector_version` is in NEITHER, on purpose. Re-running a newer build of the
 * same detector over the same pixels must update the row rather than duplicate
 * it — "must update in place, not duplicate" is the migration's requirement,
 * and putting the version in the key would violate it once per model upgrade.
 *
 * Returns `null` when there is not enough to be stable with, which the caller
 * turns into a refusal rather than an unarbitered insert.
 */
export function detectionKeyFor(dto: CreateObjectObservationDto): string | null {
  // content_id first (the migration's choice), file_id as the fallback anchor:
  // a CV pass over an upload knows the file long before a ci.content row for it
  // exists, and keying that pass on nothing would be worse than keying it on
  // the file.
  const anchor = dto.contentId ?? dto.fileId;

  if (anchor == null) {
    return null;
  }

  const detector = (dto.detector ?? '').trim() || 'unknown';
  const bbox = validBbox(dto.bbox);

  if (bbox != null) {
    const rounded = [bbox.x, bbox.y, bbox.w, bbox.h].map((value) =>
      value.toFixed(DETECTION_KEY_BBOX_PRECISION),
    );

    return `obs:v${DETECTION_KEY_VERSION}:box:${sha256Hex([anchor, detector, ...rounded].join('\0'))}`;
  }

  const label = dto.label.trim().toLowerCase();

  if (label === '') {
    return null;
  }

  return `obs:v${DETECTION_KEY_VERSION}:label:${sha256Hex([anchor, detector, label].join('\0'))}`;
}

/** A sighting's links that name another row: what a write or a resolution carries. */
interface ObservationLinkFields {
  contentId?: string | null;
  fileId?: string | null;
  eventId?: string | null;
  placeEntityId?: string | null;
  cropContentId?: string | null;
  resolvedObjectId?: string | null;
  resolvedProductId?: string | null;
}

/**
 * What a sighting links to, for {@link refuseForeignLinks}: the links an import of the account's
 * export checks. The keys on `event_id`, `place_entity_id` and the two resolution columns only
 * ask that the row exists, and the file and content columns have none. A file can be purged while
 * the sighting that names it stays, so `file_id` may name no file at all.
 */
function observationLinks(rows: readonly ObservationLinkFields[]): OwnedLink[] {
  return [
    { field: 'content_id', ...OWNED_TABLES.content, ids: rows.map((row) => row.contentId) },
    { field: 'crop_content_id', ...OWNED_TABLES.content, ids: rows.map((row) => row.cropContentId) },
    { field: 'file_id', ...OWNED_TABLES.files, ids: rows.map((row) => row.fileId), unknownIdsPass: true },
    { field: 'event_id', ...OWNED_TABLES.events, ids: rows.map((row) => row.eventId) },
    { field: 'place_entity_id', ...OWNED_TABLES.entities, ids: rows.map((row) => row.placeEntityId) },
    { field: 'resolved_object_id', ...OWNED_TABLES.objects, ids: rows.map((row) => row.resolvedObjectId) },
    {
      field: 'resolved_product_id',
      ...OWNED_TABLES.productModels,
      ids: rows.map((row) => row.resolvedProductId),
    },
  ];
}

/**
 * The only writer of `ci.object_observations` — the SIGHTING half of object
 * identity.
 *
 * The table shipped in migration `20260803223022` with a full column set, two
 * idempotency arbiters and a downstream edge projection
 * (`promote.edge_observation`) already built against it, and no writer at all.
 * Every consumer of the sighting layer — the CV listener's `Thing` branch, the
 * `capture.scan` promoter, and any future review UI — writes through here.
 *
 * ── The one rule ───────────────────────────────────────────────────────────
 *
 * DETECTION AND RESOLUTION ARE DIFFERENT CLAIMS, AND THIS CLASS NEVER LETS ONE
 * WRITE THE OTHER.
 *
 * `create`/`createMany` accept a {@link CreateObjectObservationDto}, which has
 * no way to express `resolvedObjectId`, `resolutionMethod` or
 * `confirmedByUser`; the write statement excludes those columns from its
 * `DO UPDATE SET` list, so a re-detection cannot touch them either. Resolution
 * arrives only through {@link resolve}, and `confirmed_by_user` only through
 * {@link confirm}. That is the type-level and SQL-level form of the
 * distinction the migration header states in prose: "a coffee mug is visible in
 * this photo" is not "I own this specific coffee mug".
 *
 * Nothing here writes `ci.objects`. Minting an owned unit from a sighting is
 * `ObjectResolutionService`'s job and it does not exist yet; until it does, a
 * sighting resolves to an object only when something else already created that
 * object and hands its id to {@link resolve}.
 *
 * ── Why raw SQL ────────────────────────────────────────────────────────────
 *
 * Three reasons, all structural: the table has TWO partial unique indexes and a
 * statement can name only one conflict target (so a mixed batch is two
 * statements); `location_coordinates` is `geography` and needs
 * `ST_MakePoint`; and `embedding` is `vector(768)`, unmapped by the entity by
 * design. Reads go back through the repository, which is what keeps 768 floats
 * per row out of every ordinary query.
 */
@Injectable()
export class ObjectObservationService {
  constructor(
    @InjectRepository(ObjectObservationEntity)
    private readonly observationRepository: Repository<ObjectObservationEntity>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(ObjectObservationService.name);
  }

  /**
   * Record one sighting.
   *
   * Returns `null` when the sighting matched an existing row a human has
   * already confirmed (left untouched), or when it carried no usable arbiter
   * (refused). Both are visible in the {@link createMany} result if the caller
   * needs to tell them apart.
   */
  async create(
    context: UserServiceContext,
    dto: CreateObjectObservationDto,
  ): Promise<ObjectObservation | null> {
    const result = await this.createMany(context, [dto]);

    return result.written[0] ?? null;
  }

  /**
   * Record a batch of sightings idempotently.
   *
   * ── The three things this does that a plain INSERT does not ───────────────
   *
   *  1. PICKS AN ARBITER PER ROW. A row with a `sourceId` is keyed on the
   *     provenance triple; a row without one gets a derived
   *     {@link detectionKeyFor} key. The two are written as separate statements
   *     because they hit different partial unique indexes and a statement can
   *     name only one `ON CONFLICT` target. A row that can supply neither is
   *     REFUSED, not inserted: an unarbitered row is a row that duplicates on
   *     every retry, and this table has two unique indexes precisely so that
   *     never happens.
   *
   *  2. COLLAPSES WITHIN-BATCH REPEATS FIRST. Two rows in one statement that
   *     share a conflict target make Postgres raise "ON CONFLICT DO UPDATE
   *     command cannot affect row a second time" and abort the WHOLE chunk —
   *     so a detector that emitted the same box twice would lose the entire
   *     slice, not the duplicate. They are folded in JS, last write winning,
   *     and counted.
   *
   *  3. REFUSES TO OVERWRITE A HUMAN. `DO UPDATE … WHERE NOT o.confirmed_by_user`
   *     is the same protection `ObjectPromoteStage` gives a promoted object
   *     row, and stronger: that one compares timestamps and can be fooled by a
   *     writer that forgets `updated_at`, this one reads the flag whose entire
   *     purpose is to mean "a human said so". Once a sighting is confirmed, no
   *     detector re-run rewrites its label, its box or its attributes.
   *
   * The resolution columns are absent from the update list entirely, so even an
   * UNconfirmed row keeps whatever it has been resolved to across re-detection.
   */
  async createMany(
    context: UserServiceContext,
    dtos: CreateObjectObservationDto[],
  ): Promise<ObjectObservationWriteResult> {
    const empty: ObjectObservationWriteResult = {
      written: [],
      protectedByConfirmation: 0,
      duplicatesInBatch: 0,
      rejectedUnarbitered: 0,
    };

    if (dtos.length === 0) {
      return empty;
    }

    await refuseForeignLinksByRow(this.dataSource, context.userId, dtos, observationLinks, 'sighting');

    // Partition by arbiter, folding within-batch repeats as we go. Two maps
    // rather than one because the arbiters live in different index spaces: a
    // triple and a detection key can never collide, so keying them together
    // would be a coincidence away from a wrong merge.
    const byTriple = new Map<string, WritableRow>();
    const byDetectionKey = new Map<string, WritableRow>();
    let duplicatesInBatch = 0;
    let rejectedUnarbitered = 0;

    for (const dto of dtos) {
      const label = dto.label?.trim() ?? '';

      if (label === '') {
        // The migration's words: "an observation with no label carries no
        // information". NOT NULL would catch an absent label; it would not
        // catch "   ".
        rejectedUnarbitered += 1;
        continue;
      }

      const sourceId = dto.sourceId?.trim() || null;
      const detectionKey = sourceId == null ? detectionKeyFor(dto) : null;

      if (sourceId == null && detectionKey == null) {
        rejectedUnarbitered += 1;
        continue;
      }

      const bbox = validBbox(dto.bbox);
      const coordinates = dto.coordinates ?? null;
      const lat = coordinates != null && Number.isFinite(coordinates.lat) ? coordinates.lat : null;
      const lon = coordinates != null && Number.isFinite(coordinates.lon) ? coordinates.lon : null;

      const row: WritableRow = {
        id: dto.id ?? null,
        observedAt: dto.observedAt,
        sourceKind: dto.sourceKind ?? 'photo',
        contentId: dto.contentId ?? null,
        fileId: dto.fileId ?? null,
        eventId: dto.eventId ?? null,
        placeEntityId: dto.placeEntityId ?? null,
        // Both or neither: a half-coordinate is not a location, and
        // ST_MakePoint with one NULL yields NULL anyway — deciding it here
        // keeps that from looking like a database quirk.
        lat: lat != null && lon != null ? lat : null,
        lon: lat != null && lon != null ? lon : null,
        label,
        labelSource: dto.labelSource ?? null,
        detector: dto.detector ?? null,
        detectorVersion: dto.detectorVersion ?? null,
        detectionConfidence: clampConfidence(dto.detectionConfidence),
        bbox: bbox != null ? JSON.stringify(bbox) : null,
        cropContentId: dto.cropContentId ?? null,
        attributes: JSON.stringify(dto.attributes ?? {}),
        detectionKey,
        metadata: JSON.stringify(dto.metadata ?? {}),
        sourceType: dto.sourceType ?? null,
        sourceSystem: dto.sourceSystem ?? null,
        sourceId,
      };

      const target = sourceId != null ? byTriple : byDetectionKey;
      // Identity is the (source_system, source_id) pair — source_type is
      // provenance and stays out of the key, matching
      // object_observations_source_identity_uniq.
      const key = sourceId != null ? `${row.sourceSystem ?? ''}\0${sourceId}` : (detectionKey as string);

      if (target.has(key)) {
        duplicatesInBatch += 1;
      }

      target.set(key, row);
    }

    const writtenIds: string[] = [];
    let attempted = 0;

    const partitions: Array<[WritableRow[], string]> = [
      [[...byTriple.values()], '(owner_user_id, source_system, source_id) WHERE source_id IS NOT NULL'],
      [[...byDetectionKey.values()], '(owner_user_id, detection_key) WHERE detection_key IS NOT NULL'],
    ];

    for (const [rows, conflictTarget] of partitions) {
      if (rows.length === 0) {
        continue;
      }

      attempted += rows.length;
      writtenIds.push(...(await this.writeRows(context, rows, conflictTarget)));
    }

    const written = await this.hydrate(context, writtenIds);

    return {
      written,
      // Every row we attempted that did not come back from RETURNING was
      // excluded by the confirmed_by_user guard — it is the only clause that
      // can exclude one.
      protectedByConfirmation: attempted - writtenIds.length,
      duplicatesInBatch,
      rejectedUnarbitered,
    };
  }

  /**
   * Attach a sighting to an owned unit and/or a catalog product.
   *
   * Deliberately cannot set `confirmed_by_user`, and rejects
   * `resolutionMethod: 'user'` — a decision a machine reached is not a decision
   * a human made, and the flag that distinguishes them is the one thing
   * downstream consumers are entitled to trust. Use {@link confirm} for that.
   *
   * Passing `null` for both ids with method `'none'` is how a wrong resolution
   * is retracted; the sighting itself survives, which is the point of keeping
   * the two layers apart.
   */
  async resolve(
    context: ServiceContext,
    id: string,
    dto: ResolveObjectObservationDto,
  ): Promise<ObjectObservation | null> {
    if ((dto.resolutionMethod as string) === 'user') {
      throw new Error(
        "resolutionMethod 'user' is reserved for ObjectObservationService.confirm(), which is the " +
          'only writer of confirmed_by_user. A machine-reached resolution must name the method it ' +
          'actually used (identifier | embedding | place_prior | label).',
      );
    }

    const existing = await this.findById(context, id);

    if (existing == null) {
      return null;
    }

    if (existing.confirmedByUser || existing.resolutionMethod === 'user') {
      // Same rule as the write path: a human's answer is not a machine's to
      // revise. Method `user` without the flag is a "no" (`rejectObservation`)
      // or a retraction, and that is an answer too. Returned unchanged rather
      // than thrown, because a resolver sweeping a batch should skip these,
      // not abort.
      this.logger.log('Observation was answered by a person, leaving resolution untouched', {
        observationId: id,
      });

      return existing;
    }

    // `user_id`, the account the sighting belongs to and the column the import scopes it by.
    // `owner_user_id` is an attribution that may name no one.
    await refuseForeignLinks(this.dataSource, existing.userId, observationLinks([dto]), 'sighting');

    await this.observationRepository.update(
      { id, ...(context.userId !== SYSTEM_USER && { userId: context.userId }) },
      {
        resolvedObjectId: dto.resolvedObjectId ?? null,
        resolvedProductId: dto.resolvedProductId ?? null,
        resolutionMethod: dto.resolutionMethod,
        resolutionConfidence: clampConfidence(dto.resolutionConfidence),
      },
    );

    return this.findById(context, id);
  }

  /**
   * Record that a HUMAN confirmed (or retracted) this sighting's resolution.
   *
   * The only writer of `confirmed_by_user` in the codebase. Confirming sets
   * `resolution_method = 'user'`, because after a person has looked at it the
   * method that matters is that a person looked at it.
   *
   * Retracting (`confirmed: false`) clears the flag but LEAVES the resolution
   * in place under method `'user'`: "I am no longer certain" is not "this was
   * never linked", and throwing the link away would lose the only record of
   * what the human thought.
   *
   * Every answer takes the {@link SENT_BACK_TO_REVIEW} mark off, except the one
   * that sets it ({@link sendBackToReview}, through `sendBackToReview: true`).
   *
   * A thing named without a product brings its own product along when it has
   * one, so the sighting's product link agrees with the thing it is linked to.
   * A sighting sent back from another thing keeps its product link (see
   * {@link sendBackToReview}), and picking a thing of another product in
   * review must replace it rather than leave the two links disagreeing. A thing
   * whose product is not known leaves the sighting's product link as it is.
   *
   * A confirmed link is a sighting of that thing, so it moves the thing's "last
   * seen" ({@link touchObjectLastSeen}) the way an automatic match does. A
   * retraction or "not a thing" leaves it alone.
   */
  async confirm(
    context: ServiceContext,
    id: string,
    confirmed = true,
    resolution?: Pick<ResolveObjectObservationDto, 'resolvedObjectId' | 'resolvedProductId'>,
    options: { sendBackToReview?: boolean; whileLinkedTo?: string } = {},
  ): Promise<ObjectObservation | null> {
    const existing = await this.findById(context, id);

    if (existing == null) {
      return null;
    }

    if (resolution != null) {
      await refuseForeignLinks(this.dataSource, existing.userId, observationLinks([resolution]), 'sighting');
    }

    const thingProductId =
      resolution?.resolvedObjectId != null && resolution.resolvedProductId === undefined
        ? await this.productOfThing(existing.userId, resolution.resolvedObjectId)
        : null;

    await this.observationRepository.update(
      {
        id,
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
        // Only while the row is still linked to that thing: a merge or another
        // answer between the read above and this write leaves it alone.
        ...(options.whileLinkedTo !== undefined && { resolvedObjectId: options.whileLinkedTo }),
      },
      {
        confirmedByUser: confirmed,
        resolutionMethod: 'user',
        // A human's answer has no meaningful sub-1 confidence: they either said
        // it or they did not.
        resolutionConfidence: confirmed ? 1 : null,
        // An answer, so the sighting no longer waits in the review queue for
        // one, unless the answer is "ask me again".
        metadata: () =>
          options.sendBackToReview
            ? `metadata || '{"${SENT_BACK_TO_REVIEW}": true}'::jsonb`
            : `metadata - '${SENT_BACK_TO_REVIEW}'`,
        ...(resolution?.resolvedObjectId !== undefined && {
          resolvedObjectId: resolution.resolvedObjectId,
        }),
        ...(resolution?.resolvedProductId !== undefined && {
          resolvedProductId: resolution.resolvedProductId,
        }),
        ...(thingProductId != null && { resolvedProductId: thingProductId }),
      },
    );

    const updated = await this.findById(context, id);

    // What the row says now, not what was asked: an answer the guarded write
    // above did not apply must not move a thing's "last seen".
    if (updated?.confirmedByUser === true && updated.resolvedObjectId != null) {
      await touchObjectLastSeen(this.dataSource, updated.userId, updated.resolvedObjectId, updated);
    }

    return updated;
  }

  /** The catalog product of one of this user's things, or `null` when it has none or is not theirs. */
  private async productOfThing(userId: string, objectId: string): Promise<string | null> {
    const rows: Array<{ product_id: string | null }> = await this.dataSource.query(
      `SELECT product_id FROM ci.objects WHERE object_id = $1::uuid AND user_id::text = $2::text`,
      [objectId, userId],
    );

    return rows[0]?.product_id ?? null;
  }

  /**
   * Record that a HUMAN said this sighting is not the thing it was linked to,
   * and put it back in the review queue so they can say which thing it is.
   *
   * Not the same answer as "not a thing" (`confirm(id, false)` with the link
   * cleared), which takes the sighting out of the queue for good. "That is not
   * my mug" still leaves a thing in the photo that may be another of theirs.
   * It is still a person's answer (method `user`), so neither the resolution
   * ladder nor the vision listener links it to anything again; the
   * {@link SENT_BACK_TO_REVIEW} mark is what puts it in front of the person.
   *
   * Only the thing link goes. The product link stays, because "not my mug" is
   * not "not a mug of this kind", and the review queue reads the thing link
   * alone. Picking the right thing there replaces the product with that
   * thing's, when it has one ({@link confirm}). A sighting linked to a product
   * and no thing loses the product link instead: that is the only link the
   * answer can be about.
   *
   * A sighting linked to nothing is returned unchanged: "not this thing" says
   * nothing about one that was already answered "not a thing". So is one that
   * is no longer linked to `fromObjectId`, the thing the person was looking at:
   * a page opened before a merge or another answer must not unlink a sighting
   * from the thing it is linked to now.
   */
  async sendBackToReview(
    context: ServiceContext,
    id: string,
    fromObjectId?: string,
  ): Promise<ObjectObservation | null> {
    const existing = await this.findById(context, id);

    if (existing == null || (existing.resolvedObjectId == null && existing.resolvedProductId == null)) {
      return existing;
    }

    if (fromObjectId !== undefined && existing.resolvedObjectId !== fromObjectId) {
      return existing;
    }

    return this.confirm(
      context,
      id,
      false,
      existing.resolvedObjectId != null ? { resolvedObjectId: null } : { resolvedProductId: null },
      { sendBackToReview: true, ...(fromObjectId !== undefined && { whileLinkedTo: fromObjectId }) },
    );
  }

  /**
   * A Scan can reach Memory before its GLB does. Its retry is a new event, but
   * the detections still belong to the first one. Fill only the missing file
   * on unconfirmed sightings. Never move a sighting, change the source event,
   * or borrow a model across an intervening revision, even a deleted one.
   *
   * Either half can be promoted last. Compare adjacent events in ingest order
   * before testing visibility. Apart from the GLB and its upload status the
   * capture, including any consent, Tags and other attachments, must match.
   */
  async linkRecoveredScanModel(
    context: UserServiceContext,
    scan: { eventId: string; sourceSystem: string; scanId: string },
  ): Promise<number> {
    const [result] = await this.dataSource.query<Array<{ linked: number }>>(
      `WITH revisions AS (
         SELECT event.event_id, event.source_id, event.start_time, event.metadata,
                NOT event.is_deleted AND ${LIVE_EVENT_SQL} AS visible,
                lag(event.event_id) OVER (ORDER BY event.created_at, event.event_id) AS preceding
           FROM ci.events event
          WHERE event.user_id = $1::uuid AND event.source_system = $3
            AND event.event_type = 'capture.scan' AND event.source_type = 'capture'
            AND event.metadata ->> 'scan_id' = $4
       ), linked AS (
         UPDATE ci.object_observations o SET file_id = f.id, updated_at = now()
           FROM revisions earlier
           JOIN revisions later ON later.preceding = earlier.event_id
           JOIN ci.files f ON f.user_id = $1::uuid
            AND f.id = CASE WHEN pg_input_is_valid(later.metadata ->> 'glb_file_id', 'uuid')
                            THEN (later.metadata ->> 'glb_file_id')::uuid END
          WHERE $2::uuid IN (earlier.event_id, later.event_id)
            AND earlier.visible AND later.visible AND earlier.start_time = later.start_time
            AND regexp_replace(earlier.source_id, ':[a-f0-9]{12}$', '') =
                regexp_replace(later.source_id, ':[a-f0-9]{12}$', '')
            AND later.source_id ~ ':[a-f0-9]{12}$'
            AND f.content_type = 'model/gltf-binary' AND f.variant = 'ORIGINAL' AND f.deleted_at IS NULL
            AND f.key IS NOT NULL AND f.bucket IS NOT NULL
            AND NOT (later.metadata ? 'glb_skipped_reason')
            AND jsonb_typeof(earlier.metadata -> 'file_ids') = 'array'
            AND earlier.metadata -> 'glb_file_id' = 'null'::jsonb
            AND earlier.metadata ? 'glb_skipped_reason'
            AND later.metadata -> 'file_ids' = jsonb_build_array(f.id) || (earlier.metadata -> 'file_ids')
            AND earlier.metadata - ARRAY['glb_file_id', 'glb_skipped_reason', 'file_ids'] =
                later.metadata - ARRAY['glb_file_id', 'glb_skipped_reason', 'file_ids']
            AND o.user_id = $1::uuid AND o.owner_user_id = $1::uuid
            AND o.event_id = earlier.event_id AND o.file_id IS NULL AND NOT o.confirmed_by_user
            AND o.source_type = 'promote.observation' AND o.source_system = $3
            AND o.source_kind = 'live_camera' AND o.metadata ->> 'promoted_by' = 'promote.observation'
            AND o.metadata ->> 'scan_id' = $4
         RETURNING o.observation_id
       )
       SELECT count(*)::int AS linked FROM linked`,
      [context.userId, scan.eventId, scan.sourceSystem, scan.scanId],
    );

    return result?.linked ?? 0;
  }

  /**
   * Hard-deletes the sightings a scan's Tags left behind once the revision that
   * owns them stopped carrying them. `keyPrefix` is the scope the Tags were keyed
   * with (`mesh:<scope>:`) and `keep` holds the identities the latest revision still
   * has. Every other row under that prefix goes, confirmed or not: a Tag removed in
   * Companion Scan was wrong or unwanted, so its sighting should not stay as a fact.
   * The removal itself remains in the scan's push history.
   *
   * Returns the number of rows deleted.
   */
  async retireMeshSightings(
    context: UserServiceContext,
    args: { sourceSystem: string; sourceType: string; keyPrefix: string; keep: readonly string[] },
  ): Promise<number> {
    // The key column is `observation_id`. There is no `o.id`: naming it failed the whole statement. The promote
    // stage, which retires before it writes, then wrote no sighting at all (the integration spec runs this one).
    const [result] = await this.dataSource.query<Array<{ deleted: number }>>(
      `WITH deleted AS (
         DELETE FROM ci.object_observations o
          WHERE o.owner_user_id = $1::uuid
            AND o.source_type = $2
            AND o.source_system = $3
            AND o.metadata ->> 'source' = 'mesh_objects'
            AND starts_with(o.source_id, $4)
            AND NOT (o.source_id = ANY($5::text[]))
         RETURNING o.observation_id
       )
       SELECT count(*)::int AS deleted FROM deleted`,
      [context.userId, args.sourceType, args.sourceSystem, args.keyPrefix, [...args.keep]],
    );

    return result?.deleted ?? 0;
  }

  async findById(context: ServiceContext, id: string): Promise<ObjectObservation | null> {
    return this.observationRepository.findOne({
      where: {
        id,
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
      },
    });
  }

  /** Scoped read. Every filter is optional; the default is "this user's sightings, newest first". */
  async find(
    context: ServiceContext,
    filter: FindObjectObservationsFilter = {},
  ): Promise<ObjectObservation[]> {
    const { limit = 100, offset = 0 } = filter;

    return this.observationRepository.find({
      where: {
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
        ...(filter.placeEntityId != null && { placeEntityId: filter.placeEntityId }),
        ...(filter.contentId != null && { contentId: filter.contentId }),
        ...(filter.fileId != null && { fileId: filter.fileId }),
        ...(filter.eventId != null && { eventId: filter.eventId }),
        ...(filter.label != null && { label: filter.label }),
        ...(filter.resolved != null && {
          resolvedObjectId: filter.resolved ? Not(IsNull()) : IsNull(),
        }),
        ...(filter.confirmedByUser != null && { confirmedByUser: filter.confirmedByUser }),
        ...(filter.reviewedByUser != null && {
          resolutionMethod: filter.reviewedByUser ? 'user' : Not('user' as const),
        }),
        ...(filter.observedFrom != null &&
          filter.observedTo != null && {
            observedAt: Between(filter.observedFrom, filter.observedTo),
          }),
        ...(filter.observedFrom != null &&
          filter.observedTo == null && { observedAt: MoreThanOrEqual(filter.observedFrom) }),
        ...(filter.observedFrom == null &&
          filter.observedTo != null && { observedAt: LessThanOrEqual(filter.observedTo) }),
      },
      order: { observedAt: 'DESC' },
      take: limit,
      skip: offset,
    });
  }

  /**
   * The review queue: sightings nobody has confirmed and nothing has resolved,
   * newest first.
   *
   * Served by `object_observations_review_idx`, the partial index the migration
   * added for this query. It also leaves out sightings a person already
   * answered "not a thing" (`rejectObservation`: unconfirmed, unlinked, method
   * `user`). They match the index predicate too, so they stayed at the top of
   * the queue however often they were rejected, and the resolution sweep that
   * reads this queue could link them again. The index does not carry that
   * extra predicate, so rejected rows are still in it and get filtered out on
   * read.
   *
   * A sighting a person unlinked from a thing ("No" on the thing's page,
   * {@link sendBackToReview}) is answered too, but it carries the
   * {@link SENT_BACK_TO_REVIEW} mark and is the one answered row the queue
   * shows: the person still has to say which thing it is. `sentBack: false`
   * leaves those out, for a machine sweep that could only skip them.
   */
  async findForReview(
    context: ServiceContext,
    limit = 100,
    offset = 0,
    { sentBack = true }: { sentBack?: boolean } = {},
  ): Promise<ObjectObservation[]> {
    const waiting = {
      ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
      confirmedByUser: false,
      resolvedObjectId: IsNull(),
    };

    return this.observationRepository.find({
      where: [
        { ...waiting, resolutionMethod: Not('user' as const) },
        ...(sentBack
          ? [
              {
                ...waiting,
                resolutionMethod: 'user' as const,
                metadata: Raw((column) => `(${column} ->> '${SENT_BACK_TO_REVIEW}') = 'true'`),
              },
            ]
          : []),
      ],
      order: { observedAt: 'DESC' },
      take: limit,
      skip: offset,
    });
  }

  /**
   * One chunked, idempotent multi-row upsert.
   *
   * `unnest` over parallel arrays, so the bind-parameter count is CONSTANT in
   * the row count (23 arrays, not 23 × rows) and the 65535 wire-protocol
   * ceiling is not the binding constraint here. The chunking is still real, and
   * it is about statement size and how long one statement holds its locks on a
   * multi-thousand-detection scan — the same reason `chunkedConflictInsert`
   * exists.
   */
  private async writeRows(
    context: UserServiceContext,
    rows: WritableRow[],
    conflictTarget: string,
  ): Promise<string[]> {
    const userId = context.userId;
    const chunkSize = computeChunkSize(this.observationRepository.metadata.columns.length);
    const ids: string[] = [];

    const updates = REFRESHABLE_COLUMNS.map((column) => `${column} = excluded.${column}`).join(
      ',\n            ',
    );

    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize);

      const returned = await this.dataSource.query<
        Array<{
          observation_id: string;
          source_type: string | null;
          source_system: string | null;
          source_id: string | null;
        }>
      >(
        `INSERT INTO ci.object_observations AS o (
           observation_id, user_id, owner_user_id, observed_at, source_kind,
           content_id, file_id, event_id, place_entity_id, location_coordinates,
           label, label_source, detector, detector_version, detection_confidence,
           bbox, crop_content_id, attributes, detection_key, metadata,
           source_type, source_system, source_id
         )
         SELECT COALESCE(u.id, ci.gen_uuid_v7()),
                $1::uuid,
                -- owner_user_id is NOT decorative: both unique indexes are
                -- keyed on it, so leaving it NULL would make the whole
                -- idempotency argument false (the same trap ObjectPromoteStage
                -- documents for ci.objects).
                $1::uuid,
                u.observed_at, u.source_kind,
                u.content_id, u.file_id, u.event_id, u.place_entity_id,
                CASE WHEN u.lat IS NOT NULL AND u.lon IS NOT NULL
                     THEN ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326)::geography
                END,
                u.label, u.label_source, u.detector, u.detector_version, u.detection_confidence,
                u.bbox, u.crop_content_id, COALESCE(u.attributes, '{}'::jsonb),
                u.detection_key, COALESCE(u.metadata, '{}'::jsonb),
                u.source_type, u.source_system, u.source_id
           FROM unnest(
                  $2::uuid[], $3::timestamptz[], $4::text[], $5::uuid[], $6::uuid[],
                  $7::uuid[], $8::uuid[], $9::float8[], $10::float8[], $11::text[],
                  $12::text[], $13::text[], $14::text[], $15::real[], $16::jsonb[],
                  $17::uuid[], $18::jsonb[], $19::text[], $20::jsonb[], $21::text[],
                  $22::text[], $23::text[]
                ) AS u(id, observed_at, source_kind, content_id, file_id,
                       event_id, place_entity_id, lat, lon, label,
                       label_source, detector, detector_version, detection_confidence, bbox,
                       crop_content_id, attributes, detection_key, metadata, source_type,
                       source_system, source_id)
         ON CONFLICT ${conflictTarget}
         DO UPDATE SET
            ${updates},
            -- MERGED, not replaced: a reviewer's note or another writer's key
            -- in either bag survives a re-detection.
            attributes = COALESCE(o.attributes, '{}'::jsonb) || excluded.attributes,
            metadata   = COALESCE(o.metadata, '{}'::jsonb) || excluded.metadata,
            updated_at = now()
          -- THE HUMAN GUARD. resolved_object_id, resolved_product_id,
          -- resolution_method, resolution_confidence and confirmed_by_user are
          -- absent from the SET list above, so a re-detection never revises a
          -- resolution. This clause goes further and freezes the DETECTION
          -- columns too once a person has confirmed the sighting: after someone
          -- has looked at it and said yes, the label they agreed to is not the
          -- next model's to overwrite.
          WHERE NOT o.confirmed_by_user
         RETURNING o.observation_id, o.source_type, o.source_system, o.source_id`,
        [
          userId,
          chunk.map((row) => row.id),
          chunk.map((row) => row.observedAt),
          chunk.map((row) => row.sourceKind),
          chunk.map((row) => row.contentId),
          chunk.map((row) => row.fileId),
          chunk.map((row) => row.eventId),
          chunk.map((row) => row.placeEntityId),
          chunk.map((row) => row.lat),
          chunk.map((row) => row.lon),
          chunk.map((row) => row.label),
          chunk.map((row) => row.labelSource),
          chunk.map((row) => row.detector),
          chunk.map((row) => row.detectorVersion),
          chunk.map((row) => row.detectionConfidence),
          chunk.map((row) => row.bbox),
          chunk.map((row) => row.cropContentId),
          chunk.map((row) => row.attributes),
          chunk.map((row) => row.detectionKey),
          chunk.map((row) => row.metadata),
          chunk.map((row) => row.sourceType),
          chunk.map((row) => row.sourceSystem),
          chunk.map((row) => row.sourceId),
        ],
      );

      ids.push(...returned.map((row) => row.observation_id));

      // Ledger the arrivals that carried a full triple (detection-key rows

      // have none) — inserts AND refresh-hits alike evidence the record.

      await appendRecordSources(
        this.dataSource.manager,
        { table: 'object_observations', userId },
        returned
          .filter((row) => row.source_type != null && row.source_system != null && row.source_id != null)
          .map((row) => ({
            recordId: row.observation_id,
            sourceType: row.source_type!,
            sourceSystem: row.source_system!,
            sourceId: row.source_id!,
            importRunId: context.importRunId ?? null,
          })),
      );
    }

    return ids;
  }

  /** Re-read written rows through the repository, so `embedding` stays out of the result. */
  private async hydrate(context: ServiceContext, ids: string[]): Promise<ObjectObservation[]> {
    if (ids.length === 0) {
      return [];
    }

    const chunkSize = computeChunkSize(1);
    const found: ObjectObservationEntity[] = [];

    for (let offset = 0; offset < ids.length; offset += chunkSize) {
      found.push(
        ...(await this.observationRepository.find({
          where: {
            id: In(ids.slice(offset, offset + chunkSize)),
            ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
          },
        })),
      );
    }

    return found;
  }
}
