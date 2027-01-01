import { z } from 'zod';

import { visit, session, isUploadTime } from './visitImport';

const id = z.string().regex(/^[0-9a-f]{32}$/);
const version = z.number().int().positive();
const when = z.iso.datetime({ offset: true });
const ref = z.object({ visitId: id, revision: version, objectId: id });
const observed = z.object({
  label: z.string(),
  roomName: z.string(),
  observedAt: when,
  basis: z.enum(['capture', 'upload']),
  simulated: z.boolean().nullable(),
});
const observation = observed.extend({
  revision: version,
  aligned: z.boolean(),
  positionM: z.tuple([z.number(), z.number(), z.number()]).nullable(),
  accuracyM: z.number().nullable(),
});
const projection = z.object({
  title: z.string(),
  status: z.enum(['open', 'packed', 'done', 'preview']),
  dueAt: when.nullable(),
  observation: observation.nullable(),
});
const share = z.object({ recipientId: z.uuid(), expiresAt: when });
export const activities = z.object({
  items: z.array(
    projection.extend({
      status: z.enum(['open', 'packed', 'done']),
      id: z.uuid(),
      version,
      taskId: z.uuid().nullish(),
      owner: z.boolean(),
      source: ref.nullable(),
      sourceState: z.enum(['available', 'stale', 'unlinked']),
      simulated: z.boolean().nullable(),
      project: z.string().nullable(),
      repeatDays: version.nullable(),
      suggested: z.boolean(),
      sharedWith: z.array(share).optional(),
      expiresAt: when.optional(),
    }),
  ),
});
export const sources = z.object({ items: z.array(observed.extend(ref.shape)) });
export const receipt = ref.omit({ objectId: true });
export const preview = z.object({ observation });
export type Activity = z.infer<typeof activities>['items'][number];
export type Source = z.infer<typeof sources>['items'][number];
export type Reference = z.infer<typeof ref>;
export type Projection = z.infer<typeof projection>;
export type Viewer = 'Avatar' | 'Compass';
export type RequestActivity = (
  path: string,
  account: string,
  signal: AbortSignal,
  init?: RequestInit,
) => Promise<unknown>;
export function trustedOrigin(origin: string | undefined | null) {
  if (!origin) {
    return null;
  }

  try {
    const u = new URL(origin);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);

    return u.origin === origin && (u.protocol === 'https:' || (loopback && u.protocol === 'http:'))
      ? origin
      : null;
  } catch {
    return null;
  }
}

const endpoint = z.string().nullish().transform(trustedOrigin);
export const capabilities = session.extend({
  canActivities: z.literal(true),
  avatarOrigin: endpoint,
  compassOrigin: endpoint,
  scanOrigin: endpoint,
});
export type Capabilities = z.infer<typeof capabilities>;
export const single = z.strictObject({
  schema: z.literal('companion.activity.v1'),
  visit: visit.safeExtend({ simulated: z.boolean().nullable() }).refine((v) => {
    const o = v.objects[0];

    return (
      v.objects.length === 1 &&
      !!o?.confirmed &&
      o.earth === null &&
      o.evidenceId === null &&
      (v.aligned
        ? o.positionM !== null && o.accuracyM !== null
        : v.frameId === null && o.positionM === null && o.accuracyM === null)
    );
  }),
});
export type Single = z.infer<typeof single>['visit'];
export function incoming(v: Single) {
  const o = v.objects[0]!;

  return {
    label: o.label,
    roomName: v.roomName,
    revision: v.revision,
    observedAt: v.observedAt,
    basis: isUploadTime(v) ? ('upload' as const) : ('capture' as const),
    simulated: v.simulated,
    aligned: v.aligned,
    positionM: o.positionM,
    accuracyM: o.accuracyM,
  };
}

export function project(item: Projection) {
  // This schema deliberately strips identifiers, project, grants, source and any
  // future server-only fields, including nested fields on the observation.
  return { type: 'companion.activity.open.v1', activity: projection.parse(item) };
}

export function reference(item: Reference) {
  return ref.parse(item);
}

// The origin is administrator-configured. The public marker separately checks
// that it is serving a compatible build of the intended viewer.
export async function compatibleViewer(origin: string, viewer: Viewer, signal: AbortSignal) {
  if (!trustedOrigin(origin)) {
    return false;
  }

  const response = await fetch(origin + '/companion-activities.json', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
    return false;
  }

  const marker = await response.json();

  return marker?.app === (viewer === 'Avatar' ? 'ci-avatar-companion' : 'ci-compass') && marker.version === 1;
}

export const ready = 'companion.activity.ready.v1';
export type Intent = 'packed' | 'done' | 'compass';

// One new port per disclosure. A later navigation to another origin cannot
// inherit it. Never fall back to sending a fact to a WindowProxy or a URL.
export function openViewer(
  origin: string,
  viewer: Viewer,
  item: Projection,
  check: () => Promise<boolean>,
  finish: (intent?: Intent) => void,
) {
  if (!trustedOrigin(origin) || origin === location.origin) {
    throw Error();
  }

  const popup = window.open(
    origin + '/activity.html#activity?' + new URLSearchParams({ from: location.origin }),
    '_blank',
  );
  if (!popup) {
    throw Error();
  }

  const start = Date.now();
  const clock = performance.now();
  let port: MessagePort | undefined;
  let closed = false;
  let first = true;
  let timer: number;
  const active = () => !closed && Date.now() - start < 600000 && performance.now() - clock < 600000;
  const current = () => active() && !popup.closed;
  let leaseUntil = 0;
  let elapsedUntil = 0;

  // A mobile tab can be suspended while a viewer posts its last intent and
  // closes. Allow a queued confirmation request to drain on the original port.
  // Never send another payload, renew access or approve a write in this state.
  function unavailable() {
    if (!first && active() && popup?.closed) {
      timer = window.setTimeout(end, 500);
    } else {
      end();
    }
  }

  function end(intent?: Intent) {
    if (closed) {
      return;
    }

    closed = true;
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    port?.postMessage('companion.activity.close.v1');
    port?.close();
    finish(intent);
  }

  async function renew() {
    try {
      if (!current()) {
        return unavailable();
      }

      if (!(await check())) {
        return end();
      }

      if (!current()) {
        return unavailable();
      }

      leaseUntil = Date.now() + 15000;
      elapsedUntil = performance.now() + 15000;

      port?.postMessage(first ? project(item) : 'companion.activity.renew.v1');
      first = false;
      timer = window.setTimeout(renew, 5000);
    } catch {
      end();
    }
  }

  function receive(e: MessageEvent) {
    if (e.source !== popup || e.origin !== origin || e.ports.length !== 1 || e.data !== ready || !current()) {
      return;
    }

    window.removeEventListener('message', receive);
    clearTimeout(timer);
    port = e.ports[0]!;
    port.onmessageerror = () => end();
    port.onmessage = ({ data }) => {
      if (!active() || first || Date.now() >= leaseUntil || performance.now() >= elapsedUntil) {
        return end();
      }

      if (data === 'companion.activity.packed.v1') {
        return end('packed');
      }

      if (data === 'companion.activity.done.v1') {
        return end('done');
      }

      if (viewer === 'Avatar' && data === 'companion.activity.compass.v1') {
        return end('compass');
      }

      end();
    };

    void renew();
  }

  window.addEventListener('message', receive);
  timer = window.setTimeout(end, 60000);

  return () => end();
}
