import { useLayoutEffect, useRef, useState } from 'react';

import { Button, Card } from '@ci/shadcn';

import { useAuth } from '@/hooks/useAuth';
import { useCurrentUser } from '@/hooks/useCurrentUser';

const homes = 'https://homes.ci.computer';
const lifetime = 8 * 60 * 60 * 1000;
const notices = {
  waiting: 'Waiting for the village tab…',
  ready: '',
  approving: 'Asking Memory for permission…',
  sending: 'Waiting for the village to confirm…',
  connected: 'Connected. You can return to Lantern Quay.',
  cancelled: 'Request cancelled. You can close this window.',
  denied: 'Your Memory session changed. Sign in again and reconnect from the village.',
  unavailable: 'Memory could not approve this request. Check your connection and try again.',
  missing: 'Start the connection in the village. Keep the village tab open while you approve.',
} as const;
type Step = keyof typeof notices;
type Connection = { allow: (jwt: string) => Promise<void>; cancel: () => void };

// Only short-lived game grants travel through the private port. Keep both the session
// credential and the grant out of URLs and window messages. Only the approved
// Homes tab may retain its game grant in sessionStorage to resume on reload.
const request = {
  method: 'POST',
  mode: 'same-origin',
  cache: 'no-store',
  redirect: 'error',
  referrerPolicy: 'no-referrer',
} satisfies RequestInit;

function revoke(token: string) {
  void fetch('/api/lantern-quay/revoke', {
    ...request,
    headers: { Authorization: 'Quay ' + token },
    credentials: 'omit',
    keepalive: true,
  }).catch(() => {
    // Best effort during page exit. The server also checks expiry and session revocation.
  });
}

function listen(owner: string, show: (step: Step) => void) {
  const opener = window.opener as Window | null;
  let closed = false;
  let busy = false;
  let channel: MessagePort | undefined;
  let unconfirmed: string | undefined;
  const present = () => opener && window.opener === opener && !opener.closed;
  let timer: number;

  function finish(step: Step) {
    if (closed) {
      return;
    }

    closed = true;
    window.clearTimeout(timer);
    window.removeEventListener('message', receive);
    window.removeEventListener('pagehide', abandon);
    if (unconfirmed) {
      revoke(unconfirmed);
    }

    if (step !== 'connected') {
      channel?.postMessage({ type: 'ci.quay.cancel.v1' });
    }

    channel?.close();
    show(step);
    if ((step === 'connected' || step === 'cancelled') && present()) {
      window.close();
    }
  }

  function abandon() {
    finish('missing');
  }

  function receive(event: MessageEvent) {
    if (
      !present() ||
      event.origin !== homes ||
      event.source !== opener ||
      event.data !== 'ci.quay.connect.v1' ||
      event.ports.length !== 1
    ) {
      return;
    }

    window.removeEventListener('message', receive);
    window.clearTimeout(timer);
    channel = event.ports[0]!;
    channel.onmessage = ({ data }) => {
      if (unconfirmed && data === 'ci.quay.received.v1') {
        unconfirmed = undefined;
        finish('connected');
      }
    };

    show('ready');
  }

  async function allow(jwt: string) {
    if (busy || closed || !channel) {
      return;
    }

    if (!present()) {
      return abandon();
    }

    busy = true;
    show('approving');
    try {
      // Always use the same website where the person approved. No device key fallback.
      const response = await fetch('/api/lantern-quay/approve', {
        ...request,
        headers: { Authorization: 'Bearer ' + jwt, 'X-Spatial-Account': owner },
        credentials: 'same-origin',
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 401 || response.status === 403) {
        return finish('denied');
      }

      if (!response.ok) {
        throw Error();
      }

      const { token, expiresAt } = (await response.json()) as { token: string; expiresAt: number };
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
        throw Error();
      }

      // A cancellation or account change can arrive while approval is in flight.
      if (
        closed ||
        !present() ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now() ||
        expiresAt > Date.now() + lifetime + 60000
      ) {
        revoke(token);

        return abandon();
      }

      unconfirmed = token;
      channel.postMessage({ type: 'ci.quay.granted.v1', token, expiresAt });
      show('sending');
      timer = window.setTimeout(abandon, 15000);
    } catch {
      if (unconfirmed) {
        return abandon();
      }

      if (!closed) {
        busy = false;
        show('unavailable');
      }
    }
  }

  if (opener && present() && window.top === window) {
    show('waiting');
    window.addEventListener('message', receive);
    window.addEventListener('pagehide', abandon);
    timer = window.setTimeout(abandon, 12000);
    // Strict Mode can remount this effect before the opener receives its first message.
    queueMicrotask(() => {
      if (!closed && present()) {
        opener.postMessage('ci.quay.ready.v1', homes);
      }
    });
  } else {
    abandon();
  }

  return { allow, cancel: () => finish('cancelled'), abandon };
}

export default function LanternQuayPage() {
  const [{ authenticated, authToken, subject, expired }] = useAuth();
  const { user } = useCurrentUser();
  // UserType.toType wraps me.id in GlobalUID.encode('user', uuid). The JWT
  // and X-Spatial-Account use the raw subject. Compare the exact typed ID.
  const owner =
    authenticated && authToken && !expired && subject && user?.id === btoa('user:' + subject)
      ? subject
      : null;
  const [step, setStep] = useState<Step>('waiting');
  const connection = useRef<Connection | null>(null);

  useLayoutEffect(() => {
    if (!owner) {
      return;
    }

    const current = listen(owner, setStep);
    connection.current = current;

    return () => {
      connection.current = null;
      current.abandon();
    };
  }, [owner]);

  const state = owner ? step : 'denied';
  const allow = state === 'ready' || state === 'unavailable';
  const pending = allow || state === 'approving' || state === 'sending';

  return (
    <main className="mx-auto w-full max-w-md">
      <Card>
        <Card.Header>
          <Card.Description>Companion Memory</Card.Description>
          <h1 className="text-2xl font-semibold tracking-tight">
            {pending ? 'Let Lantern Quay save your story?' : 'Lantern Quay'}
          </h1>
        </Card.Header>
        <Card.Content className="space-y-4 text-sm leading-relaxed">
          {pending && (
            <>
              <p>
                <strong>homes.ci.computer</strong> can read, update and erase your Lantern Quay save for{' '}
                <strong className="break-all">{user?.email || user?.name}</strong>.
              </p>
              <p>
                This includes private notes and recent conversations with all six residents, your choices,
                relationships and story progress. Other Memory records stay private.
              </p>
              <p className="text-muted-foreground">
                Access lasts up to eight hours. Approve each device separately with this same account to
                continue your story. Live AI is a separate choice in the village.
              </p>
            </>
          )}
          <p role="status">{notices[state]}</p>
          {pending && (
            <div className="flex flex-col gap-2">
              <Button
                type="button"
                className="min-h-11"
                disabled={!allow}
                onClick={() => {
                  if (authToken) {
                    void connection.current?.allow(authToken);
                  }
                }}
              >
                Allow Lantern Quay
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => connection.current?.cancel()}
              >
                Cancel
              </Button>
            </div>
          )}
          {(state === 'missing' || state === 'denied') && (
            <a
              className="inline-block underline underline-offset-4"
              href={homes + '/tour?harbour=village'}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open Lantern Quay
            </a>
          )}
        </Card.Content>
      </Card>
    </main>
  );
}
