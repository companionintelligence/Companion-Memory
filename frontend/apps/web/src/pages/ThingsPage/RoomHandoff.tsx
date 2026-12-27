import { useEffect, useRef, useState } from 'react';

import { fetchJson } from '@ci/common';
import { Button } from '@ci/shadcn';

import { fetchRoomAnswer } from './RoomQuestion';
import type { RoomReplay } from './roomReplay';

const destinations = [
  ['Avatar', import.meta.env.VITE_ROOM_AVATAR_ORIGIN],
  ['Compass', import.meta.env.VITE_ROOM_COMPASS_ORIGIN],
  ['Atlas', import.meta.env.VITE_ROOM_ATLAS_ORIGIN],
] as const;

function trusted(value: string | undefined): value is string {
  if (!value) {
    return false;
  }

  try {
    const url = new URL(value);

    return (
      value === url.origin &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

interface Props {
  replay: RoomReplay;
  earlier: string;
  later: string;
  headers: Record<string, string>;
}

// A short-lived, in-memory grant. The only page which can receive the
// comparison is the explicitly chosen app on its configured origin. The
// receiver creates the port so a navigation cannot inherit a pending reply.
export function RoomHandoff({ replay, earlier, later, headers }: Props) {
  const auth = useRef(headers);
  useEffect(() => {
    auth.current = headers;
  }, [headers]);
  const [active, setActive] = useState(false);
  const [message, setMessage] = useState('');
  const disconnect = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    setActive(false);
    setMessage('');
    const close = () => disconnect.current?.();
    window.addEventListener('pagehide', close);

    return () => {
      window.removeEventListener('pagehide', close);
      close();
    };
  }, [replay, earlier, later]);

  if (
    !destinations.some(([, origin]) => trusted(origin)) ||
    !window.isSecureContext ||
    window.top !== window
  ) {
    return null;
  }

  function open(name: string, origin: string) {
    disconnect.current?.();
    const url = new URL(origin);
    url.searchParams.set('memoryVisit', '1');
    if (name === 'Compass') {
      url.hash = 'room-replay';
    } else {
      url.searchParams.set('roomReplay', '1');
    }

    const popup = window.open(url.href, '_blank');
    if (!popup) {
      setMessage('Allow the viewer to open in a new tab or download the comparison.');

      return;
    }

    setMessage('Connecting to ' + name + '…');
    setActive(true);
    const controller = new AbortController();
    let port: MessagePort | undefined;
    let due = Date.now() + 30000;
    let checking = false;
    let next = 0;
    let delivered = false;
    let awaitingAck = false;

    function end(reason: string) {
      if (controller.signal.aborted) {
        return;
      }

      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('message', ready);
      port?.postMessage('close');
      port?.close();
      disconnect.current = undefined;
      setActive(false);
      setMessage(reason);
    }

    async function refresh() {
      if (!port || checking || controller.signal.aborted) {
        return;
      }

      checking = true;
      try {
        const params = new URLSearchParams({ earlier, later });
        const fresh = await fetchJson<RoomReplay>('/api/room-visits/compare?' + params, {
          headers: auth.current,
          signal: controller.signal,
          cache: 'no-store',
        });
        if (controller.signal.aborted) {
          return;
        }

        if (Date.now() >= due || JSON.stringify(fresh) !== JSON.stringify(replay)) {
          end('Access changed. Review the visits again.');

          return;
        }

        if (delivered) {
          port.postMessage('renew');
        } else {
          port.postMessage({ type: 'open', pair: fresh });
        }

        awaitingAck = true;
        due = Date.now() + 10000;
        next = Number.POSITIVE_INFINITY;
      } catch {
        end('Memory could not verify this comparison. Sharing ended.');
      } finally {
        checking = false;
      }
    }

    let asking = false;
    async function ask(data: { id: unknown; question: unknown; thingId?: unknown }) {
      const { id, question, thingId } = data;
      if (typeof id !== 'string' || !id || id.length > 128 || controller.signal.aborted) {
        return;
      }

      const unavailable = () => port?.postMessage({ type: 'unavailable', id });
      if (
        !delivered ||
        asking ||
        Date.now() >= due ||
        typeof question !== 'string' ||
        !question.trim() ||
        question.length > 300 ||
        (thingId !== undefined &&
          (typeof thingId !== 'string' ||
            ![...replay.earlier.objects, ...replay.later.objects].some((o) => o.thingId === thingId)))
      ) {
        unavailable();

        return;
      }

      asking = true;
      try {
        const { text, thingIds } = await fetchRoomAnswer(
          replay,
          earlier,
          later,
          auth.current,
          question,
          controller.signal,
          thingId,
        );
        if (!controller.signal.aborted && Date.now() < due) {
          port?.postMessage({ type: 'answer', id, text, thingIds });
        }
      } catch {
        if (!controller.signal.aborted) {
          unavailable();
        }
      } finally {
        asking = false;
      }
    }

    function ready(event: MessageEvent) {
      if (
        port ||
        event.source !== popup ||
        event.origin !== origin ||
        event.data !== 'companion.room-ready/1' ||
        event.ports.length !== 1
      ) {
        return;
      }

      window.removeEventListener('message', ready);
      port = event.ports[0]!;
      port.onmessage = ({ data }) => {
        if (data?.type === 'ask') {
          void ask(data);

          return;
        }

        if (controller.signal.aborted || data !== 'accepted' || !awaitingAck || Date.now() >= due) {
          end('Sharing ended.');

          return;
        }

        awaitingAck = false;
        delivered = true;
        setMessage('Sharing this comparison with ' + name + '. Keep Memory open.');
        due = Date.now() + 45000;
        next = Date.now() + 15000;
      };

      port.onmessageerror = () => end('Sharing ended.');
      void refresh();
    }

    const timer = window.setInterval(() => {
      if (popup.closed || Date.now() >= due) {
        end(delivered ? 'Sharing ended.' : 'Could not connect. Download the file to open it manually.');
      } else if (Date.now() >= next) {
        void refresh();
      }
    }, 1000);
    disconnect.current = () => end('Sharing ended.');
    window.addEventListener('message', ready);
  }

  return (
    <section className="space-y-2 rounded-xl border p-3 text-sm">
      <p>
        Share both visits with one trusted viewer, including object positions
        {replay.earlier.origin && ' and precise location'}. The viewer can ask Memory’s AI about these visits.
        Closing Memory ends the connection.
      </p>
      <div className="flex flex-wrap gap-2">
        {active ? (
          <Button type="button" onClick={() => disconnect.current?.()}>
            End sharing
          </Button>
        ) : (
          destinations.map(
            ([name, origin]) =>
              trusted(origin) && (
                <Button key={name} type="button" variant="outline" onClick={() => open(name, origin)}>
                  Open in {name} · {new URL(origin).host}
                </Button>
              ),
          )
        )}
      </div>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
