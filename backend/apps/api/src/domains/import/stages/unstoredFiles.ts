/**
 * Which staged files the object store does not hold yet, in SQL.
 *
 * An upload ends in one of three ways. The file is stored. Or it can never be,
 * because the export does not contain it, it is not a file, or it lies outside
 * the run's folder. Or storing it FAILED although the file was there
 * ({@link RETRYABLE_MEDIA_REASON}), and then the copy in the run's folder may be
 * the only one there is.
 *
 * That last kind is waiting, not settled: the media stage picks it again, the
 * end of a run keeps the folder for it, and a finished media stage can be run
 * again for it. All of them ask here, because a folder deleted while a row still
 * needs it is a photo lost for good.
 *
 * Written over the bare column names of `ci_import.staged_items`.
 */

/**
 * The one reason in `FileMediaErrorReason` and `AttachmentDrops` that another
 * attempt can change.
 *
 * Rows from before the reason had a key of its own count under it too. Should
 * the file of such a row be gone, the next attempt settles the row as missing.
 */
export const RETRYABLE_MEDIA_REASON = 'media_upload_failed';

const MEDIA_ERROR_REASON = `COALESCE(metadata->>'FileMediaErrorReason', '${RETRYABLE_MEDIA_REASON}')`;

/**
 * Media rows whose file is not stored and still can be: never tried, or tried
 * and failed.
 *
 * Mirrors `isMediaItem` — a binary MIME, or one of the file-backed
 * classifications — so the selection stays a single indexed scan rather than a
 * fetch-and-filter over a whole run.
 *
 * @param runRef  SQL expression for the run id.
 * @param classificationsParam  Bound parameter holding `FILE_CLASSIFICATIONS`.
 */
export function waitingMediaSql(runRef: string, classificationsParam: string): string {
  return `run_id = ${runRef}
        AND (media_type ~ '^(image|video|audio)/' OR classification = ANY(${classificationsParam}::text[]))
        AND COALESCE(intermediate_location, original_location) IS NOT NULL
        AND metadata->>'FileId' IS NULL
        AND (metadata->>'FileMediaError' IS NULL OR ${MEDIA_ERROR_REASON} = '${RETRYABLE_MEDIA_REASON}')`;
}

/** Media rows with nothing left to try: stored, or never going to be. */
export function settledMediaSql(runRef: string): string {
  return `run_id = ${runRef}
        AND (metadata->>'FileId' IS NOT NULL
             OR (metadata->>'FileMediaError' IS NOT NULL
                 AND ${MEDIA_ERROR_REASON} <> '${RETRYABLE_MEDIA_REASON}'))`;
}

/** Message rows with an attachment that is not stored and still can be. */
export function waitingAttachmentsSql(runRef: string): string {
  return `run_id = ${runRef}
        AND (metadata->'MediaAttachments' IS NOT NULL OR metadata->'MediaFilePaths' IS NOT NULL)
        AND (metadata->'AttachmentFileIds' IS NULL
             OR metadata->'AttachmentDrops'->'${RETRYABLE_MEDIA_REASON}' IS NOT NULL)`;
}

/** Message rows with nothing left to try. */
export function settledAttachmentsSql(runRef: string): string {
  return `run_id = ${runRef}
        AND metadata->'AttachmentFileIds' IS NOT NULL
        AND metadata->'AttachmentDrops'->'${RETRYABLE_MEDIA_REASON}' IS NULL`;
}

/**
 * Does this run hold a file whose upload was tried and failed?
 *
 * Only tried and failed, of a media item or of a message. A row the media stage
 * never reached is `unstoredMediaExistsSql`'s to answer for.
 */
export function failedUploadExistsSql(runRef: string): string {
  return `EXISTS (
            SELECT 1 FROM ci_import.staged_items
             WHERE run_id = ${runRef}
               AND ((metadata->>'FileId' IS NULL
                     AND metadata->>'FileMediaError' IS NOT NULL
                     AND ${MEDIA_ERROR_REASON} = '${RETRYABLE_MEDIA_REASON}')
                    OR metadata->'AttachmentDrops'->'${RETRYABLE_MEDIA_REASON}' IS NOT NULL)
          )`;
}
