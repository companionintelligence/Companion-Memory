import { useMemo } from 'react';

import { fetchJson, getApiBaseUrl, GlobalUID } from '@ci/common';

import { useAuth } from '@/hooks/useAuth';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useSessionAuth } from '@/hooks/useSessionAuth';

import type { TwinRequest } from './twin';
import { TwinDesk } from './TwinDesk';

export default function TwinPage() {
  const [{ subject }] = useAuth();
  const { user } = useCurrentUser();
  const { ready, authToken } = useSessionAuth();
  const server = getApiBaseUrl();
  const request = useMemo<TwinRequest>(
    () => (path, account, signal, init) => {
      if (!authToken || server !== getApiBaseUrl() || signal.aborted || (account && subject !== account)) {
        throw Error();
      }

      const headers: Record<string, string> = { Authorization: 'Bearer ' + authToken };
      if (account) {
        headers['X-Spatial-Account'] = account;
      }

      if (init?.body) {
        headers['Content-Type'] = 'application/json';
      }

      return fetchJson<unknown>('/api/v1/spatial/' + path, {
        ...init,
        signal,
        headers,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'same-origin',
        skipApiKey: true,
      });
    },
    [server, subject, authToken],
  );
  if (!ready || !subject || !authToken) {
    return <p>Open the Memory website and sign in to continue.</p>;
  }

  const accountLabel =
    user?.id === GlobalUID.encode('user', subject) ? user.email || user.name || subject : subject;

  return (
    <TwinDesk
      key={JSON.stringify([server, subject])}
      accountLabel={accountLabel}
      subject={subject}
      request={request}
    />
  );
}
