import { useState, useEffect, useCallback } from 'react';

import { apiFetch, apiKeyHeaders, fetchJson } from '@ci/common';

import { useSessionAuth } from '@/hooks/useSessionAuth';

import type { Thread } from './types';

/** How often the list is read again while a chat waits for its title. */
export const TITLE_POLL_MS = 3000;

/**
 * How long a chat waits for its title before the list stops asking. The title is a background job that can queue
 * behind other model work. The server retries it when the model's answer is unusable.
 */
export const TITLE_WAIT_MS = 120_000;

type ReturnType = [
  {
    threads: Thread[];
    loading: boolean;
    error: unknown;
  },
  {
    refetch: () => void;
    delete: (id: string) => void;
    /** Read the list now and again every {@link TITLE_POLL_MS} until the chat has a name or {@link TITLE_WAIT_MS} pass. */
    awaitTitle: (id: string) => void;
  },
];

export function useThreadListService(): ReturnType {
  const { ready, headers } = useSessionAuth();

  const [threads, setThreads] = useState<Thread[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown | null>(null);

  const fetchThreads = useCallback(async () => {
    if (!ready) {
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const data = await fetchJson<Thread[]>('/api/threads', {
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
      });

      setThreads(data ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [ready, headers]);

  const deleteThread = useCallback(
    async (id: string) => {
      const res = await apiFetch(`/api/threads/${id}`, {
        method: 'DELETE',
        headers: {
          ...apiKeyHeaders(),
          ...headers,
        },
      });

      if (!res.ok) {
        throw new Error(`Failed to delete thread ${id}`);
      }

      setThreads((prev) => prev.filter((t) => t.id !== id));
    },
    [headers],
  );

  useEffect(() => {
    void fetchThreads();
  }, [fetchThreads]);

  const busy = threads.some(
    (thread) => thread.generationStatus === 'queued' || thread.generationStatus === 'running',
  );

  // A new chat is named by a background job after its first reply. The list shows "Chat · <time>" until then.
  // The page used to read the list once when the reply ended and once 5 seconds later, so a title that came later
  // than that never showed until the next manual refresh.
  const [awaitingTitle, setAwaitingTitle] = useState<{ id: string; until: number } | null>(null);
  const titled = Boolean(
    awaitingTitle && threads.find((thread) => thread.id === awaitingTitle.id)?.name?.trim(),
  );

  const awaitTitle = useCallback(
    (id: string) => {
      setAwaitingTitle({ id, until: Date.now() + TITLE_WAIT_MS });
      void fetchThreads();
    },
    [fetchThreads],
  );

  useEffect(() => {
    // While a turn runs, the poll below already reads the list.
    if (!awaitingTitle || titled || busy) {
      return;
    }

    const timer = window.setInterval(() => {
      if (Date.now() > awaitingTitle.until) {
        setAwaitingTitle(null);

        return;
      }

      void fetchThreads();
    }, TITLE_POLL_MS);

    return () => window.clearInterval(timer);
  }, [awaitingTitle, titled, busy, fetchThreads]);

  useEffect(() => {
    if (!busy) {
      return;
    }

    const timer = window.setInterval(() => {
      void fetchThreads();
    }, 2000);

    return () => window.clearInterval(timer);
  }, [busy, fetchThreads]);

  return [
    {
      threads,
      loading,
      error,
    },
    {
      refetch: fetchThreads,
      delete: deleteThread,
      awaitTitle,
    },
  ];
}
