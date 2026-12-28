import { z } from 'zod';

import type { Comparison } from './comparisonEvidence';
import { visitFile, type Visit } from './visitImport';

export const destinations = {
  oscar: 'https://avatar.ci.computer/?visits',
  compass: 'https://xr.ci.computer/',
  atlas: 'https://atlas.ci.computer/',
} as const;
export type Viewer = keyof typeof destinations;
export type VisitRequest = (path: string, signal: AbortSignal, init?: RequestInit) => Promise<unknown>;
type Phase = 'opening' | 'active' | 'ended' | 'unavailable';

const permission = z.strictObject({
  grant: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  expiresAt: z.number().int().positive(),
  pair: visitFile,
});

export function localPair({ before, after }: Comparison) {
  const local = (v: Visit) => ({
    ...v,
    objects: v.objects.filter((o) => o.confirmed).map((o) => ({ ...o, earth: null, evidenceId: null })),
  });

  return visitFile.parse({ schema: 'companion.visits.v1', visits: [local(before), local(after)] });
}

// The receiver creates the channel so a navigation after the ready event
// cannot intercept a message intended for the previous document. No session
// credential, grant, geographic position, or photo reference crosses the port.
export function openVisitReview(
  viewer: Viewer,
  comparison: Comparison,
  load: VisitRequest,
  status: (phase: Phase) => void,
  selection: { objectId: string; record: 'a' | 'b' },
) {
  const { before, after } = comparison;
  const destination = new URL(destinations[viewer]);
  destination.hash = 'spatial-review?' + new URLSearchParams({ from: location.origin }).toString();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let popup: Window | null = null;
  let port: MessagePort | undefined;
  let grant: string | undefined;
  let expires = 0;
  let checking = false;
  let lastVerified = 0;
  let timer: number | undefined;
  let deadline: number | undefined;
  const post = (path: string, data: unknown, abort: AbortSignal) =>
    load(path, abort, { method: 'POST', body: JSON.stringify(data) });
  const revoke = (id: string) =>
    void post('review/close', { viewer, grant: id }, AbortSignal.timeout(6000)).catch(() => undefined);
  function close(phase: 'ended' | 'unavailable' = 'ended') {
    if (signal.aborted) {
      return;
    }

    lifetime.abort();
    window.clearInterval(timer);
    window.clearTimeout(deadline);
    port?.postMessage('companion.review.close.v1');
    port?.close();
    if (grant) {
      revoke(grant);
    }

    status(phase);
  }

  const stop = () => close();
  async function renew() {
    if (signal.aborted || !grant) {
      return;
    }

    if (popup?.closed || Date.now() >= expires || Date.now() - lastVerified >= 60000) {
      close();

      return;
    }

    if (checking) {
      return;
    }

    checking = true;
    try {
      const result = await post(
        'review/check',
        { grant, viewer },
        AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      );
      z.strictObject({ valid: z.literal(true) }).parse(result);
      if (Date.now() >= expires || Date.now() - lastVerified >= 60000) {
        throw new Error('Review expired');
      }

      if (!signal.aborted) {
        lastVerified = Date.now();
        port?.postMessage('companion.review.renew.v1');
      }
    } catch {
      close('unavailable');
    } finally {
      checking = false;
    }
  }

  async function start() {
    try {
      const reply = permission.parse(
        await post(
          'review',
          {
            before: before.visitId,
            after: after.visitId,
            beforeRevision: before.revision,
            afterRevision: after.revision,
            viewer,
          },
          AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        ),
      );
      if (signal.aborted) {
        revoke(reply.grant);

        return;
      }

      grant = reply.grant;
      expires = reply.expiresAt;
      const remaining = expires - Date.now();
      if (
        !popup ||
        popup.closed ||
        remaining <= 0 ||
        remaining > 660000 ||
        JSON.stringify(reply.pair) !== JSON.stringify(localPair(comparison))
      ) {
        throw new Error('Selection changed');
      }

      window.clearTimeout(deadline);
      deadline = window.setTimeout(stop, Math.min(remaining, 600000));
      lastVerified = Date.now();
      port!.postMessage({ type: 'companion.review.open.v1', pair: reply.pair, selection });
      status('active');
      timer = window.setInterval(() => void renew(), 20000);
      window.addEventListener('focus', () => void renew(), { signal });
    } catch {
      close('unavailable');
    }
  }

  function ready(event: MessageEvent) {
    if (
      signal.aborted ||
      !popup ||
      event.source !== popup ||
      event.origin !== destination.origin ||
      event.data !== 'companion.review.ready.v1' ||
      event.ports.length !== 1 ||
      port
    ) {
      return;
    }

    port = event.ports[0]!;
    port.onmessage = stop;
    port.onmessageerror = stop;
    void start();
  }

  status('opening');
  window.addEventListener('message', ready, { signal });
  window.addEventListener('pagehide', stop, { signal });
  deadline = window.setTimeout(() => close('unavailable'), 75000);
  try {
    popup = window.open(destination.href, '_blank');
  } catch {
    popup = null;
  }

  if (!popup) {
    close('unavailable');
  }

  return stop;
}
