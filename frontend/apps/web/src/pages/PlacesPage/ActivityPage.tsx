import { useMemo } from 'react';

import { fetchJson, getApiBaseUrl, GlobalUID } from '@ci/common';
import { useLocation } from 'react-router-dom';

import { useAuth } from '@/hooks/useAuth';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useSessionAuth } from '@/hooks/useSessionAuth';

import type { RequestActivity } from './activity';
import { ActivityDesk } from './ActivityDesk';
import { TwinDesk } from './TwinDesk';

export default function ActivityPage() {
  const [{ subject }] = useAuth();
  const { user } = useCurrentUser();
  const { ready, authToken } = useSessionAuth();
  const server = getApiBaseUrl();
  const { state, hash } = useLocation();
  const task = typeof state?.activityTask === 'string' ? state.activityTask : null;
  const request = useMemo<RequestActivity>(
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
  if (hash === '#twins') {
    return (
      <TwinDesk
        key={JSON.stringify([server, subject])}
        accountLabel={accountLabel}
        subject={subject}
        request={request}
      />
    );
  }

  return (
    <ActivityDesk
      key={JSON.stringify([server, subject, task])}
      accountLabel={accountLabel}
      initialTask={task}
      subject={subject}
      request={request}
    />
  );
}
