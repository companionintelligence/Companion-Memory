import { useDebounced } from '@ci/common';

import { useJobsQuery } from './useJobsQuery';

export interface JobListItem {
  readonly id: string;
  readonly queue: string;
  readonly state: string;
  readonly event: string | null;
  readonly workType: string | null;
  /** What this job actually does, from the server-side taxonomy. */
  readonly label: string;
  readonly category: string;
  readonly description: string;
  readonly interactive: boolean;
  readonly createdOn: string;
  readonly startedOn: string | null;
  readonly completedOn: string | null;
  readonly durationMs: number | null;
  readonly retryCount: number;
  readonly retryLimit: number;
  readonly payloadBytes: number;
  readonly failure: { message: string; stack?: string; failedAt?: string } | null;
  readonly deadLettered: boolean;
}

export interface JobListResponse {
  readonly items: readonly JobListItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly queues: readonly string[];
  readonly stateCounts: Readonly<Record<string, number>>;
  /**
   * Per-category counts under the current filter, minus the category and type
   * filters — so a chip shows what selecting it would yield. Includes an
   * `unclassified` key for events with no taxonomy entry.
   */
  readonly categoryCounts: Readonly<Record<string, number>>;
}

export interface JobFilters {
  state: string;
  queue: string;
  category: string;
  /** Exact event name (e.g. `smart.rotation.work`); narrower than category. */
  type: string;
  search: string;
  offset: number;
  limit: number;
}

export const DESKTOP_JOB_PAGE_SIZE = 50;
/** A phone page of 50 cards is a novel. Twenty fits a scan. */
export const MOBILE_JOB_PAGE_SIZE = 20;

export const DEFAULT_JOB_FILTERS: JobFilters = {
  state: '',
  queue: '',
  category: '',
  type: '',
  search: '',
  offset: 0,
  limit: DESKTOP_JOB_PAGE_SIZE,
};

function toQueryString(filters: JobFilters): string {
  const params = new URLSearchParams();

  if (filters.type) {
    params.set('type', filters.type);
  }

  if (filters.state) {
    params.set('state', filters.state);
  }

  if (filters.queue) {
    params.set('queue', filters.queue);
  }

  if (filters.category) {
    params.set('category', filters.category);
  }

  if (filters.search.trim()) {
    params.set('search', filters.search.trim());
  }

  params.set('limit', String(filters.limit));
  params.set('offset', String(filters.offset));

  return params.toString();
}

/**
 * The filtered job list.
 *
 * Filtering happens in SQL, not in the browser: the table is paged over
 * `pgboss.job`, which routinely holds tens of thousands of rows during an
 * import, so "fetch 25 and filter client-side" would be both wrong and slow.
 *
 * The search term is debounced because it fires per keystroke against a
 * partitioned table.
 */
/** The request a set of filters makes, which is also what its snapshot is keyed on. */
function listUrl(query: string): string {
  return `/api/jobs?${query}`;
}

export function useJobsList(filters: JobFilters, refreshIntervalMs = 15000) {
  const debouncedSearch = useDebounced(filters.search, 300);

  // Change the view immediately, but wait for typing to settle before scanning.
  return useJobsQuery<JobListResponse>(
    listUrl(toQueryString(filters)),
    refreshIntervalMs,
    debouncedSearch.trim() === filters.search.trim(),
  );
}
