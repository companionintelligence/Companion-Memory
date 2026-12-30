import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchJson } from '@ci/common';

import { readJobsSnapshot, writeJobsSnapshot } from './jobsSnapshots';
import { useJobsAuth } from './useJobsAuth';

interface Result<T> {
  url: string;
  data: T | null;
  error: string | null;
}

/** Show only results for the selected filters, including the first render after a change. */
export function useJobsQuery<T>(url: string, refreshIntervalMs: number, enabled = true) {
  const { ready, headers } = useJobsAuth();
  const [result, setResult] = useState<Result<T> | null>(null);
  const sequence = useRef(0);
  const pending = useRef(false);

  const refresh = useCallback(async () => {
    if (!ready || !enabled) {
      return;
    }

    const request = ++sequence.current;
    pending.current = true;
    try {
      const data = await fetchJson<T>(url, { headers });
      if (request !== sequence.current) {
        return;
      }

      if (data) {
        writeJobsSnapshot(url, data);
      }

      setResult({ url, data: data ?? null, error: null });
    } catch (err: unknown) {
      if (request === sequence.current) {
        const error = err instanceof Error ? err.message : String(err);
        const cached = readJobsSnapshot<T>(url)?.value ?? null;
        setResult((previous) => ({ url, data: previous?.url === url ? previous.data : cached, error }));
      }
    } finally {
      if (request === sequence.current) {
        pending.current = false;
      }
    }
  }, [ready, enabled, headers, url]);

  useEffect(() => {
    if (!ready || !enabled) {
      return;
    }

    void refresh();
    const handle =
      refreshIntervalMs > 0
        ? window.setInterval(() => {
            if (!pending.current && document.visibilityState !== 'hidden') {
              void refresh();
            }
          }, refreshIntervalMs)
        : undefined;

    return () => {
      // An old response must never replace the current table or poison a later revisit.
      ++sequence.current;
      pending.current = false;
      window.clearInterval(handle);
    };
  }, [ready, enabled, refresh, refreshIntervalMs]);

  const current = result?.url === url ? result : null;
  const data = current ? current.data : (readJobsSnapshot<T>(url)?.value ?? null);

  return { data, loading: !current && !data, error: current?.error ?? null, refresh } as const;
}
