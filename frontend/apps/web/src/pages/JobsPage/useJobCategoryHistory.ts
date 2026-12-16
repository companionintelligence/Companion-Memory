import { useJobsQuery } from './useJobsQuery';

export interface JobCategoryHistoryPoint {
  readonly at: string;
  /** Jobs of each category that ARRIVED in this bucket. Zero-filled. */
  readonly counts: Readonly<Record<string, number>>;
}

export interface JobCategoryHistoryResponse {
  readonly points: readonly JobCategoryHistoryPoint[];
  /** Categories present in the window, sorted — the chart's series. */
  readonly categories: readonly string[];
  readonly bucketMinutes: number;
  readonly windowHours: number;
  /**
   * Which store answered.
   *
   * `live` — counted straight off pg-boss, exact. `metrics` — from the
   * five-minute sampler, only as complete as the collector's uptime.
   * `mixed` — the recent end is live, the older end sampled.
   *
   * Surfaced in the UI rather than hidden, because the two differ in KIND and
   * a reader cannot tell them apart from the shape of the curve. pg-boss keeps
   * roughly thirty-six hours of working set, so any window longer than that is
   * necessarily mixed until the sampler has been running for the full range.
   */
  readonly source: 'live' | 'metrics' | 'mixed';
}

function categoryHistoryUrl(windowHours: number): string {
  return `/api/jobs/history/categories?hours=${windowHours}`;
}

/**
 * Arrivals per category over time.
 *
 * Deliberately a separate request from {@link useJobHistory} rather than more
 * fields on it: the two answer different questions over different stores, and
 * the category series is the only one that can fall back between them. Bundling
 * would make the whole history request as slow as its slowest half.
 *
 * Polls on the same minute cadence — both sides are ultimately paced by the
 * collector's five-minute sample, so anything faster redraws identical points.
 */
export function useJobCategoryHistory(windowHours: number, refreshIntervalMs = 60000) {
  const url = categoryHistoryUrl(windowHours);

  return useJobsQuery<JobCategoryHistoryResponse>(url, refreshIntervalMs);
}
