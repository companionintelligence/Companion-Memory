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
 * The rule reads only the metadata, never `source_system`, so any importer that
 * records the same key gets the same protection.
 */

/** The `ci.events.metadata` key a source writes a place's semantic type under. */
export const SEMANTIC_TYPE_METADATA_KEY = 'SemanticType';

/**
 * The `ci.events.metadata` key a source writes its own id for the place under
 * (a Google place ID). Every visit to one place shares it.
 */
export const PLACE_ID_METADATA_KEY = 'PlaceId';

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

/** Whether a `SemanticType` value marks the place as the person's home or workplace. */
export function isPrivateSemanticType(value: unknown): boolean {
  return typeof value === 'string' && PRIVATE_SEMANTIC_TYPES.has(value.trim().toLowerCase());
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

/**
 * {@link isPrivateSemanticType} as a SQL boolean over a jsonb metadata column,
 * for a caller that has to refuse these rows in its candidate query rather than
 * after it (`GeocodeBatchListener`'s reverse leg pages by LIMIT, so rows it
 * dropped afterwards would come back first on every run).
 *
 * Built from {@link PRIVATE_SEMANTIC_TYPES} and {@link trimSql} so the two
 * spellings of the rule cannot drift. `metadataColumn` is a column reference
 * written by the caller, never user input.
 */
export function privateSemanticTypeSql(metadataColumn: string): string {
  const values = [...PRIVATE_SEMANTIC_TYPES].map((value) => `'${value}'`).join(', ');

  return `lower(${trimSql(`COALESCE(${metadataColumn}->>'${SEMANTIC_TYPE_METADATA_KEY}', '')`)}) IN (${values})`;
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
      `NOT (${privateSemanticTypeSql(`${alias}.metadata`)})`,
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
 * is marked home or work, as a SQL boolean. Soft-deleted events count, as they
 * do in `EventReverseStage.loadPlaces`: a visit labelled `unknown` at a place
 * another visit calls home is the same home.
 */
export function sharesPrivatePlaceSql(eventAlias: string): string {
  return `EXISTS (SELECT 1
                    FROM ci.events private_visit
                   WHERE private_visit.user_id = ${eventAlias}.user_id
                     AND ${placeIdSql('private_visit.metadata')} = ${placeIdSql(`${eventAlias}.metadata`)}
                     AND ${privateSemanticTypeSql('private_visit.metadata')})`;
}
