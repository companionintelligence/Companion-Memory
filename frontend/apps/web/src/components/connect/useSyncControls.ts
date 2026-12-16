import { useEffect, useState } from 'react';

import { useApolloClient } from '@apollo/client/react';
import { fetchJson } from '@ci/common';

import { useAuth } from '@/hooks';

export interface PausedAccount {
  id: string;
  name: string | null;
  accountLabel: string | null;
  providerId: string;
  providerName: string;
  pausedAt: string;
  activeEndpoints: string[];
  canResume: boolean;
}

interface Controls {
  paused: PausedAccount[];
  pausable: string[];
}

export function useSyncControls() {
  const [{ authenticated, authToken, subject }] = useAuth();
  const client = useApolloClient();
  const [version, setVersion] = useState(0);
  const [snapshot, setSnapshot] = useState<{ subject: string | null; data: Controls | null }>();
  const refresh = () => setVersion((v) => v + 1);

  useEffect(() => {
    if (!authenticated) {
      setSnapshot(undefined);

      return;
    }

    let disposed = false;
    const read = async () => {
      try {
        const data = await fetchJson<Controls>('/api/connections/sync-controls', {
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
          timeout: 12000,
          cache: 'no-store',
        });
        if (!disposed) {
          setSnapshot({ subject, data: data ?? null });
        }
      } catch {
        if (!disposed) {
          setSnapshot({ subject, data: null });
        }
      }
    };

    void read();

    return () => {
      disposed = true;
    };
  }, [authenticated, authToken, subject, version]);

  async function change(id: string, pause: boolean) {
    try {
      const result = await fetchJson<{ id: string; paused: boolean }>(
        '/api/connections/' + encodeURIComponent(id) + (pause ? '/pause' : '/resume'),
        {
          method: 'POST',
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
          timeout: 12000,
        },
      );
      if (!result || result.id !== id || result.paused !== pause) {
        throw new Error('Unconfirmed sync change');
      }
    } finally {
      refresh();
      await client
        .refetchQueries({ include: ['GetConnections', 'GetConnectionsForOnboarding'] })
        .catch(() => undefined);
    }
  }

  const data = authenticated && snapshot?.subject === subject ? snapshot?.data : undefined;

  return {
    paused: data?.paused ?? [],
    pausable: data?.pausable ?? [],
    unavailable: data === null,
    refresh,
    change,
  };
}

export type SyncControls = ReturnType<typeof useSyncControls>;
