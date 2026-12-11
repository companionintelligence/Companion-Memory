import { useCallback, useEffect, useState } from 'react';

import { fetchJson } from '@ci/common';

import { useAuth } from '@/hooks';

import { type Action } from './types';

const ACTION_NOT_FOUND = "This action isn't available. It may have been deleted.";

export function useActionService(id: string | null) {
  const [{ authToken }] = useAuth();

  const [data, setData] = useState<Action | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown | null>(null);

  const fetch = useCallback(async () => {
    if (id == null) {
      setData(null);
      setLoading(false);
      setError(null);
    } else {
      try {
        setLoading(true);
        setError(null);

        const data = await fetchJson<Action>(`/api/actions/${id}`, {
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
        });

        // The API answers an id it holds no action for (deleted, or someone
        // else's) with an empty 200. A link can name any id, so report that as
        // an error the window can show, not as an action with nothing in it.
        if (data == null) {
          throw new Error(ACTION_NOT_FOUND);
        }

        setData(data);
      } catch (err) {
        setError(err);
      } finally {
        setLoading(false);
      }
    }
  }, [authToken, id]);

  useEffect(() => {
    fetch();
  }, [id]);

  return [
    {
      data,
      loading,
      error,
    },
    {
      refetch: fetch,
    },
  ] as const;
}
