import { storedFailureReason } from '@ci/common/sidecar/parserFailure';

export interface FileTextCoverage {
  fileId: string;
  status: string;
  reason: string | null;
  chunks: number;
  textIndexed: number;
  withoutTerms: number;
  embedded: number;
  mobileIndexed: number;
}

export interface FileTextCoverageRow extends Omit<FileTextCoverage, 'reason'> {
  error: string | null;
  previouslyChunked: boolean;
  hasObject: boolean;
}

/** Read all four counts together. Index tables have one row per (entity_type, entity_id). */
export const FILE_TEXT_COVERAGE_SQL = `
  SELECT f.id AS "fileId", f.parse_status AS status,
         left(f.parse_error, 2048) AS error,
         f.chunker_version IS NOT NULL AS "previouslyChunked",
         f.key IS NOT NULL AND f.bucket IS NOT NULL AS "hasObject",
         count(c.id)::int AS chunks,
         count(v.id) FILTER (WHERE length(v.vector) > 0)::int AS "textIndexed",
         count(v.id) FILTER (WHERE length(v.vector) = 0)::int AS "withoutTerms",
         count(e.id) FILTER (WHERE e.embedding IS NOT NULL)::int AS embedded,
         count(m.id)::int AS "mobileIndexed"
    FROM ci.files f
    LEFT JOIN ci.file_chunks c ON c.file_id=f.id AND c.user_id=f.user_id
    LEFT JOIN ci_search.vectors v ON v.entity_id=c.id AND v.entity_type='file-chunk' AND v.user_id=f.user_id
    LEFT JOIN ci_search.embeddings e ON e.entity_id=c.id AND e.entity_type='file-chunk' AND e.user_id=f.user_id
    LEFT JOIN ci_search.mobile_search_documents m ON m.entity_id=c.id AND m.entity_type='file-chunk' AND m.user_id=f.user_id
   WHERE f.user_id=$1 AND f.id=ANY($2::uuid[]) AND f.deleted_at IS NULL AND f.parse_status IS NOT NULL
   GROUP BY f.id
`;

export function toFileTextCoverage(row: FileTextCoverageRow): FileTextCoverage {
  const { fileId, status, chunks, textIndexed, withoutTerms, embedded, mobileIndexed } = row;
  let reason: string | null = null;

  if (status === 'failed') {
    reason = storedFailureReason(row.error);
  } else if (
    status === 'completed' &&
    (row.error === 'index_queue_failed' || row.error === 'index_queue_pending')
  ) {
    reason = row.error;
  } else if (status === 'completed' && chunks === 0) {
    // A completed empty conversion has no chunker version. If one was
    // recorded, rows existed earlier. Do not suggest OCR for missing rows.
    reason = row.previouslyChunked ? 'chunks_missing' : 'no_text';
  } else if (status === 'skipped') {
    reason = row.hasObject ? 'unsupported_type' : 'no_original';
  }

  return { fileId, status, chunks, textIndexed, withoutTerms, embedded, mobileIndexed, reason };
}
