import { useEffect, useState } from 'react';

import { fetchJson, getApiBaseUrl, GlobalUID } from '@ci/common';
import { z } from 'zod';

import { useAuth } from '@/hooks/useAuth';

const links = z.object({ taskIds: z.array(z.uuid()) });
const none = new Map<string, string>();

// Plan only needs to know which of its own tasks can be resumed. Do not load
// spatial observations, projects or grants into the Plan page or Apollo cache.
export function useActivityTasks() {
  const [{ subject, authToken, expired }] = useAuth();
  const server = getApiBaseUrl();
  const [loaded, setLoaded] = useState<{ subject: string; server: string; ids: Map<string, string> } | null>(
    null,
  );
  useEffect(() => {
    if (!subject || !authToken || expired) {
      return;
    }

    const controller = new AbortController();
    const read = async () => {
      if (document.hidden) {
        setLoaded(null);

        return;
      }

      try {
        const result = links.parse(
          await fetchJson<unknown>('/api/v1/spatial/activities/task-ids', {
            headers: { Authorization: 'Bearer ' + authToken, 'X-Spatial-Account': subject },
            signal: controller.signal,
            skipApiKey: true,
            credentials: 'same-origin',
            redirect: 'error',
            cache: 'no-store',
          }),
        );
        if (!controller.signal.aborted && !document.hidden && server === getApiBaseUrl()) {
          setLoaded({
            subject,
            server,
            ids: new Map(result.taskIds.map((id) => [GlobalUID.encode('task', id), id])),
          });
        }
      } catch {
        if (!controller.signal.aborted) {
          setLoaded(null);
        }
      }
    };

    void read();
    document.addEventListener('visibilitychange', read);

    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', read);
    };
  }, [authToken, expired, subject, server]);

  return authToken && !expired && loaded?.subject === subject && loaded?.server === server
    ? loaded.ids
    : none;
}
