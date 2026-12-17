import type { EntityManager } from 'typeorm';

import type { UserServiceContext } from '@ci/common/context';

/** Only aggregates leave this query. Never select job payloads, errors, or provider credentials. */
interface CoverageRow {
  connectionId: string;
  downloads: ConnectionCoverage['downloads'];
  counts: Record<string, number> | null;
  imports: ConnectionCoverage['imports'] | null;
  lastSyncedAt: Date | null;
  lastFailureAt: Date | null;
  syncing: boolean;
  deferred: number;
  failedEndpoints: string[];
}

export interface ConnectionCoverage {
  connectionId: string;
  total: number;
  downloads: { files: number; bytes: number | null; failed: number; stagedBytes: number } | null;
  records: { kind: string; count: number }[];
  imports: { total: number; completed: number; partial: number; failed: number; cancelled: number };
  lastSyncedAt: string | null;
  lastFailureAt: string | null;
  syncing: boolean;
  deferred: number;
  failedEndpoints: string[];
}

/**
 * One snapshot for all visible accounts. Direct links include older records. The arrival
 * ledger also credits an account when an import already owned the row. UNION deduplicates
 * those paths by (account, table, primary key). Check the live row AND its owner so a stale
 * arrival, a soft deletion or a mismatched user cannot add to a count.
 *
 * A record is a stored row, not a distinct item at the provider. Files can be cloud pointers.
 * Entity base rows belonging to the detail tables and graph links are not additional records.
 */
const COVERAGE_SQL = `
  WITH accounts AS (
    SELECT id, active_endpoints FROM ci.connections WHERE user_id = $1 AND revocation_pending_at IS NULL
      AND (active OR (sync_paused_at IS NOT NULL AND NULLIF(access_token, '') IS NOT NULL))
  ), arrivals AS (
    SELECT s.connection_id, s.record_table, s.record_id
    FROM ci.record_sources s JOIN accounts a ON a.id = s.connection_id
    WHERE s.user_id = $1 AND s.record_table IN ('communications', 'content', 'events')
  ), attributed AS (
    SELECT a.id AS account, 'communications' AS kind, m.id
    FROM ci.communications m JOIN accounts a ON m.connection_id = a.id::text
    WHERE m.user_id = $1
    UNION
    SELECT a.id, 'content', c.id
    FROM ci.content c JOIN accounts a ON c.connection_id = a.id
    WHERE c.user_id = $1
    UNION
    SELECT a.id, 'events', e.event_id
    FROM ci.events e JOIN accounts a ON e.connection_id = a.id
    WHERE e.user_id = $1 AND NOT e.is_deleted
    UNION
    SELECT s.connection_id, s.record_table, s.record_id FROM arrivals s
    JOIN ci.communications m ON m.id = s.record_id
    WHERE s.record_table = 'communications' AND m.user_id = $1
    UNION
    SELECT s.connection_id, s.record_table, s.record_id FROM arrivals s
    JOIN ci.content c ON c.id = s.record_id
    WHERE s.record_table = 'content' AND c.user_id = $1
    UNION
    SELECT s.connection_id, s.record_table, s.record_id FROM arrivals s
    JOIN ci.events e ON e.event_id = s.record_id
    WHERE s.record_table = 'events' AND e.user_id = $1 AND NOT e.is_deleted
  ), by_kind AS (
    SELECT account, kind, COUNT(*) AS n FROM attributed GROUP BY account, kind
    UNION ALL
    SELECT a.id, 'files', COUNT(*)
    FROM ci.files f JOIN accounts a ON f.connection_id = a.id
    WHERE f.user_id = $1 AND f.deleted_at IS NULL GROUP BY a.id
    UNION ALL
    SELECT a.id, CASE WHEN e.entity_type = 'Person' THEN 'people' ELSE 'otherEntities' END, COUNT(*)
    FROM ci.entities e JOIN accounts a ON e.properties->>'connection_id' = a.id::text
    WHERE e.owner_user_id = $1 AND e.merged_into_entity_id IS NULL AND e.is_active IS DISTINCT FROM FALSE
      AND e.entity_type NOT IN ('Event', 'Content', 'Communication', 'File')
    GROUP BY a.id, 2
  ), counts AS (
    SELECT account, jsonb_object_agg(kind, n) AS counts FROM by_kind GROUP BY account
  ), cloud_imports AS (
    -- Count one run per row, using the same rollup as the Import list. Queued
    -- and running runs are the remainder. Stages and item retries are separate.
    SELECT r.origin_connection_id AS account, jsonb_build_object(
      'total', count(*),
      'completed', count(*) FILTER (WHERE r.status = 'completed'),
      'partial', count(*) FILTER (WHERE r.status = 'partial'),
      'failed', count(*) FILTER (WHERE r.status = 'failed'),
      'cancelled', count(*) FILTER (WHERE r.status = 'cancelled')
    ) AS imports
    FROM ci_import.import_runs r JOIN accounts a ON a.id = r.origin_connection_id
    WHERE r.user_id = $1
    GROUP BY r.origin_connection_id
  ), staged AS (
    SELECT r.origin_connection_id AS account, sum(s.size_bytes) AS bytes
    FROM ci_import.import_runs r JOIN accounts a ON a.id = r.origin_connection_id
    JOIN ci_import.staged_sources s ON s.run_id = r.id AND s.user_id = r.user_id
    WHERE r.user_id = $1 AND r.status IN ('queued', 'running') AND s.status IN ('claimed', 'moved')
    GROUP BY r.origin_connection_id
  ), downloads AS (
    -- Current ledger entries, not a bill for storage. A failed entry can
    -- retain the old revision's size. Never use that to predict a retry.
    SELECT f.connection_id AS account, jsonb_build_object(
      'files', count(*) FILTER (WHERE f.status = 'downloaded'),
      'bytes', CASE WHEN count(*) FILTER (WHERE f.status = 'downloaded' AND f.byte_size IS NULL) = 0
        THEN sum(f.byte_size) FILTER (WHERE f.status = 'downloaded') END,
      'failed', count(*) FILTER (WHERE f.status = 'failed'),
      'stagedBytes', coalesce(max(s.bytes),0)
    ) AS totals
    FROM ci_etl.cloud_file_ingests f JOIN accounts a ON a.id = f.connection_id
    LEFT JOIN staged s ON s.account = a.id
    WHERE f.user_id = $1 AND f.status IN ('downloaded','failed')
    GROUP BY f.connection_id
  ), endpoint_runs AS (
    -- Historical and incremental runs can fail independently. A newer executor fetch
    -- clears a plain network failure in that lane, even while waiting for a transform.
    -- Other failures (permissions, transform errors, unknown shapes) still require
    -- a clean transform. Preserve failure history separately from active warnings.
    SELECT a.id AS account, j.endpoint_name, j.type,
      count(*) FILTER (WHERE j.status = 'success' AND j.last_transformed IS NULL AND j.error ? 'transformDeferred') AS deferred,
      bool_or(j.status IN ('pending', 'in_progress')
          OR (j.status = 'success' AND j.last_transformed IS NULL)) AS syncing,
      max(coalesce(j.completed_at, j.last_transformed)) FILTER (WHERE j.status = 'success') AS fetched_at,
      max(coalesce(j.completed_at, j.last_transformed)) FILTER (
        WHERE j.status = 'success' AND j.last_transformed IS NOT NULL
          AND NOT coalesce(j.error ? 'transformError', false)
      ) AS synced_at,
      max(coalesce(j.completed_at, j.updated_at)) FILTER (
        WHERE j.status = 'failed' OR j.error ? 'transformError'
      ) AS failed_at,
      max(coalesce(j.completed_at, j.updated_at)) FILTER (
        WHERE j.error ? 'transformError'
          OR (j.status = 'failed'
            AND j.error IS DISTINCT FROM '{"error":"fetch failed"}'::jsonb
            AND j.error IS DISTINCT FROM '{"error":"terminated"}'::jsonb)
      ) AS needs_transform_at
    FROM ci_etl.connection_sync_jobs j JOIN accounts a ON a.id = j.connection_id
    WHERE j.user_id = $1 AND a.active_endpoints ? j.endpoint_name
      AND (j.status <> 'success' OR j.fetched_by_executor)
    GROUP BY a.id, j.endpoint_name, j.type
  ), activity AS (
    SELECT account, sum(deferred) AS deferred, bool_or(syncing) AS syncing, max(synced_at) AS synced_at, max(failed_at) AS failed_at,
      array_agg(DISTINCT endpoint_name ORDER BY endpoint_name) FILTER (
        WHERE (failed_at IS NOT NULL AND (fetched_at IS NULL OR failed_at >= fetched_at))
           OR (needs_transform_at IS NOT NULL AND (synced_at IS NULL OR needs_transform_at >= synced_at))
      ) AS failures
    FROM endpoint_runs GROUP BY account
  )
  SELECT a.id AS "connectionId", c.counts, d.totals AS downloads, i.imports, j.synced_at AS "lastSyncedAt", j.failed_at AS "lastFailureAt",
         coalesce(j.deferred, 0)::integer AS deferred, coalesce(j.syncing, false) AS syncing, coalesce(j.failures, ARRAY[]::text[]) AS "failedEndpoints"
  FROM accounts a
  LEFT JOIN counts c ON c.account = a.id
  LEFT JOIN downloads d ON d.account = a.id
  LEFT JOIN cloud_imports i ON i.account = a.id
  LEFT JOIN activity j ON j.account = a.id
  ORDER BY a.id
`;

export async function connectionCoverage(
  manager: EntityManager,
  context: UserServiceContext,
): Promise<ConnectionCoverage[]> {
  const rows = await manager.transaction(async (tx) => {
    // Fail as unavailable, rather than return zeroes if a large account exceeds the budget.
    await tx.query("SET LOCAL statement_timeout = '8s'");

    return tx.query<CoverageRow[]>(COVERAGE_SQL, [context.userId]);
  });

  return rows.map((row) => {
    const records = Object.entries(row.counts ?? {}).map(([kind, count]) => ({ kind, count }));
    records.sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));

    return {
      connectionId: row.connectionId,
      total: records.reduce((sum, record) => sum + record.count, 0),
      records,
      downloads: row.downloads,
      imports: row.imports ?? { total: 0, completed: 0, partial: 0, failed: 0, cancelled: 0 },
      lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
      lastFailureAt: row.lastFailureAt?.toISOString() ?? null,
      syncing: row.syncing,
      deferred: row.deferred,
      failedEndpoints: row.failedEndpoints,
    };
  });
}
