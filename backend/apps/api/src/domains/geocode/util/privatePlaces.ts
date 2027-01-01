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
 * {@link isPrivateSemanticType} as a SQL boolean over a jsonb metadata column,
 * for a caller that has to refuse these rows in its candidate query rather than
 * after it (`GeocodeBatchListener`'s reverse leg pages by LIMIT, so rows it
 * dropped afterwards would come back first on every run).
 *
 * Built from {@link PRIVATE_SEMANTIC_TYPES} so the two spellings of the rule
 * cannot drift. `metadataColumn` is a column reference written by the caller,
 * never user input.
 */
export function privateSemanticTypeSql(metadataColumn: string): string {
  const values = [...PRIVATE_SEMANTIC_TYPES].map((value) => `'${value}'`).join(', ');

  return `lower(btrim(COALESCE(${metadataColumn}->>'${SEMANTIC_TYPE_METADATA_KEY}', ''))) IN (${values})`;
}
