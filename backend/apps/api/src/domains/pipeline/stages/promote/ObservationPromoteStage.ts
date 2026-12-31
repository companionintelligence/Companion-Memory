import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { type UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
// The memory domain's PUBLIC barrel — `no-cross-domain-internals` allows
// `index.ts` and nothing else. `ObjectObservationService` is the sole writer of
// `ci.object_observations` and owns both idempotency arbiters; `PlaceService`
// owns the PostGIS nearest-place read. Re-implementing either here would give
// the sighting table a second writer with its own opinion about identity, which
// is the thing that made `ci.objects` hard.
import {
  ObjectObservationService,
  PlaceService,
  type CreateObjectObservationDto,
  canonicalSystem,
  platformIdentity,
} from '@ci/domains/memory';

import { PIPELINE_QUEUES } from '../../constants';
import type { Stage, StageResult, StageSource } from '../../types';
import { STAGE_VERSIONS, type StageVersion } from '../../versions';

/**
 * This stage's id. Becomes `STAGE_IDS.PROMOTE_OBSERVATION`, and this const its
 * alias, in the same change that lands the wiring.
 *
 * IDS ARE PERMANENT — the id is the third component of `ci.pipeline_state`'s
 * primary key.
 */
export const PROMOTE_OBSERVATION_STAGE_ID = 'promote.observation';

/** The ledger `entity_type` this stage records under. */
const ENTITY_TYPE = 'event';

/**
 * v3 — `metadata.mesh_objects` become sightings too.
 *
 * Companion Scan sends two populations of objects on one event: `objects`, the
 * splat detector's boxes, and `mesh_objects`, the detections the user's capture
 * session placed in world space (the Tags). v1 and v2 read only `objects`, so a
 * scan with Tags and no splat detections was skipped as `no_detected_objects`.
 * v3 reads both (see {@link extractMeshObjects}). Every scan promoted at v2 is
 * promoted once more; a mesh object's identity is scoped to its scan, so a scan
 * whose objects were already written is updated in place rather than doubled.
 *
 * v2 — each sighting keeps its object's oriented box.
 *
 * v1 read `{label, position}`, which was the whole wire when it shipped. The
 * push now sends each object as an oriented box (see {@link ScanBox}) and v2
 * keeps it, so every scan promoted at v1 is promoted once more. That pass
 * updates v1's sightings in place rather than adding a second set: the
 * per-object id is built from the label and `position`, `position` is the
 * box's centre, so the id does not change when the box arrives. A sighting a
 * person has confirmed keeps what it had (`ObjectObservationService.createMany`).
 *
 * A literal, for the same reason `promote.object`'s is: this stage reads
 * nothing another stage produces. It reads `capture.scan` metadata, which
 * arrives whole from `/v1/events` and is never rewritten.
 *
 * Bump when {@link extractScanObjects} changes what it extracts.
 */
export const PROMOTE_OBSERVATION_VERSION = 3;

/**
 * `ci.events.event_type` for a Companion Scan room capture.
 *
 * `/v1/events` writes `event_type` straight from the record's `kind`
 * (`BulkIngestController`), so the value Companion Scan sends in `kind:
 * 'capture.scan'` IS this string. Not a mapping, an identity — which is why
 * there is no translation table anywhere in this file.
 */
const SCAN_EVENT_TYPE = 'capture.scan';

/**
 * `source_kind` recorded for a scan sighting.
 *
 * `object_observations_source_kind_check` admits exactly
 * `photo | video_frame | live_camera | screenshot | manual`, and a room scan is
 * none of them precisely. `live_camera` is the closest TRUE statement — the
 * labels come from a live camera sweep of a room, not from a still, a video
 * file, a screen grab or a person typing. Adding a `scan` value is a migration,
 * and this change deliberately does not touch the schema.
 */
const SCAN_SOURCE_KIND = 'live_camera';

/**
 * How near an existing place must be for a scan to be said to have happened
 * there, in metres.
 *
 * Consumer GPS on a phone indoors is routinely 20-50 m out, and the geo on a
 * scan is the device's fix at capture time. 150 m is wide enough to survive
 * that and narrow enough that "home" and the café at the end of the street do
 * not both match — which matters, because `place_entity_id` is the prior the
 * whole resolution ladder leans on: the migration's argument is that a "mug" at
 * home resolves against a small candidate set while the same label in a café
 * correctly resolves to nothing.
 *
 * Nothing is CREATED at this radius. A scan somewhere with no known place stays
 * a sighting with coordinates and no place, which is the honest answer.
 */
const SCAN_PLACE_RADIUS_METERS = 150;

/** Decimals a scan-local coordinate is rounded to before it enters an id. */
const SCAN_POSITION_PRECISION = 2;

/**
 * `source_system` when the event carries none.
 *
 * NOT defensive padding — it closes an unbounded-duplication hole. The triple
 * index is `UNIQUE (owner_user_id, source_type, source_system, source_id)`, and
 * in Postgres two NULLs in a multi-column unique index DO NOT CONFLICT. A row
 * written with a NULL `source_system` therefore matches nothing on the next
 * pass, so every re-promotion — every version bump, every dead-letter replay —
 * would INSERT a fresh set of sightings instead of updating them.
 *
 * `/v1/events` requires `source_system` (`captureEventSchema` has
 * `z.string().min(1)`), so a scan pushed by Companion Scan always has one. But
 * `ci.events.source_system` is NULLABLE and this stage selects on `event_type`
 * alone, so an event written by any other path is one NULL away from that
 * failure. Making the arbiter total costs a constant.
 */
const UNKNOWN_SOURCE_SYSTEM = 'unknown';

/**
 * `source_type` on every observation this stage writes.
 *
 * With the event's `source_system` and a per-object id it forms the provenance
 * triple `object_observations_source_identity_uniq` is keyed on, so re-promoting
 * a scan updates its sightings rather than minting a second set. Naming it
 * after the stage also isolates these rows from any other writer's, exactly as
 * `promote.object` does for `ci.objects`.
 */
const PROMOTED_SOURCE_TYPE = PROMOTE_OBSERVATION_STAGE_ID;

/**
 * The slice's candidate rows: undeleted scan events.
 *
 * The predicate is APPLICABILITY, never completion — no clause here references
 * `ci.object_observations`. A `NOT EXISTS` against the sightings would make the
 * candidate set shrink as the stage succeeded, which is the one-way ratchet the
 * ledger exists to remove: a version bump could never bring a promoted scan
 * back for re-extraction.
 */
export const PROMOTE_OBSERVATION_SOURCE: StageSource = {
  schema: 'ci',
  table: 'events',
  idColumn: 'event_id',
  userColumn: 'user_id',
  predicate: `s.event_type = '${SCAN_EVENT_TYPE}' AND COALESCE(s.is_deleted, false) = false`,
};

/** A `capture.scan` event, as far as this stage cares. */
export interface ScanRow {
  id: string;
  start_time: Date | null;
  metadata: Record<string, unknown> | null;
  source_system: string | null;
  location_entity_id: string | null;
  lat: number | null;
  lng: number | null;
}

/** A point or a size in a scan's own frame: three finite numbers. */
export interface ScanVec3 {
  x: number;
  y: number;
  z: number;
}

/** An orientation, as the xyzw quaternion the push writes. */
export interface ScanQuat {
  x: number;
  y: number;
  z: number;
  w: number;
}

/**
 * One object's ORIENTED BOX, as Companion Scan sends it. Stored on the sighting
 * as `attributes.scan_box`.
 *
 * Every geometry key is the wire's own name, copied verbatim, so the
 * `object_extents.convention` text on the scan event describes this record
 * too:
 *
 *  - `position` is the box's centre, in the splat's own frame and units, and
 *    `rotation` is its orientation in that frame;
 *  - `extent_m` is the full side lengths along the box's own axes, so x, y and
 *    z are not length, width and height, and `extent_mm` is the same lengths
 *    rounded to whole millimetres. Both are in the splat's units, which are
 *    metres in name only until a fit makes them so;
 *  - `extent_metric_m`, `position_project` and `rotation_project` are the same
 *    box in the Place's metric frame. The push adds them only when the scan's
 *    splat-align fit is good enough to convert a length, so `extent_metric_m`
 *    is the one size here that is in metres.
 *
 * A key the push left out is left out here, never defaulted.
 *
 * The first three keys come from the scan's `object_extents` block, which the
 * push says must travel with the numbers. `calibrated` and
 * `world_frame_aligned` are false on every push so far: the box is detector
 * output, not a measurement, and the splat frame is not tied to the frame the
 * scan's `location` is in. They are null when a payload has no such block. The
 * rest of the block (the caveat, and the parameters the detector ran with)
 * stays on the scan event, which the sighting's `event_id` points at.
 */
export interface ScanBox {
  frame: string | null;
  calibrated: boolean | null;
  world_frame_aligned: boolean | null;
  position: ScanVec3;
  rotation?: ScanQuat;
  extent_m?: ScanVec3;
  extent_mm?: ScanVec3;
  extent_metric_m?: ScanVec3;
  position_project?: ScanVec3;
  rotation_project?: ScanQuat;
}

/** The `object_extents` facts every box in one scan shares. */
type ScanBoxFrame = Pick<ScanBox, 'frame' | 'calibrated' | 'world_frame_aligned'>;

/** One detected object, after extraction and validation. */
export interface ScanObject {
  label: string;
  /** Scan-LOCAL coordinates, not degrees. See {@link extractScanObjects}. */
  position: ScanVec3 | null;
  /** Stable within the scan; the third component of the provenance triple. */
  objectKey: string;
  /** The object's oriented box, when the push sent one. */
  box: ScanBox | null;
}

/** The geo block a scan carries, once validated. */
export interface ScanLocation {
  lat: number;
  lng: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value != null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function vec3(value: unknown): ScanVec3 | null {
  if (!isRecord(value)) {
    return null;
  }

  const x = finiteNumber(value.x);
  const y = finiteNumber(value.y);
  const z = finiteNumber(value.z);

  return x != null && y != null && z != null ? { x, y, z } : null;
}

/** A size: three lengths, every one of them positive. A zero axis is not a box. */
function size3(value: unknown): ScanVec3 | null {
  const size = vec3(value);

  return size != null && size.x > 0 && size.y > 0 && size.z > 0 ? size : null;
}

function quaternion(value: unknown): ScanQuat | null {
  const xyz = vec3(value);
  const w = isRecord(value) ? finiteNumber(value.w) : null;

  return xyz != null && w != null ? { ...xyz, w } : null;
}

/**
 * The scan's geographic fix, from the payload rather than from a column.
 *
 * `/v1/events` folds `payload` into `metadata` and writes NO geo columns, so a
 * `capture.scan` row reaches Postgres with `location_coordinates` NULL — which
 * in turn means `promote.place` never selects it (that stage's predicate
 * requires both `location_coordinates` and `location_name`) and
 * `location_entity_id` stays NULL too. The event's own columns are still read
 * first, because an importer or a later stage may legitimately have filled
 * them; `metadata.location` is the fallback that actually fires today.
 *
 * Companion Scan writes `lon`, not `lng` (`memory_push.ts`). Both spellings are
 * accepted because this is a cross-repo wire and one of them being wrong here
 * is a silent NULL, not an error.
 */
export function extractScanLocation(row: ScanRow): ScanLocation | null {
  if (row.lat != null && row.lng != null) {
    return { lat: row.lat, lng: row.lng };
  }

  const location = isRecord(row.metadata) ? row.metadata.location : null;

  if (!isRecord(location)) {
    return null;
  }

  const lat = finiteNumber(location.lat);
  const lng = finiteNumber(location.lon) ?? finiteNumber(location.lng);

  return lat != null && lng != null ? { lat, lng } : null;
}

/**
 * Pull the detected objects out of a scan's metadata.
 *
 * ── BUILT FOR WHAT ARRIVES ─────────────────────────────────────────────────
 *
 * Companion Scan's `server/memory_push.ts` (the repository was CI-Spatial)
 * sends one entry per object its splat detector found, and each entry is now
 * an ORIENTED BOX: `position` (the centre), `rotation`, `extent_m` and
 * `extent_mm`, plus the same box in the Place's frame when the scan has a
 * metric fit. A sibling `object_extents` block names the frame and says what
 * the numbers are not (see {@link ScanBox}). For a detector sidecar that has no
 * boxes the push still ships `{label, position}` and nothing else, as every push
 * did before the boxes were added.
 *
 * So a sighting has a label, a point and, when the push sent one, its box, and
 * this function reads exactly those keys (see {@link extractScanBox}). There
 * is still no speculative parsing of `extent`, `bbox3d` or `dimensions`: no
 * push sends them, code that reads them cannot be tested against real data,
 * and a reader written for a wire that does not exist is how a fabricated
 * `dimensions` field ends up being believed downstream. The recorded pushes in
 * `src/domains/__tests__/support/fixtures/companion-scan/` are the wire this
 * is tested against. Each object's `confidence` and `frame_votes` arrive too,
 * and are not read yet. When the push widens again, this function and
 * {@link PROMOTE_OBSERVATION_VERSION} change together and every scan
 * re-promotes.
 *
 * `position` is SCAN-LOCAL: a point in the splat's own frame and units. It is
 * not latitude and longitude, not metres until a fit makes it so, and not
 * comparable between two scans of the same room. That is why it goes to
 * `attributes.scan_position` under an explicit `scan_frame: 'scan_local'` tag
 * and never near `location_coordinates`.
 */
export function extractScanObjects(row: ScanRow): ScanObject[] {
  const raw = isRecord(row.metadata) ? row.metadata.objects : null;

  if (!Array.isArray(raw)) {
    return [];
  }

  const frame = scanBoxFrame(row.metadata);
  const objects: ScanObject[] = [];

  raw.forEach((entry, index) => {
    if (!isRecord(entry)) {
      return;
    }

    const label = typeof entry.label === 'string' ? entry.label.trim() : '';

    if (label === '') {
      return;
    }

    const position = vec3(entry.position);

    // ── The per-object id, and why it is not the array index ───────────────
    //
    // A positional key is stable only while the array order is, and nothing
    // about the sidecar promises that: a re-run of splat-detect that emits the
    // same objects in a different order would UPDATE row 3 from "chair" to
    // "lamp" — a silent relabel of an existing sighting, which is worse than a
    // duplicate because nothing looks wrong afterwards.
    //
    // Label + rounded position is a real natural key inside one scan: two
    // detections at the same point with the same label ARE the same detection.
    // It is order-independent, and it survives the float jitter of a re-run at
    // centimetre rounding. This is `identity/naturalKey.ts`'s rule — a key
    // needs at least two non-temporal dimensions — applied to a scan.
    //
    // With no position there is only one dimension, so the ordinal comes back
    // as the second. `memory_push` filters those out before sending, so this
    // branch covers a malformed or hand-written payload rather than the wire.
    //
    // The box is deliberately NOT in the key. Its centre is `position`, which
    // is already here, and keeping the rest out means a scan promoted before
    // the push sent boxes keys every object exactly as it did then, so a
    // re-promotion updates those sightings instead of minting a second set.
    const objectKey =
      position != null
        ? sha256Hex(
            [
              label.toLowerCase(),
              position.x.toFixed(SCAN_POSITION_PRECISION),
              position.y.toFixed(SCAN_POSITION_PRECISION),
              position.z.toFixed(SCAN_POSITION_PRECISION),
            ].join('\0'),
          ).slice(0, 32)
        : `ordinal:${index}`;

    objects.push({ label, position, objectKey, box: extractScanBox(entry, position, frame) });
  });

  return objects;
}

/**
 * One capture-time detection from `metadata.mesh_objects`: a Tag the user's
 * capture session placed, resolved into the scan's world frame.
 */
export interface MeshScanObject {
  label: string;
  /**
   * `mesh:<scan_id>:<object_id>`, the identity this sighting is keyed on. The
   * `object_id` is `<label>_<NNN>` and counts from 1 within a scan, so it is
   * scoped by `scan_id`: another scan's `chair_001` is a different object.
   */
  objectKey: string;
  /** The object's `object_id` as sent, or null when the push sent none. */
  objectId: string | null;
  /** Scan-WORLD coordinates in {@link frame}. Never scan-local. */
  position: ScanVec3 | null;
  /** `mesh_object_frame.frame`, the frame `position` is in. Null when the push named none. */
  frame: string | null;
  /** `mesh_object_frame.units`: `m`, or `arbitrary` for a scan in the AR runtime's own unit. */
  units: string | null;
  /** The detector's score, as sent. */
  confidence: number | null;
  /** `label_source` as Memory's column admits it: `user`, or null (see {@link meshLabelSource}). */
  labelSource: 'user' | null;
  /** The wire's `label_source`, verbatim (`vision`, `user` or `scene`). */
  labelSourceWire: string | null;
  origin: string | null;
  description: string | null;
  /** The object's facts under Memory's column names, only those the push sent. */
  facts: Record<string, unknown> | null;
  /** Which source each fact came from (`vision`, `measured` or `user`), under the same names. */
  factsSource: Record<string, unknown> | null;
  /** The measured box, when the AR runtime sent one (`extent_m` and/or `rotation`). */
  box: ScanBox | null;
  /**
   * A hash of the object exactly as the push sent it. A promotion skips an
   * object whose stored print already matches, so a re-push writes only what
   * changed.
   */
  fingerprint: string;
}

/** Message keys a mesh object carries as Memory fact columns (`factsToMemoryProperties`). */
const MESH_FACT_KEYS = [
  'name',
  'category',
  'subcategory',
  'brand',
  'model',
  'condition',
  'colors',
  'color_hex',
  'materials',
  'composition',
  'length_mm',
  'width_mm',
  'height_mm',
  'mass_g',
  'volume_ml',
  'current_value',
  'currency',
] as const;

/** An `object_id` the push sends: the same pattern Companion Scan's reader accepts. */
const OBJECT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Pull the capture-time detections out of a scan's `mesh_objects`.
 *
 * ── What is mapped, and where it lands ─────────────────────────────────────
 *
 * Each entry becomes the same kind of sighting an `objects[]` entry does (see
 * {@link PROMOTE_OBSERVATION_VERSION}): a label, the scan's place and
 * coordinates, and in `attributes` the scan-world position, tagged with the
 * frame that `mesh_object_frame` names, plus the measured box when there is one.
 * The rest goes to `metadata`: the detector's score is `detectionConfidence`;
 * the description, origin, facts and fact sources are kept as sent.
 *
 * `label_source` is mapped as {@link meshLabelSource} explains. The wire's value
 * stays in `metadata.label_source_wire` either way.
 *
 * ── The identity ───────────────────────────────────────────────────────────
 *
 * `mesh:<scan_id>:<object_id>`. An entry with no usable `object_id` is keyed by
 * a hash of its label and position instead, which is still scan-scoped and
 * stable for an unchanged object. A scan with no `scan_id` (which the push always
 * sends) falls back to the event id for its scope.
 *
 * Entries with no label, and entries whose label is only spaces, are dropped.
 */
export function extractMeshObjects(row: ScanRow): MeshScanObject[] {
  const raw = isRecord(row.metadata) ? row.metadata.mesh_objects : null;

  if (!Array.isArray(raw)) {
    return [];
  }

  const frame = meshObjectFrame(row.metadata);
  const scope = scanIdOf(row) ?? row.id;
  const objects: MeshScanObject[] = [];

  for (const entry of raw) {
    if (!isRecord(entry)) {
      continue;
    }

    const label = typeof entry.label === 'string' ? entry.label.trim() : '';

    if (label === '') {
      continue;
    }

    const position = vec3(entry.world_pos);
    const objectId =
      typeof entry.object_id === 'string' && OBJECT_ID_PATTERN.test(entry.object_id) ? entry.object_id : null;
    const objectKey = `mesh:${scope}:${objectId ?? contentKey(label, position)}`;
    const rotation = quaternion(entry.rotation);
    const extentM = size3(entry.extent_m);
    const box: ScanBox | null =
      position != null && (rotation != null || extentM != null)
        ? {
            frame: frame.frame,
            calibrated: null,
            world_frame_aligned: null,
            position,
            ...(rotation != null && { rotation }),
            ...(extentM != null && { extent_m: extentM }),
          }
        : null;

    objects.push({
      label,
      objectKey,
      objectId,
      position,
      frame: frame.frame,
      units: frame.units,
      confidence: finiteNumber(entry.confidence),
      labelSource: meshLabelSource(entry.label_source),
      labelSourceWire: typeof entry.label_source === 'string' ? entry.label_source : null,
      origin: nonEmptyString(entry.origin),
      description: nonEmptyString(entry.description),
      facts: pickKeys(entry, MESH_FACT_KEYS),
      factsSource: isRecord(entry.facts_source) ? { ...entry.facts_source } : null,
      box,
      fingerprint: sha256Hex(canonicalJson(entry)),
    });
  }

  return objects;
}

/**
 * `label_source` for a mesh object, as Memory's column admits it.
 *
 * The CHECK on `object_observations.label_source` admits `yolo`,
 * `ollama_vision`, `clip`, `user` and `import`. The wire sends `vision`, `user`
 * or `scene`:
 *
 *  - `user` is a person's label, which is what the column means by `user`.
 *  - `vision` is a model's guess, but not one of the admitted models: naming
 *    one would be a fact the push never stated, so the column stays NULL.
 *  - `scene` is a label read off a measured scene volume, not a model at all.
 *    No admitted value names it, so the column stays NULL.
 *
 * The verbatim wire value is kept in `metadata.label_source_wire`, so `vision`
 * and `scene` stay distinguishable without a schema change.
 */
export function meshLabelSource(value: unknown): 'user' | null {
  return value === 'user' ? 'user' : null;
}

/** The frame and units the push names for `mesh_objects` (`mesh_object_frame`). */
function meshObjectFrame(metadata: Record<string, unknown> | null): {
  frame: string | null;
  units: string | null;
} {
  const block =
    isRecord(metadata) && isRecord(metadata.mesh_object_frame) ? metadata.mesh_object_frame : null;

  return {
    frame: nonEmptyString(block?.frame) ?? null,
    units: nonEmptyString(block?.units) ?? null,
  };
}

/** A scan's `scan_id`, or null when the event carries none. */
function scanIdOf(row: ScanRow): string | null {
  const value = isRecord(row.metadata) ? row.metadata.scan_id : null;

  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** The listed keys of a record that are present, copied verbatim, or null when none is. */
function pickKeys(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};

  for (const key of keys) {
    if (record[key] !== undefined) {
      out[key] = record[key];
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * A stable key for an object that has no `object_id`: its label and its position
 * at the same centimetre rounding `objects[]` uses.
 */
function contentKey(label: string, position: ScanVec3 | null): string {
  const parts =
    position != null
      ? [
          label.toLowerCase(),
          position.x.toFixed(SCAN_POSITION_PRECISION),
          position.y.toFixed(SCAN_POSITION_PRECISION),
          position.z.toFixed(SCAN_POSITION_PRECISION),
        ]
      : [label.toLowerCase()];

  return sha256Hex(parts.join('\0')).slice(0, 16);
}

/**
 * JSON with its object keys in sorted order at every depth, so the same object
 * always hashes to the same print whatever order the push listed its keys in.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }

  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();

    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
}

/**
 * Which revision of a scan writes which kind of sighting.
 *
 * A scan that is edited after its first push is re-pushed as a new event (its
 * `source_id` carries a revision; see Companion Scan's `memory_push.ts`). Every
 * revision of one scan therefore arrives as its own `capture.scan` row, and the
 * rows overlap: each carries the same splat detections, and each carries the
 * Tags as they stood when it was pushed.
 *
 *  - `objects[]` is the splat detector's output, the same in every revision, so
 *    the EARLIEST event that carries any writes it. Later revisions writing it
 *    again would double every object under their own event id.
 *  - `mesh_objects` are the Tags, which change, so the LATEST event that carries
 *    the array writes them, and retires the Tags it leaves out. An empty array
 *    counts: it is a revision in which every Tag was removed. An older revision
 *    re-promoted after a newer one must not put its Tags back.
 *
 * `siblings` are the scan's `capture.scan` events in ingest order, the caller's
 * own included. Returns which of the two this event owns.
 */
export function revisionOwnership(
  selfId: string,
  siblings: readonly RevisionSibling[],
  self: { hasObjects: boolean; hasMesh: boolean },
): { objects: boolean; mesh: boolean } {
  const ordered = siblings.some((sibling) => sibling.id === selfId)
    ? siblings
    : [...siblings, { id: selfId, hasObjects: self.hasObjects, hasMesh: self.hasMesh }];

  const objectsOwner = ordered.find((sibling) => sibling.hasObjects)?.id;
  const meshOwner = [...ordered].reverse().find((sibling) => sibling.hasMesh)?.id;

  return {
    objects: self.hasObjects && objectsOwner === selfId,
    mesh: self.hasMesh && meshOwner === selfId,
  };
}

/** One `capture.scan` event of the same scan, as {@link revisionOwnership} reads it. */
export interface RevisionSibling {
  id: string;
  hasObjects: boolean;
  hasMesh: boolean;
}

/** Whether a metadata key holds a non-empty array. The SQL check in {@link ObservationPromoteStage} is the same test. */
function hasNonEmptyArray(row: ScanRow, key: 'objects' | 'mesh_objects'): boolean {
  const value = isRecord(row.metadata) ? row.metadata[key] : null;

  return Array.isArray(value) && value.length > 0;
}

/**
 * Whether the revision carries a `mesh_objects` array at all. An empty one counts: it is how a
 * revision says every Tag was removed, and {@link ObservationPromoteStage} retires what it no longer has.
 */
function hasTagsArray(row: ScanRow): boolean {
  return isRecord(row.metadata) && Array.isArray(row.metadata.mesh_objects);
}

/**
 * What the scan's `object_extents` block says about every box in it, read once
 * per scan. The push sends that block whenever an object carries an extent.
 */
function scanBoxFrame(metadata: Record<string, unknown> | null): ScanBoxFrame {
  const block = isRecord(metadata) && isRecord(metadata.object_extents) ? metadata.object_extents : null;
  const frame = block?.frame;
  const flag = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

  return {
    frame: typeof frame === 'string' && frame.trim() !== '' ? frame : null,
    calibrated: flag(block?.calibrated),
    world_frame_aligned: flag(block?.world_frame_aligned),
  };
}

/**
 * One object's oriented box, or null when the push sent none.
 *
 * Reads the box keys `memory_push.ts` writes and keeps each one that is well
 * formed: three finite numbers for a point, positive ones for a size, four for
 * a quaternion. A malformed key is dropped on its own, so one bad number costs
 * that number and not the rest of the box. A size with a zero axis is dropped
 * because the push drops one too: it is not a box, and `ci.inventory`'s size
 * columns CHECK every axis > 0.
 *
 * A box needs a centre, so an object with no usable `position` has none. An
 * object with an orientation and no size still gets one. The push sends that
 * for a box whose extent it refused, and the orientation is real.
 */
function extractScanBox(
  entry: Record<string, unknown>,
  position: ScanVec3 | null,
  frame: ScanBoxFrame,
): ScanBox | null {
  if (position == null) {
    return null;
  }

  const rotation = quaternion(entry.rotation);
  const extentM = size3(entry.extent_m);
  const extentMm = size3(entry.extent_mm);
  const extentMetricM = size3(entry.extent_metric_m);
  const positionProject = vec3(entry.position_project);
  const rotationProject = quaternion(entry.rotation_project);

  const parts = [rotation, extentM, extentMm, extentMetricM, positionProject, rotationProject];

  if (parts.every((part) => part == null)) {
    return null;
  }

  return {
    ...frame,
    position,
    ...(rotation != null && { rotation }),
    ...(extentM != null && { extent_m: extentM }),
    ...(extentMm != null && { extent_mm: extentMm }),
    ...(extentMetricM != null && { extent_metric_m: extentMetricM }),
    ...(positionProject != null && { position_project: positionProject }),
    ...(rotationProject != null && { rotation_project: rotationProject }),
  };
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Turns Companion Scan room captures into SIGHTINGS.
 *
 * ── The gap this closes ────────────────────────────────────────────────────
 *
 * Companion Scan (then CI-Spatial) has been pushing one `capture.scan` event
 * per room scan to `POST /v1/events` — with `payload.objects`, `payload.detected_labels`, a
 * point count and a geo block — and NOTHING IN THIS REPO READ IT. `promote.object`
 * promotes `purchase` and `order` and stops there; the string `capture.scan`
 * appeared nowhere in the backend. The scans landed as events with a title and
 * some JSON, and the objects inside them were, for every query anyone could
 * write, invisible.
 *
 * Meanwhile `ci.object_observations` shipped with a full column set, two
 * idempotency arbiters, a review index and a downstream edge projection
 * (`promote.edge_observation`, which already knows how to turn an observation
 * into `Item -LOCATED_AT→ Place` and `Content -PART_OF→ Event` edges) — and no
 * writer. Both halves were built; the wire between them was not.
 *
 * ── Why a stage and not a listener ─────────────────────────────────────────
 *
 * The scans are ALREADY IN THE DATABASE. A listener on event creation would
 * pick up tomorrow's scans and leave every scan pushed to date unread; the
 * ledger sweep reads history and new arrivals with the same query, and a
 * version bump re-reads everything when the extraction rule improves. The
 * migration's own follow-up shape (re-run the detector, update in place) only
 * works if something sweeps.
 *
 * ── What it writes, and what it refuses to ─────────────────────────────────
 *
 * One `ci.object_observations` row per detected object: a label, the scan's
 * place and coordinates, and in `attributes` the scan-local position and, when
 * the push sent one, the object's oriented box. Nothing else (see
 * {@link extractScanObjects}).
 *
 * It writes NO `ci.objects` row and sets NO resolution column. A scan says a
 * chair-shaped thing was at a point in a room; it does not say whose chair, or
 * that it is the same chair as last week's. Minting from a sighting is
 * `ObjectResolutionService`'s job, above an auto-mint confidence that does not
 * exist yet. Until then these rows sit in the review queue
 * (`object_observations_review_idx`), which is exactly where an unconfirmed
 * guess belongs.
 */
@Injectable()
export class ObservationPromoteStage implements Stage {
  readonly id = PROMOTE_OBSERVATION_STAGE_ID;

  /**
   * Read from the central map, and cross-checked against the local derivation
   * at construction — the same belt-and-braces every other stage uses, so a
   * version edited in one place and not the other fails loudly at boot rather
   * than quietly re-promoting (or not) at 3am.
   */
  readonly version = promoteObservationStageVersion();

  /**
   * Postgres-bound: metadata in, rows out, plus one bounded PostGIS lookup per
   * distinct scan location. No provider, no Ollama, no object storage — so it
   * belongs on the cheap high-throughput queue with the other ledger writers.
   */
  readonly queue = PIPELINE_QUEUES.INDEX;

  readonly entityTypes = [ENTITY_TYPE] as const;

  readonly source = PROMOTE_OBSERVATION_SOURCE;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly observationService: ObjectObservationService,
    private readonly placeService: PlaceService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(ObservationPromoteStage.name);
  }

  async run(ctx: UserServiceContext, ids: string[]): Promise<Map<string, StageResult>> {
    const results = new Map<string, StageResult>();

    if (ids.length === 0) {
      return results;
    }

    const rows = await this.loadRows(ctx.userId, ids);
    const byId = new Map(rows.map((row) => [row.id, row]));

    // Answer for ids that came back with no row FIRST, so the map is complete
    // even if the work below throws in a way this does not model.
    for (const id of ids) {
      if (!byId.has(id)) {
        results.set(id, { outcome: 'skipped', reason: 'source_row_missing' });
      }
    }

    for (const row of rows) {
      try {
        const result = await this.promoteScan(ctx, row);
        const scanId = scanIdOf(row);
        // File-only retries deliberately do not own the detections. Run after
        // promotion so a late first revision can find its recovered model too.
        if (
          scanId &&
          row.source_system &&
          Array.isArray(row.metadata?.file_ids) &&
          (this.scanFileId(row) || row.metadata?.glb_skipped_reason)
        ) {
          const linked = await this.observationService.linkRecoveredScanModel(ctx, {
            eventId: row.id,
            sourceSystem: row.source_system,
            scanId,
          });
          if (linked > 0) {
            results.set(row.id, { outcome: 'done', detail: { ...result.detail, linked } });
            continue;
          }
        }

        results.set(row.id, result);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);

        // FAILED, not skipped: the retry gate and the attempt budget apply, so
        // a transient deadlock against a concurrent writer comes back rather
        // than being written off as a decision.
        results.set(row.id, {
          outcome: 'failed',
          reason: 'observation_write_failed',
          detail: { message },
        });

        this.logger.error(
          `Scan observation promote failed for event ${row.id}`,
          err instanceof Error ? err : new Error(message),
        );
      }
    }

    return results;
  }

  /** One scan → its sightings. */
  private async promoteScan(ctx: UserServiceContext, row: ScanRow): Promise<StageResult> {
    const objects = extractScanObjects(row);
    const meshObjects = extractMeshObjects(row);
    const sourceSystem = row.source_system?.trim() || UNKNOWN_SOURCE_SYSTEM;

    // A revision that carries `mesh_objects`, even an empty array, is the scan's
    // account of its Tags. An empty one writes nothing, but it may still have
    // Tags to retire, so ownership is read before the early returns below.
    const owned =
      objects.length > 0 || meshObjects.length > 0 || hasTagsArray(row)
        ? await this.ownedKinds(ctx, row)
        : { objects: false, mesh: false };

    // Whatever Tags this revision leaves out were removed. Retired first, so a
    // revision that removes every Tag, and so writes nothing, still gets here.
    const retired = owned.mesh ? await this.retireRemovedTags(ctx, row, sourceSystem, meshObjects) : 0;

    if (objects.length === 0 && meshObjects.length === 0) {
      if (retired > 0) {
        return {
          outcome: 'done',
          detail: { detected: 0, meshObjects: 0, meshWritten: 0, recorded: 0, retired },
        };
      }

      // A scan with no detections is a real and common thing — the sidecar is
      // optional and `memory_push` sends the event without it. Recorded with a
      // reason so the backlog is a number in `GET /api/pipeline/state` rather
      // than a silence.
      return { outcome: 'skipped', reason: 'no_detected_objects' };
    }

    if (row.start_time == null) {
      // `observed_at` is NOT NULL, and inventing a time for a sighting would
      // put a fabricated point on the memory timeline.
      return { outcome: 'skipped', reason: 'no_start_time' };
    }

    const objectsToWrite = owned.objects ? objects : [];

    // Each Tag's identity, and which of them have changed since they were last
    // promoted. An unchanged Tag already has its sighting; writing it again would
    // only rewrite the same values.
    const meshCandidates = owned.mesh
      ? meshObjects.map((object) => ({ object, identity: platformIdentity(sourceSystem, object.objectKey) }))
      : [];
    const printed = await this.promotedMeshPrints(
      ctx,
      meshCandidates.map((candidate) => candidate.identity),
    );
    const meshToWrite = meshCandidates.filter(
      ({ object, identity }) => printed.get(identity.id) !== object.fingerprint,
    );

    if (objectsToWrite.length === 0 && meshToWrite.length === 0) {
      // Nothing this revision writes is new. Either every Tag it owns is unchanged
      // since its last promotion, or the revision that owns this scan's sightings
      // is a different event.
      if (retired > 0) {
        return {
          outcome: 'done',
          detail: {
            detected: objects.length + meshObjects.length,
            meshObjects: meshObjects.length,
            meshWritten: 0,
            recorded: 0,
            retired,
          },
        };
      }

      return {
        outcome: 'skipped',
        reason: owned.objects || owned.mesh ? 'no_changed_objects' : 'superseded_by_revision',
      };
    }

    const location = extractScanLocation(row);
    const placeEntityId = await this.resolvePlace(ctx, row, location);
    const observedAt = row.start_time;
    const glbFileId = this.scanFileId(row);

    const dtos: CreateObjectObservationDto[] = objectsToWrite
      .map((object): CreateObjectObservationDto => ({
        observedAt,
        sourceKind: SCAN_SOURCE_KIND,
        label: object.label,
        // The CHECK on `label_source` admits yolo | ollama_vision | clip | user |
        // import, and the scan sidecar's labeller is none of them. The truthful
        // record of who spoke is `detector`; putting a nearest-looking enum value
        // in a constrained column would be a wrong fact chosen to avoid a NULL in
        // a nullable one.
        labelSource: null,
        detector: sourceSystem,
        eventId: row.id,
        // The GLB the sighting lives inside. `file_id` has no FK by design —
        // files are purgeable — so a stale id here degrades to a dead pointer,
        // never to a blocked purge.
        fileId: glbFileId,
        placeEntityId,
        coordinates: location != null ? { lat: location.lat, lon: location.lng } : null,
        attributes: {
          ...(object.position != null && {
            // NAMED, not `position`, and tagged with its frame. This is a point in
            // the capture's own coordinate system (the splat's frame and units) —
            // it is not geographic, it is not comparable across two scans of the
            // same room, and the one bug worth designing against here is someone
            // downstream reading it as lat/lon.
            scan_position: object.position,
            scan_frame: 'scan_local',
          }),
          // The oriented box, beside the position its centre repeats (see
          // `ScanBox`). Not in `bbox`, which is a 2-D rectangle in 0..1 of an
          // image, and not a column of its own: `attributes` is the sighting's
          // observed state, and a size and pose are exactly that.
          ...(object.box != null && { scan_box: object.box }),
        },
        metadata: {
          ...this.scanMetadata(row),
          promoted_by: PROMOTE_OBSERVATION_STAGE_ID,
        },
        sourceType: PROMOTED_SOURCE_TYPE,
        ...(() => {
          const identity = platformIdentity(sourceSystem, row.id, object.objectKey);

          return { sourceSystem: identity.system, sourceId: identity.id };
        })(),
      }))
      .concat(
        // The Tags. Same scan, same place, same file; a different identity, and a
        // different label source and metadata. See {@link extractMeshObjects}.
        meshToWrite.map(({ object, identity }): CreateObjectObservationDto => ({
          observedAt,
          sourceKind: SCAN_SOURCE_KIND,
          label: object.label,
          labelSource: object.labelSource,
          detector: sourceSystem,
          ...(object.confidence != null && { detectionConfidence: object.confidence }),
          eventId: row.id,
          fileId: glbFileId,
          placeEntityId,
          coordinates: location != null ? { lat: location.lat, lon: location.lng } : null,
          attributes: {
            // The Tag's position, in the frame the push names for it. A position with
            // no frame named is not written: an unlabelled point is what this stage
            // refuses to make. It is tagged with that frame, never `scan_local`.
            ...(object.position != null &&
              object.frame != null && {
                scan_position: object.position,
                scan_frame: object.frame,
                ...(object.units != null && { scan_units: object.units }),
              }),
            ...(object.box != null && { scan_box: object.box }),
          },
          metadata: {
            ...this.scanMetadata(row),
            source: 'mesh_objects',
            mesh_object_key: object.objectKey,
            mesh_fingerprint: object.fingerprint,
            ...(object.objectId != null && { object_id: object.objectId }),
            ...(object.labelSourceWire != null && { label_source_wire: object.labelSourceWire }),
            ...(object.origin != null && { origin: object.origin }),
            ...(object.description != null && { description: object.description }),
            ...(object.facts != null && { facts: object.facts }),
            ...(object.factsSource != null && { facts_source: object.factsSource }),
            promoted_by: PROMOTE_OBSERVATION_STAGE_ID,
          },
          sourceType: PROMOTED_SOURCE_TYPE,
          sourceSystem: identity.system,
          sourceId: identity.id,
        })),
      );

    const result = await this.observationService.createMany(ctx, dtos);

    return {
      outcome: 'done',
      detail: {
        detected: objects.length + meshObjects.length,
        meshObjects: meshObjects.length,
        meshWritten: meshToWrite.length,
        retired,
        unchanged: meshCandidates.length - meshToWrite.length,
        recorded: result.written.length,
        // Not noise: a scan whose sightings a user has confirmed is one this
        // stage must leave alone, and seeing that number climb after a version
        // bump is how an operator knows the guard is doing its job rather than
        // the write silently failing.
        protectedByConfirmation: result.protectedByConfirmation,
        duplicatesInBatch: result.duplicatesInBatch,
        rejected: result.rejectedUnarbitered,
        placeEntityId,
        located: location != null,
      },
    };
  }

  /** The scan's own identifiers, copied onto every sighting it produces. */
  private scanMetadata(row: ScanRow): Record<string, unknown> {
    if (!isRecord(row.metadata)) {
      return {};
    }

    return {
      ...(row.metadata.scan_id != null && { scan_id: row.metadata.scan_id }),
      ...(row.metadata.session_id != null && { session_id: row.metadata.session_id }),
      ...(row.metadata.point_count != null && { point_count: row.metadata.point_count }),
    };
  }

  /**
   * Which of this event's detections this revision of the scan writes: its
   * `objects[]`, its `mesh_objects`, or neither. See {@link revisionOwnership}.
   *
   * A scan with no `scan_id` has no siblings to compare with, so its one event
   * owns everything it carries.
   */
  private async ownedKinds(
    ctx: UserServiceContext,
    row: ScanRow,
  ): Promise<{ objects: boolean; mesh: boolean }> {
    const self = { hasObjects: hasNonEmptyArray(row, 'objects'), hasMesh: hasTagsArray(row) };

    if (scanIdOf(row) == null) {
      return { objects: self.hasObjects, mesh: self.hasMesh };
    }

    // The scan's `capture.scan` events in ingest order. The same tests
    // `hasNonEmptyArray` and `hasTagsArray` make, written in SQL.
    const siblings = await this.dataSource.query<
      Array<{ id: string; has_objects: boolean; has_mesh: boolean }>
    >(
      `-- revision siblings
       SELECT e.event_id AS id,
              (jsonb_typeof(e.metadata -> 'objects') = 'array'
                 AND jsonb_array_length(e.metadata -> 'objects') > 0) AS has_objects,
              (jsonb_typeof(e.metadata -> 'mesh_objects') = 'array') AS has_mesh
         FROM ci.events e
        WHERE e.user_id = $1::uuid
          AND e.event_type = $2
          AND COALESCE(e.is_deleted, false) = false
          AND e.metadata ->> 'scan_id' = $3
          AND e.source_system IS NOT DISTINCT FROM $4
        ORDER BY e.created_at, e.event_id`,
      [ctx.userId, SCAN_EVENT_TYPE, scanIdOf(row), row.source_system],
    );

    return revisionOwnership(
      row.id,
      siblings.map((sibling) => ({
        id: sibling.id,
        hasObjects: sibling.has_objects,
        hasMesh: sibling.has_mesh,
      })),
      self,
    );
  }

  /**
   * Hard-deletes this scan's Tag sightings that the revision owning `mesh_objects`
   * no longer carries. The scope is the one the keys were built with (see
   * {@link extractMeshObjects}), so another scan's Tags are never touched. A
   * confirmed sighting goes too: see `retireMeshSightings`.
   */
  private async retireRemovedTags(
    ctx: UserServiceContext,
    row: ScanRow,
    sourceSystem: string,
    meshObjects: ReadonlyArray<{ objectKey: string }>,
  ): Promise<number> {
    const scope = scanIdOf(row) ?? row.id;

    return this.observationService.retireMeshSightings(ctx, {
      sourceSystem: canonicalSystem(sourceSystem),
      sourceType: PROMOTED_SOURCE_TYPE,
      keyPrefix: `mesh:${scope}:`,
      keep: meshObjects.map((object) => platformIdentity(sourceSystem, object.objectKey).id),
    });
  }

  /**
   * The fingerprint each Tag's sighting was last promoted with, by identity.
   * A Tag whose stored print matches its current one is unchanged.
   */
  private async promotedMeshPrints(
    ctx: UserServiceContext,
    identities: ReadonlyArray<{ system: string; id: string }>,
  ): Promise<Map<string, string | null>> {
    const prints = new Map<string, string | null>();

    if (identities.length === 0) {
      return prints;
    }

    const stored = await this.dataSource.query<Array<{ source_id: string; fingerprint: string | null }>>(
      `-- promoted mesh prints
       SELECT o.source_id, o.metadata ->> 'mesh_fingerprint' AS fingerprint
         FROM ci.object_observations o
        WHERE o.owner_user_id = $1::uuid
          AND o.source_type = $2
          AND o.source_system = $3
          AND o.source_id = ANY($4::text[])`,
      [ctx.userId, PROMOTED_SOURCE_TYPE, identities[0].system, identities.map((identity) => identity.id)],
    );

    for (const row of stored) {
      prints.set(row.source_id, row.fingerprint);
    }

    return prints;
  }

  /**
   * The scan's place, by the strongest available evidence.
   *
   *  1. `ci.events.location_entity_id`, if some other writer resolved it. Trust
   *     an existing answer over re-deriving one.
   *  2. The nearest known place within {@link SCAN_PLACE_RADIUS_METERS} of the
   *     scan's fix.
   *  3. Nothing.
   *
   * It never CREATES a place. `PlaceService.findOrCreateForGeocode` exists and
   * is deliberately not called: a set of coordinates from a scan is not a
   * discovered location, and minting a Location entity per room scan would fill
   * the graph with unnamed points that the place-dedupe rules would then have
   * to argue with. A scan with no known place nearby is a sighting with
   * coordinates and no place — which is a true statement, and a resolvable one
   * later, once the user names that place by some other route.
   */
  private async resolvePlace(
    ctx: UserServiceContext,
    row: ScanRow,
    location: ScanLocation | null,
  ): Promise<string | null> {
    if (row.location_entity_id != null) {
      return row.location_entity_id;
    }

    if (location == null) {
      return null;
    }

    const [nearest] = await this.placeService.placesNear(ctx, {
      lat: location.lat,
      lng: location.lng,
      radiusMeters: SCAN_PLACE_RADIUS_METERS,
      limit: 1,
    });

    return nearest?.id ?? null;
  }

  /** The uploaded GLB's file id, when the push managed to upload one. */
  private scanFileId(row: ScanRow): string | null {
    if (!isRecord(row.metadata)) {
      return null;
    }

    const value = row.metadata.glb_file_id;

    // `memory_push` sets this to null when the upload was skipped (file missing,
    // too large, storage error) and still sends the event — a scan is a memory
    // without its geometry.
    return typeof value === 'string' && value.trim() !== '' ? value : null;
  }

  /**
   * The slice's events, in one statement.
   *
   * Raw SQL rather than `CalendarEventService` for the reason `ObjectPromoteStage`
   * gives: the columns wanted are a strict subset of a ~40-column row, and
   * `metadata` is the exception because it IS the scan record.
   *
   * User-scoped even though the sweep already was: a slice can arrive from a
   * dead letter replayed weeks later, and re-scoping is the difference between
   * "this id is not yours" and writing someone else's room into this user's
   * memory.
   */
  private loadRows(userId: string, ids: string[]): Promise<ScanRow[]> {
    return this.dataSource.query<ScanRow[]>(
      `SELECT e.event_id AS id,
              e.start_time,
              e.metadata,
              e.source_system,
              e.location_entity_id,
              ST_Y(e.location_coordinates::geometry) AS lat,
              ST_X(e.location_coordinates::geometry) AS lng
         FROM ci.events e
        WHERE e.event_id = ANY($1::uuid[])
          AND e.user_id = $2::uuid`,
      [ids, userId],
    );
  }
}

/**
 * The local derivation, checked against the central declaration.
 *
 * Mirrors the guard every other stage carries: `STAGE_VERSIONS` is what the
 * ledger writes and this file is where the reason for the number lives, so they
 * are asserted equal at module load. A mismatch is a boot-time throw, not a
 * night of silently-wrong `stage_version` rows.
 */
export function promoteObservationStageVersion(): number {
  const declared: StageVersion | undefined = (STAGE_VERSIONS as Partial<Record<string, StageVersion>>)[
    PROMOTE_OBSERVATION_STAGE_ID
  ];

  const resolved = typeof declared === 'function' ? declared() : declared;

  if (resolved !== PROMOTE_OBSERVATION_VERSION) {
    throw new Error(
      `STAGE_VERSIONS["${PROMOTE_OBSERVATION_STAGE_ID}"] is ${String(resolved)} but ` +
        `PROMOTE_OBSERVATION_VERSION is ${PROMOTE_OBSERVATION_VERSION}. The ledger writes the ` +
        `former and this file explains the latter; they must be bumped together.`,
    );
  }

  return PROMOTE_OBSERVATION_VERSION;
}
