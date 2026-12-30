import { useEffect, useState } from 'react';

import { fetchJson } from '@ci/common';

import { useAuth } from '@/hooks';

export interface AccountCoverage {
  connectionId: string;
  total: number;
  downloads?: { files: number; bytes: number | null; failed: number; stagedBytes: number } | null;
  imports: { total: number; completed: number; partial: number; failed: number; cancelled: number };
  records: { kind: string; count: number }[];
  lastSyncedAt: string | null;
  lastFailureAt: string | null;
  syncing: boolean;
  deferred?: number;
  failedEndpoints: string[];
}

interface Snapshot {
  key: string;
  rows: Map<string, AccountCoverage> | null;
}

// One aggregate request for the whole list. Authentication is shared with the
// import API, including native clients where fetchJson supplies an API key.
export function useConnectionCoverage(key: string) {
  const [{ authenticated, authToken }] = useAuth();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [refresh, setRefresh] = useState(0);
  const [updating, setUpdating] = useState(false);

  useEffect(() => {
    if (!authenticated || !key) {
      setSnapshot(undefined);
      setUpdating(false);

      return;
    }

    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;

    async function read() {
      if (document.visibilityState !== 'hidden') {
        setUpdating(true);
        try {
          const result = await fetchJson<{ accounts: AccountCoverage[] }>('/api/connections/coverage', {
            headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
            timeout: 12000,
            cache: 'no-store',
          });

          if (!disposed) {
            const rows = result?.accounts.map((account) => [account.connectionId, account] as const);
            setSnapshot({ key, rows: rows ? new Map(rows) : null });
          }
        } catch {
          // A missing endpoint on an older appliance cannot prove an empty collection.
          if (!disposed) {
            setSnapshot({ key, rows: null });
          }
        } finally {
          if (!disposed) {
            setUpdating(false);
          }
        }
      }

      if (!disposed) {
        timer = setTimeout(() => void read(), 60000);
      }
    }

    void read();

    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [authToken, authenticated, key, refresh]);

  return {
    rows: authenticated && snapshot?.key === key ? snapshot.rows : undefined,
    updating,
    reload: () => setRefresh((value) => value + 1),
  };
}
