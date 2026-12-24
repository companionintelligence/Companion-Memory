/**
 * Which stored fix, if any, an incoming fix is.
 *
 *  - Two fixes with a full provenance triple are the same when the triple and
 *    the instant are the same (`position_source_triple_uniq`).
 *  - When either has no triple (a live fix, or a row from before the triple was
 *    kept), they are the same when the instant and the place are the same.
 *
 * The instant alone never decides: an export of saved places gives every place
 * the time of the export.
 */
import type { CreatePositionDto } from '../types';

/** What identifies a stored fix, read by {@link STORED_FIXES_SQL}. */
export interface StoredFix {
  id: string;
  time: Date;
  source_type: string | null;
  source_system: string | null;
  source_id: string | null;
  /** Null for a fix placed relative to another entity. */
  x: number | null;
  y: number | null;
  reference_entity_id: string | null;
  relative_coordinates: unknown;
}

/**
 * The fixes one person ($1) has at any of the given instants ($2). The
 * coordinates are read as numbers because TypeORM reads a location back as
 * GeoJSON, which rounds to nine decimals and would miss a longer one.
 */
export const STORED_FIXES_SQL = `
SELECT id, time, source_type, source_system, source_id,
       ST_X(location::geometry) AS x, ST_Y(location::geometry) AS y,
       reference_entity_id, relative_coordinates
  FROM ci.position
 WHERE user_id = $1::uuid AND time = ANY($2::timestamptz[])
 ORDER BY time, id`;

type Identified = Omit<StoredFix, 'id'>;

function toIdentified(item: CreatePositionDto): Identified {
  return {
    time: new Date(item.time),
    source_type: item.source_type ?? null,
    source_system: item.source_system ?? null,
    source_id: item.source_id ?? null,
    x: item.location?.x ?? null,
    y: item.location?.y ?? null,
    reference_entity_id: item.reference_entity_id ?? null,
    relative_coordinates: item.relative_coordinates,
  };
}

function tripleKey(fix: Identified): string | null {
  return fix.source_type && fix.source_system && fix.source_id
    ? JSON.stringify([fix.time.getTime(), fix.source_type, fix.source_system, fix.source_id])
    : null;
}

function placeKey(fix: Identified): string {
  if (fix.x != null && fix.y != null) {
    return JSON.stringify([fix.time.getTime(), fix.x, fix.y]);
  }

  const { x, y, z } = (fix.relative_coordinates ?? {}) as Record<string, unknown>;

  return JSON.stringify([fix.time.getTime(), fix.reference_entity_id, x, y, z]);
}

/** The incoming fixes to insert, and the ids of the stored ones the rest already are. */
export function matchFixes(
  incoming: readonly CreatePositionDto[],
  stored: readonly StoredFix[],
): { fresh: CreatePositionDto[]; matchedIds: string[] } {
  const byTriple = new Map<string, string>();
  const byPlace = new Map<string, string>();
  const byPlaceWithoutTriple = new Map<string, string>();

  for (const fix of stored) {
    const triple = tripleKey(fix);
    const place = placeKey(fix);

    if (triple) {
      byTriple.set(triple, fix.id);
    } else {
      byPlaceWithoutTriple.set(place, fix.id);
    }

    byPlace.set(place, fix.id);
  }

  const matched = new Set<string>();
  // Keyed, so a repeat within the batch replaces the earlier one.
  const withTriple = new Map<string, CreatePositionDto>();
  const withoutTriple = new Map<string, CreatePositionDto>();
  const placesInBatch = new Set<string>();

  for (const item of incoming) {
    const fix = toIdentified(item);
    const triple = tripleKey(fix);
    const place = placeKey(fix);
    const id = triple ? (byTriple.get(triple) ?? byPlaceWithoutTriple.get(place)) : byPlace.get(place);

    if (id != null) {
      matched.add(id);
    } else if (triple) {
      withTriple.set(triple, item);
      placesInBatch.add(place);
    } else {
      withoutTriple.set(place, item);
    }
  }

  return {
    fresh: [
      ...withTriple.values(),
      ...[...withoutTriple].filter(([place]) => !placesInBatch.has(place)).map(([, item]) => item),
    ],
    matchedIds: [...matched],
  };
}
