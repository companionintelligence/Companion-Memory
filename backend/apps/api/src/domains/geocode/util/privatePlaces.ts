/**
 * Places a source has marked as the person's home or workplace.
 *
 * Google Timeline labels each visit with a semantic type. Two of them say
 * where somebody lives and works. Those coordinates are the most identifying
 * thing in a location history. The importer writes the label into the event's
 * metadata as `SemanticType` and titles the visit `Home` or `Work`, which already
 * keeps `enrich.event_reverse` away from it (that stage only names an event with
 * no name, or one whose name it wrote itself). This is the second lock: an event
 * carrying one of these labels is never sent to a reverse geocoder, whatever its
 * name says and whichever source wrote it.
 *
 * Google's label is not the only evidence. The importer also writes its own
 * verdict as `PrivatePlace` ({@link PRIVATE_PLACE_METADATA_KEY}) on a visit it
 * treats as private for another reason, while that visit's `SemanticType` stays
 * what Google said (often `unknown`). Every check here reads both keys by one
 * rule ({@link hasPrivateLabel}, {@link privateLabelSql}).
 *
 * The rule reads only the metadata, never `source_system`, so any importer that
 * records the same keys gets the same protection.
 */

/** The `ci.events.metadata` key a source writes a place's semantic type under. */
export const SEMANTIC_TYPE_METADATA_KEY = 'SemanticType';

/**
 * The `ci.events.metadata` key a source writes its own id for the place under
 * (a Google place ID). Every visit to one place shares it.
 */
export const PLACE_ID_METADATA_KEY = 'PlaceId';

/**
 * The `ci.events.metadata` key an importer writes its own verdict under, `home`
 * or `work`, on every visit it treats as private. The Google Timeline importer
 * sets it from Google's label and also from evidence the label does not carry:
 * the phone's list of frequent places, a place ID labelled home or work on
 * another visit and a coordinate match.
 */
export const PRIVATE_PLACE_METADATA_KEY = 'PrivatePlace';

/**
 * Semantic types that mark a private place, compared trimmed and lowercased.
 *
 * `home` and `work` are what the Timeline importer writes. Google's own
 * spellings are listed too (`INFERRED_HOME` on Android, `TYPE_HOME` in old
 * Takeout; the iPhone's `Home` is covered by lowercasing), so a source that
 * stores the value as the export wrote it is still refused.
 */
export const PRIVATE_SEMANTIC_TYPES: ReadonlySet<string> = new Set([
  'home',
  'work',
  'inferred_home',
  'inferred_work',
  'type_home',
  'type_work',
]);

/**
 * Whether a `SemanticType` value marks the place as the person's home or
 * workplace. A `PrivatePlace` value is read by the same rule.
 */
export function isPrivateSemanticType(value: unknown): boolean {
  return typeof value === 'string' && PRIVATE_SEMANTIC_TYPES.has(value.trim().toLowerCase());
}

/**
 * Whether an event's metadata marks its place private under either key: the
 * source's `SemanticType` or the importer's `PrivatePlace`.
 */
export function hasPrivateLabel(semanticType: unknown, privatePlace: unknown): boolean {
  return isPrivateSemanticType(semanticType) || isPrivateSemanticType(privatePlace);
}

/**
 * Every character `String.prototype.trim` strips, as a SQL string literal for
 * the second argument of `btrim`.
 *
 * Plain `btrim(text)` strips spaces only. Without this a label ending in a tab,
 * a newline or a no-break space would be private to {@link isPrivateSemanticType}
 * and not to {@link privateSemanticTypeSql}. A `PlaceId` trimmed in TypeScript
 * would not match the same id trimmed in SQL either. Read off the runtime's own
 * `trim` so the two cannot disagree.
 */
const TRIMMED_CHARACTERS_SQL = (() => {
  const escapes: string[] = [];

  for (let code = 1; code <= 0xffff; code += 1) {
    if (String.fromCharCode(code).trim() === '') {
      escapes.push(`\\u${code.toString(16).padStart(4, '0')}`);
    }
  }

  return `E'${escapes.join('')}'`;
})();

/** `String.prototype.trim` in SQL, over a text expression written by the caller. */
export function trimSql(textExpression: string): string {
  return `btrim(${textExpression}, ${TRIMMED_CHARACTERS_SQL})`;
}

/** {@link isPrivateSemanticType} over one metadata key, as a SQL boolean. */
function privateValueSql(metadataColumn: string, key: string): string {
  const values = [...PRIVATE_SEMANTIC_TYPES].map((value) => `'${value}'`).join(', ');

  return `lower(${trimSql(`COALESCE(${metadataColumn}->>'${key}', '')`)}) IN (${values})`;
}

/**
 * {@link isPrivateSemanticType} as a SQL boolean over a jsonb metadata column,
 * reading `SemanticType` only. Built from {@link PRIVATE_SEMANTIC_TYPES} and
 * {@link trimSql} so the two spellings of the rule cannot drift. Callers that
 * decide whether a place is private want {@link privateLabelSql}, which reads
 * `PrivatePlace` too.
 */
export function privateSemanticTypeSql(metadataColumn: string): string {
  return privateValueSql(metadataColumn, SEMANTIC_TYPE_METADATA_KEY);
}

/**
 * {@link hasPrivateLabel} as a SQL boolean over a jsonb metadata column, for a
 * caller that has to refuse these rows in its candidate query rather than after
 * it (`GeocodeBatchListener`'s reverse leg pages by LIMIT, so rows it dropped
 * afterwards would come back first on every run). `metadataColumn` is a column
 * reference written by the caller, never user input.
 */
export function privateLabelSql(metadataColumn: string): string {
  return `(${privateValueSql(metadataColumn, SEMANTIC_TYPE_METADATA_KEY)} OR ${privateValueSql(metadataColumn, PRIVATE_PLACE_METADATA_KEY)})`;
}

/**
 * An event's `PlaceId` as the place rules compare it: trimmed as
 * `EventReverseStage` trims it in TypeScript and NULL when blank, so events
 * with no place ID never count as visits to one place.
 */
export function placeIdSql(metadataColumn: string): string {
  return `NULLIF(${trimSql(`${metadataColumn}->>'${PLACE_ID_METADATA_KEY}'`)}, '')`;
}

/**
 * What makes an event a candidate for the legacy reverse backfill
 * (`GeocodeBatchListener`'s reverse leg), as SQL predicates over `ci.events`
 * aliased `alias`. `always` holds in both modes. `autoSelection` is added when
 * the leg picks its own events rather than being handed ids.
 *
 * The Maintenance counts (`MaintenanceOrchestratorService.runGeocodeLeg` and
 * `MaintenanceController.reverseGeocodeLocations`) apply both lists, so they
 * count exactly what the auto-selection would name. A count that included rows
 * the listener refuses would enqueue a batch with nothing to do, on every run.
 *
 * The auto-selection leaves every event that carries a `PlaceId` to
 * `enrich.event_reverse`, which looks each place up once at one coordinate. This
 * leg names per ~11 m cell and knows nothing of place IDs, so it would pay once
 * per cell that the visits to one café drift across.
 */
export function reverseBackfillSql(alias: string): { always: string[]; autoSelection: string[] } {
  return {
    always: [
      `${alias}.location_coordinates IS NOT NULL`,
      `COALESCE(${alias}.metadata->>'location_source', '') <> 'estimated'`,
      `NOT ${privateLabelSql(`${alias}.metadata`)}`,
      `NOT ${sharesPrivatePlaceSql(alias)}`,
    ],
    autoSelection: [
      `(${alias}.location_name IS NULL OR btrim(${alias}.location_name) = '')`,
      `${placeIdSql(`${alias}.metadata`)} IS NULL`,
    ],
  };
}

/**
 * Whether any of the person's events with the same `PlaceId` as `eventAlias`
 * is marked home or work (either key, {@link privateLabelSql}), as a SQL boolean. Soft-deleted events count, as they
 * do in `EventReverseStage.loadPlaces`: a visit labelled `unknown` at a place
 * another visit calls home is the same home.
 */
export function sharesPrivatePlaceSql(eventAlias: string): string {
  return `EXISTS (SELECT 1
                    FROM ci.events private_visit
                   WHERE private_visit.user_id = ${eventAlias}.user_id
                     AND ${placeIdSql('private_visit.metadata')} = ${placeIdSql(`${eventAlias}.metadata`)}
                     AND ${privateLabelSql('private_visit.metadata')})`;
}

/**
 * How close a GPS fix may come to one of the person's private points before it
 * is kept from a reverse geocoder, in metres.
 *
 * A phone lying still at home does not report one point. Its fixes wander by
 * tens of metres, further indoors, where the sky is hidden and the position
 * comes off walls, cell towers or Wi-Fi. The private point itself is not where
 * the phone lies either: a Google visit carries the place's pin, which can sit
 * at the front door, in the middle of a block or at the centre of a large plot.
 * 200 m covers both with room to spare, so the fixes of a night at home all
 * fall inside it. It is still small enough to leave the rest of the
 * neighbourhood nameable: the circle is a few city blocks. A café 500 m
 * down the road is named as before. The cost is that a stay next door to home
 * gets no address.
 */
export const PRIVATE_PLACE_RADIUS_METERS = 200;

/** A private point as {@link PRIVATE_POINTS_SQL} returns it. */
export interface PrivatePoint {
  lat: number;
  lng: number;
}

/**
 * Every point that stands for one of the person's private places, for user
 * `$1`. Three kinds:
 *
 *  - events whose `SemanticType` or `PrivatePlace` marks them home or work,
 *    soft-deleted ones included (a tombstoned visit still says where somebody
 *    lives);
 *  - events that share a `PlaceId` with one of those (see
 *    {@link sharesPrivatePlaceSql});
 *  - known places in the role home (`LIVES_IN`) or work (`WORKS_AT`), as
 *    `KnownPlacesService` stores them: the point confirmed on the relationship
 *    (`properties.coordinates`, `[lng, lat]`) and the Location's own point when
 *    the Location is the person's. Both count when both exist. Active roles
 *    only, which still covers a past home: a move ends a role with `end_date`
 *    and leaves it active.
 *
 * Rounded to 5 decimals (about 1 m) and de-duplicated, because a few years of
 * visits to one home repeat the same pin hundreds of times.
 *
 * Two scans of the person's events, with no index of their own. For one
 * person with 300,000 made-up events it took about 200 ms, beside the 4 s or
 * so that `enrich.position_reverse` spends finding stays in a slice of a large
 * history. For a few hundred events it took 3 ms. The set it returns is a few
 * points per place, so the caller compares in memory.
 */
export const PRIVATE_POINTS_SQL = `
  WITH private_visit AS MATERIALIZED (
         SELECT e.location_coordinates AS point,
                ${placeIdSql('e.metadata')} AS place_id
           FROM ci.events e
          WHERE e.user_id = $1::uuid
            AND ${privateLabelSql('e.metadata')}
       ),
       known_role AS MATERIALIZED (
         SELECT r.properties->'coordinates' AS stored,
                location.location_point
           FROM ci.relationships r
           JOIN ci.users u ON u.entity_id = r.from_entity_id AND u.id = $1::uuid
           LEFT JOIN ci.entities location
                  ON location.entity_id = r.to_entity_id
                 AND location.entity_type = 'Location'
                 AND location.owner_user_id = u.id
          WHERE r.is_active = TRUE
            AND r.relationship_type IN ('LIVES_IN', 'WORKS_AT')
       ),
       private_point (lat, lng) AS (
         SELECT ST_Y(point::geometry)::numeric, ST_X(point::geometry)::numeric
           FROM private_visit
          WHERE point IS NOT NULL
          UNION ALL
         SELECT ST_Y(e.location_coordinates::geometry)::numeric, ST_X(e.location_coordinates::geometry)::numeric
           FROM ci.events e
          WHERE e.user_id = $1::uuid
            AND e.location_coordinates IS NOT NULL
            AND ${placeIdSql('e.metadata')} IN (SELECT place_id FROM private_visit)
          UNION ALL
         SELECT ST_Y(location_point::geometry)::numeric, ST_X(location_point::geometry)::numeric
           FROM known_role
          WHERE location_point IS NOT NULL
          UNION ALL
         SELECT (stored->>1)::numeric, (stored->>0)::numeric
           FROM known_role
          WHERE jsonb_typeof(stored) = 'array'
            AND jsonb_typeof(stored->0) = 'number'
            AND jsonb_typeof(stored->1) = 'number'
       )
  SELECT DISTINCT round(lat, 5)::float8 AS lat, round(lng, 5)::float8 AS lng
    FROM private_point
   WHERE lat BETWEEN -90 AND 90
     AND lng BETWEEN -180 AND 180`;

/** Mean Earth radius (IUGG), in metres. */
const EARTH_RADIUS_METERS = 6_371_008.8;

/** Great-circle distance between two points, in metres (haversine). */
export function metersBetween(a: PrivatePoint, b: PrivatePoint): number {
  const toRadians = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRadians;
  const dLng = (b.lng - a.lng) * toRadians;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * toRadians) * Math.cos(b.lat * toRadians) * Math.sin(dLng / 2) ** 2;

  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Whether `point` lies within {@link PRIVATE_PLACE_RADIUS_METERS} of any of `privatePoints`. */
export function nearPrivatePoint(point: PrivatePoint, privatePoints: readonly PrivatePoint[]): boolean {
  return privatePoints.some(
    (privatePoint) => metersBetween(point, privatePoint) <= PRIVATE_PLACE_RADIUS_METERS,
  );
}
