import type { DataSource } from 'typeorm';

import { fileIdentity } from '@ci/domains/memory';

import { fileSha256Ref, type CanonicalRecord } from './canonical';

const GOOGLE_PHOTOS = 'google_photos';

/**
 * Where a photo's time is from when no .json said it. The Google importer sets
 * it on a photo that came without its .json, and on the edited copy and the
 * motion clip that take their time from such a photo.
 */
export const TIMESTAMP_SOURCE = 'Timestamp Source';

/** An event that another import saved a photo with. */
interface SavedPhoto {
  /** The identity of the photo's file. */
  file: string;
  sourceId: string;
  /** The id the photo has with the details that the event shows. */
  contentHash: string | null;
  /**
   * Saved without details. That includes each edited copy and motion clip from
   * before they said where their time is from: they have no RetrievalKey, and
   * no details but the time of their photo.
   */
  lacksDetails: boolean;
  /** Deleted by a person since. */
  isDeleted: boolean;
}

/**
 * Point the Google photos of a push at the events another import saved them
 * with, so that they are found there and not saved again.
 *
 * A photo's id is made from what is known about it, its time and place
 * included (`hashItem`). One that was saved without its .json, because a part
 * of the export was missing, therefore has another id once the .json is there,
 * and importing all parts together would put a copy beside it. Its bytes stay
 * the same, so it is found by those: the content row of the file, and from
 * there the event.
 *
 * A photo that brings the details its event lacks is marked `completesSaved`.
 * One that comes without details adds nothing to an event that has them. And
 * one whose event has other details stays a photo of its own, as before.
 *
 * A photo that a person deleted is found as well, and so it stays deleted. Only
 * one that was deleted while it lacked its details is saved again with them.
 */
export async function recognizeSavedPhotos(
  dataSource: Pick<DataSource, 'query'>,
  run: { userId: string; runId: string },
  records: readonly CanonicalRecord[],
): Promise<void> {
  const photos = records.flatMap((record) => {
    const sha256 = record.sourceSystem === GOOGLE_PHOTOS ? fileSha256Ref(record) : undefined;

    return sha256 ? [{ record, file: fileIdentity(sha256) }] : [];
  });

  if (photos.length === 0) {
    return;
  }

  const saved = await dataSource.query<SavedPhoto[]>(
    `SELECT c.source_id AS file, e.source_id AS "sourceId", e.metadata->>'contentHash' AS "contentHash",
            (e.metadata->>'${TIMESTAMP_SOURCE}' IS NOT NULL
              OR e.metadata->>'RetrievalKey' IS NULL) AS "lacksDetails",
            e.is_deleted AS "isDeleted"
       FROM ci.content c
      CROSS JOIN LATERAL (
            SELECT c.event_id AS id
             UNION
            SELECT r.to_entity_id FROM ci.relationships r
             WHERE r.from_entity_id = c.id AND r.relationship_type = 'DOCUMENTS' AND r.is_active
           ) documented
       JOIN ci.events e ON e.event_id = documented.id AND e.user_id = c.user_id
      WHERE c.user_id = $1::uuid AND c.source_system = $2 AND c.source_id = ANY($3::text[])
        AND e.source_system = $4
        -- What this import saved itself is not looked at: two photos of one
        -- export with the same bytes are saved as they always were. An older
        -- event can also have arrived with it, when it was cut off and goes on.
        AND NOT EXISTS (
              SELECT 1 FROM ci.record_sources arrival
                JOIN ci_import.import_runs run ON run.id = arrival.import_run_id
               WHERE arrival.user_id = e.user_id AND arrival.record_table = 'events'
                 AND arrival.record_id = e.event_id AND arrival.import_run_id = $5::uuid
                 AND e.created_at >= run.created_at)
      ORDER BY e.is_deleted, e.created_at, e.event_id`,
    [run.userId, photos[0].file.system, photos.map(({ file }) => file.id), GOOGLE_PHOTOS, run.runId],
  );
  const completed = new Set<SavedPhoto>();

  for (const { record, file } of photos) {
    const events = saved.filter((photo) => photo.file === file.id);
    const live = events.filter((photo) => !photo.isDeleted);
    const isSame = ({ sourceId, contentHash }: SavedPhoto): boolean =>
      sourceId === record.sourceId || contentHash === record.sourceId;
    let found = live.find(isSame);

    if (!found && record.metadata[TIMESTAMP_SOURCE] != null) {
      found = events[0];
    } else if (!found) {
      found = live.find((photo) => photo.lacksDetails && !completed.has(photo));

      if (found) {
        completed.add(found);
        record.completesSaved = true;
      } else {
        found = events.find(isSame);
      }
    }

    record.sourceId = found?.sourceId ?? record.sourceId;
  }
}
