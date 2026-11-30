import { createHash } from 'node:crypto';

/**
 * The longest `source_id`, in bytes of UTF-8, that is kept as written.
 *
 * An id is indexed as it stands: on `ci_import.staged_items` (as
 * `content_hash`), on its destination's `(user_id, source_system, source_id)`,
 * in `ci.record_sources` and in `ci.capture_events`. A btree index entry stops
 * at about 2704 bytes, and the ledger's entry also holds the record table,
 * source type, system and platform, which leaves about 2620 for the id. A
 * browser identity holds the whole URL.
 *
 * The limit sits just under that and no lower: an id that could already have
 * been stored keeps its spelling, so a re-import still finds its row.
 */
export const MAX_SOURCE_ID_BYTES = 2600;

/** How much of a longer id stays readable in front of its digest. */
const READABLE_CHARS = 200;

/**
 * `id` itself, or for one past {@link MAX_SOURCE_ID_BYTES}, its first
 * characters followed by `#sha256:` and the SHA-256 of the whole.
 *
 * It depends on the id alone, so producers that mint the same long id still
 * converge on one row. Applying it twice changes nothing.
 */
export function boundSourceId(id: string): string {
  if (Buffer.byteLength(id, 'utf8') <= MAX_SOURCE_ID_BYTES) {
    return id;
  }

  // The cut can land between the two halves of a surrogate pair; drop the half.
  const readable = id.slice(0, READABLE_CHARS).replace(/[\uD800-\uDBFF]$/, '');

  return `${readable}#sha256:${createHash('sha256').update(id, 'utf8').digest('hex')}`;
}
