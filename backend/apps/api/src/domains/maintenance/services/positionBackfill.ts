import { setTimeout as delay } from 'node:timers/promises';

import type { DataSource, QueryRunner } from 'typeorm';

/**
 * Page the *raw* position hypertable in primary-key order (time, user_id).
 * Position id is nullable. A keyset on it would strand a page ending in NULL.
 * PostgreSQL computes the same wall hour and numeric rounding as the source
 * predicate. Keep every first cell, including those already indexed or skipped.
 * Filtering those before choosing the representative promotes its successor.
 */
const POSITION_PAGE = `
  WITH page AS MATERIALIZED (
    SELECT p.time, p.user_id, p.id, p.location, p.address
      FROM ci.position p
     WHERE ($1::timestamptz IS NULL OR (p.time, p.user_id) > ($1::timestamptz, $2::uuid))
       AND ($3::uuid IS NULL OR p.user_id = $3::uuid)
     ORDER BY p.time, p.user_id
     LIMIT $4
  )
  SELECT s.time::text AS ts, s.user_id::text AS owner, s.id::text AS id,
         floor(extract(epoch FROM s.time) / 86400)::int AS day,
         CASE WHEN u.id IS NOT NULL AND s.location IS NOT NULL AND COALESCE(btrim(s.address), '') <> ''
              THEN ROW(s.user_id,
                       date_trunc('hour', s.time AT TIME ZONE COALESCE(NULLIF(btrim(u.timezone), ''), 'UTC')),
                       round(ST_Y(s.location::geometry)::numeric, 3),
                       round(ST_X(s.location::geometry)::numeric, 3))::text
          END AS cell,
         (e.entity_id IS NULL AND k.entity_id IS NULL) AS missing
    FROM page s
    LEFT JOIN ci.users u ON u.id = s.user_id
    LEFT JOIN ci_search.embeddings e ON e.entity_type = 'position' AND e.entity_id = s.id
    LEFT JOIN ci_search.index_skips k ON k.entity_type = 'position' AND k.entity_id = s.id
   ORDER BY s.time, s.user_id`;

interface PositionRow {
  ts: string;
  owner: string;
  day: number;
  id: string | null;
  cell: string | null;
  missing: boolean;
}

async function readPage(runner: QueryRunner, params: unknown[]): Promise<PositionRow[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // Commit before enqueue or backoff: retention must be able to take its
      // exclusive lock between pages, even when the queue is slow.
      return await runner.manager.transaction(async (manager) => {
        await manager.query("SET LOCAL statement_timeout = '5s'");
        await manager.query("SET LOCAL lock_timeout = '500ms'");

        return manager.query(POSITION_PAGE, params);
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // 57014 also covers operator cancellation. Respect a manual stop.
      const timedOut = code === '57014' && error instanceof Error && /timeout/i.test(error.message);
      if (attempt > 0 || (!timedOut && code !== '55P03')) {
        throw error;
      }

      // Retry the identical cursor only after the transaction rolled back.
      await delay(500);
    }
  }
}

/** Hold only an advisory lease across pages, never a transaction or table lock. */
export async function* positionBackfillPages(
  dataSource: DataSource,
  batchSize: number,
  userId?: string,
): AsyncGenerator<Array<{ id: string }>> {
  const runner = dataSource.createQueryRunner();
  const shared = userId != null ? '_shared' : '';
  const gate = "hashtext('ci.position.backfill'), 0";
  const owner = "hashtext('ci.position.backfill.owner'), hashtext($1::uuid::text)";
  let gated = false;
  let scoped = false;

  try {
    await runner.connect();
    // An appliance-wide sweep excludes every owner. Independent owners can
    // proceed in parallel, even when workers run in separate API processes.
    gated = (await runner.query(`SELECT pg_try_advisory_lock${shared}(${gate}) AS acquired`))[0].acquired;
    if (gated && userId != null) {
      scoped = (await runner.query(`SELECT pg_try_advisory_lock(${owner}) AS acquired`, [userId]))[0]
        .acquired;
    }

    if (!gated || (userId != null && !scoped)) {
      throw new Error('Position backfill already running for this scope');
    }

    const seen = new Map<number, Set<string>>();
    let cursor: PositionRow | undefined;
    for (;;) {
      const rows = await readPage(runner, [
        cursor?.ts ?? null,
        cursor?.owner ?? null,
        userId ?? null,
        Math.min(batchSize, 2000),
      ]);
      if (!rows.length) {
        return;
      }

      const page: Array<{ id: string }> = [];
      for (const { day, cell, id, missing } of rows) {
        if (cell == null) {
          continue;
        }

        if (!seen.has(day)) {
          // UTC days bound memory without splitting a repeated local hour,
          // even across a historical 24-hour date-line shift.
          for (const prior of seen.keys()) {
            if (prior < day - 2) {
              seen.delete(prior);
            }
          }

          seen.set(day, new Set());
        }

        if ([...seen.values()].some((cells) => cells.has(cell))) {
          continue;
        }

        seen.get(day)!.add(cell);
        if (missing && id != null) {
          page.push({ id });
        }
      }

      if (page.length) {
        yield page;
      }

      // An entirely filtered page still advances. A timeout or failed enqueue
      // never reaches this point. A fresh sweep rechecks the durable index.
      cursor = rows[rows.length - 1];
    }
  } finally {
    try {
      try {
        if (scoped) {
          await runner.query(`SELECT pg_advisory_unlock(${owner})`, [userId]);
        }
      } finally {
        if (gated) {
          await runner.query(`SELECT pg_advisory_unlock${shared}(${gate})`);
        }
      }
    } finally {
      await runner.release();
    }
  }
}
