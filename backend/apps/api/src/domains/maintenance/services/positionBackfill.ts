import { setTimeout as delay } from 'node:timers/promises';

import type { DataSource, QueryRunner } from 'typeorm';

/**
 * Page the *raw* position hypertable in (time, user_id, id) order. One person
 * can have several fixes at an instant, so the id is what makes a cursor exact.
 * PostgreSQL computes the same wall hour and numeric rounding as the source
 * predicate. Keep every first cell, including those already indexed or skipped.
 * Filtering those before choosing the representative promotes its successor.
 */
const POSITION_PAGE = `
  WITH page AS MATERIALIZED (
    SELECT p.time, p.user_id, p.id, p.location, p.address
      FROM ci.position p
     WHERE ($1::timestamptz IS NULL OR (p.time, p.user_id, p.id) > ($1::timestamptz, $2::uuid, $8::uuid))
       AND ($3::uuid IS NULL OR p.user_id = $3::uuid)
       AND p.time <= $5::timestamptz
     ORDER BY p.time, p.user_id, p.id
     LIMIT $4
  )
  SELECT s.time::text AS ts, s.user_id::text AS owner, s.id::text AS id,
         ($6::timestamptz IS NOT NULL AND (s.time, s.user_id, s.id) <= ($6::timestamptz, $7::uuid, $9::uuid)) AS replayed,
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
   ORDER BY s.time, s.user_id, s.id`;

// Freeze the upper bound across restarts. A busy stream cannot keep this
// sweep alive forever and starve backdated fixes on the next fresh pass.
const START_POSITION_SWEEP = `
  SELECT c.after_time::text AS ts, c.after_owner::text AS owner, c.after_id::text AS id,
         (c.after_time - interval '48 hours')::text AS rewind,
         COALESCE(c.through_time, (
             SELECT p.time FROM ci.position p
              WHERE $1::uuid IS NULL OR p.user_id = $1::uuid
              ORDER BY p.time DESC LIMIT 1
         ))::text AS through
    FROM (SELECT $1::uuid AS owner) scope
    LEFT JOIN ci_search.position_backfill_checkpoints c
      ON c.scope_owner IS NOT DISTINCT FROM scope.owner`;

const SAVE_POSITION_SWEEP = `
  INSERT INTO ci_search.position_backfill_checkpoints (scope_owner, after_time, after_owner, through_time, after_id)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (scope_owner) DO UPDATE
    SET after_time = EXCLUDED.after_time, after_owner = EXCLUDED.after_owner,
        through_time = EXCLUDED.through_time, after_id = EXCLUDED.after_id`;

interface SweepStart {
  ts: string | null;
  owner: string | null;
  id: string | null;
  rewind: string | null;
  through: string | null;
}

interface PositionRow {
  ts: string;
  owner: string;
  replayed: boolean;
  day: number;
  id: string;
  cell: string | null;
  missing: boolean;
}

async function boundedQuery<T>(runner: QueryRunner, sql: string, params: unknown[]): Promise<T[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // Commit before enqueue or backoff: retention must be able to take its
      // exclusive lock between pages, even when the queue is slow.
      return await runner.manager.transaction(async (manager) => {
        await manager.query("SET LOCAL statement_timeout = '5s'");
        await manager.query("SET LOCAL lock_timeout = '500ms'");

        return manager.query(sql, params);
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // 57014 also covers operator cancellation. Respect a manual stop.
      const timedOut = code === '57014' && error instanceof Error && /timeout/i.test(error.message);
      if (attempt >= 2 || (!timedOut && code !== '55P03')) {
        throw error;
      }

      // Retry the identical cursor only after the transaction rolled back.
      await delay(250 * 2 ** attempt);
    }
  }
}

/** Hold only an advisory lease across pages, never a transaction or table lock. */
export async function backfillPositions(
  dataSource: DataSource,
  batchSize: number,
  userId: string | undefined,
  limit: number | undefined,
  enqueue: (rows: Array<{ id: string }>) => Promise<void>,
): Promise<void> {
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

    const scope = userId ?? null;
    const [start] = await boundedQuery<SweepStart>(runner, START_POSITION_SWEEP, [scope]);
    if (start.through == null) {
      return;
    }

    // Rebuild the cell set in memory from raw rows. Even a 24-hour date-line
    // shift plus a repeated local hour fits in this overlap. PostgreSQL compares
    // the exact (time, user_id, id) key so sub-millisecond ties survive a restart.
    const seen = new Map<number, Set<string>>();
    let cursor = { ts: start.rewind, owner: start.owner, id: start.id };
    let remaining = limit ?? Infinity;
    while (remaining > 0) {
      const rows = await boundedQuery<PositionRow>(runner, POSITION_PAGE, [
        cursor.ts,
        cursor.owner,
        scope,
        Math.min(batchSize, 2000),
        start.through,
        start.ts,
        start.owner,
        cursor.id,
        start.id,
      ]);
      if (!rows.length) {
        await boundedQuery(
          runner,
          'DELETE FROM ci_search.position_backfill_checkpoints WHERE scope_owner IS NOT DISTINCT FROM $1::uuid',
          [scope],
        );

        return;
      }

      const page: Array<{ id: string }> = [];
      let last = rows[rows.length - 1];
      for (const row of rows) {
        const { day, cell, id, missing, replayed } = row;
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
        if (!replayed && missing) {
          page.push({ id });
          if (page.length === remaining) {
            last = row;
            break;
          }
        }
      }

      if (page.length) {
        await enqueue(page);
        remaining -= page.length;
      }

      // A crash between enqueue and checkpoint can repeat a page. It must
      // never skip unsent rows. Replaying context cannot move a cursor back.
      if (!last.replayed) {
        await boundedQuery(runner, SAVE_POSITION_SWEEP, [scope, last.ts, last.owner, start.through, last.id]);
      }

      cursor = last;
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
