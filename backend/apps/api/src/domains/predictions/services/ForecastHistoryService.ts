import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import type { UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';

import { familySql } from './forecastEvidence';

export const FORECAST_HISTORY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Both branches are fixed SQL. A queued date still has a valid prediction,
// but its stored observation may come from an edited or deleted source.
const ELIGIBLE_ACTUAL_SQL = `CASE WHEN NOT EXISTS (
                 SELECT 1 FROM hbpe.reserialize_days q
                 WHERE q.user_id = i.user_id
                   AND q.date = (i.horizon_start AT TIME ZONE 'UTC')::date
               ) THEN i.actual_l0 END`;

// Keep the same class support as HBPE scoring (tokenizer/vocab_registry.py).
// A new vocabulary needs a compatible reader before it can count as evidence.
const L0_CLASSES = new Set([
  'WORK',
  'EXERCISE',
  'SOCIAL',
  'ERRAND',
  'LEISURE',
  'TRANSIT',
  'SLEEP',
  'UNKNOWN',
]);

export function hasObservedClass(label: string | null): label is string {
  return Boolean(label && label !== 'UNKNOWN' && L0_CLASSES.has(label));
}

export interface ForecastHistoryBucket {
  bucketIndex: number;
  predictedL0: Array<{ label: string; probability: number }>;
  actualL0: string | null;
  modelFamily: string | null;
  issuedL0: string | null;
  decisionPolicy: string | null;
  forecastId: string | null;
  issuedAt: string;
}

export interface ForecastHistoryDay {
  date: string;
  buckets: ForecastHistoryBucket[];
}

interface HistoryRow {
  date: string;
  bucket_index: number;
  l0_probs: unknown;
  actual_l0: string | null;
  family: string | null;
  predicted_at: Date;
  forecast_id: string | null;
  predicted_l0: string | null;
  decision_policy: string | null;
}

@Injectable()
export class ForecastHistoryService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(ForecastHistoryService.name);
  }

  async getHistory(context: UserServiceContext, date: string): Promise<ForecastHistoryBucket[]> {
    if (!FORECAST_HISTORY_DATE_PATTERN.test(date)) {
      throw new BadRequestException('date must be a calendar date formatted YYYY-MM-DD');
    }

    return (await this.read(context, date, 1, null))[0]?.buckets ?? [];
  }

  async getRecentDays(
    context: UserServiceContext,
    days = 5,
    family?: string | null,
  ): Promise<ForecastHistoryDay[]> {
    if (family != null && !['hmt', 'logit', 'b0', 'b1', 'b2'].includes(family)) {
      return [];
    }

    return this.read(context, null, Math.min(14, Math.max(1, days)), family ?? null);
  }

  private async read(
    context: UserServiceContext,
    date: string | null,
    days: number,
    family: string | null,
  ): Promise<ForecastHistoryDay[]> {
    try {
      // Avoid referencing a missing queue in a transaction during rollout.
      // The API must be able to see both key columns and all invalidations.
      // On older or restricted schemas retain the forecast but withhold outcomes.
      const [queue] = (await this.dataSource.query(`
        SELECT count(*) = 2 AS readable
        FROM pg_catalog.pg_attribute
        WHERE attrelid = to_regclass('hbpe.reserialize_days')
          AND attname IN ('user_id', 'date')
          AND has_column_privilege(attrelid, attnum, 'SELECT')
          AND NOT row_security_active(attrelid)
      `)) as Array<{ readable: boolean }>;
      const actual = queue?.readable === true ? ELIGIBLE_ACTUAL_SQL : 'NULL::text';

      // Match HBPE's first eligible issue per target, before filtering for a
      // receipt or an actual. Bounds are absolute UTC instants, independent
      // of the database timezone. Legacy clients can still request all models.
      // Read optional fields only on winning rows. jsonb_to_record yields null
      // on the old schema without issuing a failing query inside a transaction.
      const rows = (await this.dataSource.query(
        `
        WITH dates AS (
          SELECT (now() AT TIME ZONE 'UTC')::date AS today
        ), bounds AS (
          SELECT COALESCE($2::date, today - $3::integer)::timestamp AT TIME ZONE 'UTC' AS lo,
                 LEAST(COALESCE($2::date + 1, today), today)::timestamp AT TIME ZONE 'UTC' AS hi
          FROM dates
        ), issued AS (
          SELECT DISTINCT ON (l.horizon_start, l.bucket_index)
                 l.*, ${familySql('l.model_version')} AS family
          FROM hbpe.prediction_log l CROSS JOIN bounds
          WHERE l.user_id = $1
            AND l.horizon_start >= bounds.lo AND l.horizon_start < bounds.hi
            AND l.predicted_at >= bounds.lo - interval '24 hours' AND l.predicted_at < bounds.hi
            AND l.predicted_at >= l.horizon_start - interval '24 hours'
            AND l.predicted_at < l.horizon_start
            AND ($4::text IS NULL OR ${familySql('l.model_version')} = $4)
          ORDER BY l.horizon_start, l.bucket_index, l.predicted_at, l.id
        )
        SELECT (i.horizon_start AT TIME ZONE 'UTC')::date::text AS date,
               i.bucket_index, i.l0_probs, ${actual} AS actual_l0, i.family, i.predicted_at,
               r.forecast_id, r.predicted_l0, r.decision_policy
        FROM issued i
        CROSS JOIN LATERAL jsonb_to_record(to_jsonb(i))
          AS r(forecast_id text, predicted_l0 text, decision_policy text)
        ORDER BY i.horizon_start, i.bucket_index
        `,
        [context.userId, date, days, family],
      )) as HistoryRow[];

      const byDate = new Map<string, ForecastHistoryBucket[]>();
      for (const row of rows) {
        const list = byDate.get(row.date) ?? [];
        const predictedL0 = toEntries(row.l0_probs);
        const supported =
          row.forecast_id &&
          row.family &&
          row.predicted_l0 &&
          L0_CLASSES.has(row.predicted_l0) &&
          (row.decision_policy === 'argmax-v1' || row.decision_policy === 'prior-corrected-v1') &&
          predictedL0.some(({ label }) => label === row.predicted_l0);
        list.push({
          bucketIndex: Number(row.bucket_index),
          predictedL0,
          actualL0: row.actual_l0 && L0_CLASSES.has(row.actual_l0) ? row.actual_l0 : null,
          modelFamily: row.family,
          issuedAt: row.predicted_at.toISOString(),
          forecastId: row.forecast_id,
          decisionPolicy: row.decision_policy,
          issuedL0: supported ? row.predicted_l0 : null,
        });
        byDate.set(row.date, list);
      }

      return [...byDate].map(([day, buckets]) => ({ date: day, buckets }));
    } catch (error) {
      const wrapped = error as { code?: string; driverError?: { code?: string } };
      const code = wrapped.code ?? wrapped.driverError?.code;
      if (code !== '42P01' && code !== '3F000') {
        this.logger.warn('Forecast history read failed', { code });
        if (date !== null) {
          throw error;
        }
      }

      return [];
    }
  }
}

function toEntries(value: unknown): Array<{ label: string; probability: number }> {
  if (!value || typeof value !== 'object') {
    return [];
  }

  return Object.entries(value as Record<string, unknown>)
    .map(([label, probability]) => ({ label, probability: Number(probability) }))
    .filter((entry) => Number.isFinite(entry.probability))
    .sort((a, b) => b.probability - a.probability);
}
