import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import type { UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';

export const CALIBRATION_BASIS = 'self-consistency-vs-qwen-labels';

export interface CalibrationScore {
  scoredAt: string;
  brier: number | null;
  l0Top1Acc: number | null;
  l1Top3Acc: number | null;
  ece: number | null;
  coverage: number | null;
  driftFlag: boolean;
  nBuckets: number | null;
  modelVersion: string | null;
}

export interface CalibrationReport {
  basis: string;
  /** Most recently logged family, even before its first score. */
  loggedFamily: string | null;
  latest: CalibrationScore | null;
  history: CalibrationScore[];
}

// HBPE now stores short names. Older checkpoints used names such as
// hmt_int8.onnx@<mtime> or hmt-v2. An unidentified log must not select a score.
function familySql(column: 'l.model_version' | 's.model_version'): string {
  const version = `lower(btrim(${column}))`;

  return `COALESCE(
    substring(${version} FROM '^(hmt|logit|b[012])($|[-_@.])'),
    CASE WHEN ${version} ~ '[.](onnx|pt)(@|$)' THEN 'hmt' END
  )`;
}

/**
 * Report on one family, selected by the latest forecast log for this user.
 * Scoring order is unrelated to serving order. B0/B1/B2 scores are replays
 * produced in the same nightly run even when the user got a different model.
 */
@Injectable()
export class CalibrationService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(CalibrationService.name);
  }

  async getReport(context: UserServiceContext, limit = 14): Promise<CalibrationReport> {
    const clamped = Math.min(90, Math.max(1, limit));

    try {
      const rows = (await this.dataSource.query(
        `
        WITH logged AS (
          SELECT ${familySql('l.model_version')} AS family
          FROM hbpe.prediction_log l
          WHERE l.user_id = $1
          ORDER BY l.predicted_at DESC, l.id DESC
          LIMIT 1
        )
        SELECT logged.family AS logged_family, s.scored_at, s.brier, s.l0_top1_acc, s.l1_top3_acc,
               s.ece, s.coverage, s.drift_flag, s.n_buckets, s.model_version
        FROM logged
        LEFT JOIN hbpe.prediction_score s
          ON s.user_id = $1 AND ${familySql('s.model_version')} = logged.family
        ORDER BY s.scored_at DESC, s.id DESC
        LIMIT $2
        `,
        [context.userId, clamped],
      )) as Array<Record<string, unknown>>;

      const family = rows[0]?.logged_family;
      const loggedFamily = typeof family === 'string' ? family : null;
      // The left join preserves the family on an unscored account.
      const history = rows.filter((row) => row.scored_at != null).map((row) => this.toScore(row));

      return { basis: CALIBRATION_BASIS, loggedFamily, latest: history[0] ?? null, history };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '42P01' || code === '3F000') {
        return { basis: CALIBRATION_BASIS, loggedFamily: null, latest: null, history: [] };
      }

      this.logger.warn('Calibration read failed', {
        userId: context.userId,
        error: error instanceof Error ? error.message : String(error),
      });

      return { basis: CALIBRATION_BASIS, loggedFamily: null, latest: null, history: [] };
    }
  }

  private toScore(row: Record<string, unknown>): CalibrationScore {
    const scoredAt = row.scored_at instanceof Date ? row.scored_at.toISOString() : String(row.scored_at);

    return {
      scoredAt,
      brier: numOrNull(row.brier),
      l0Top1Acc: numOrNull(row.l0_top1_acc),
      l1Top3Acc: numOrNull(row.l1_top3_acc),
      ece: numOrNull(row.ece),
      coverage: numOrNull(row.coverage),
      driftFlag: Boolean(row.drift_flag),
      nBuckets: numOrNull(row.n_buckets),
      modelVersion: row.model_version == null ? null : String(row.model_version),
    };
  }
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const n = typeof value === 'number' ? value : Number(value);

  return Number.isFinite(n) ? n : null;
}
