import { FetchJsonError } from '@ci/common';
import { z } from 'zod';

import type { Comparison } from './comparisonEvidence';
import { visitFile, type Visit } from './visitImport';

export const destinations = {
  scan: 'https://scan.ci.computer/editor',
  compass: 'https://xr.ci.computer/',
  atlas: 'https://atlas.ci.computer/',
} as const;
export type Viewer = keyof typeof destinations;
export type VisitRequest = (path: string, signal: AbortSignal, init?: RequestInit) => Promise<unknown>;
type Phase = 'opening' | 'active' | 'ended' | 'unavailable';

const guide = z.enum(['oscar', 'june', 'iris']);
export type Guide = z.infer<typeof guide>;
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]|\p{Cs}/u.test(value));
// z.uuid() also admits nil and max UUIDs that the storage and guide contracts reject.
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
const turn = z.strictObject({
  id: uuid,
  guide,
  question: text(500),
  answer: text(2000),
  objectId: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .nullable(),
  record: z.enum(['a', 'b']),
});
const version = z.int().nonnegative().max(2147483647);
// Room-local geometry only. No file names, photos, map positions or extra attributes.
const metres = z.number().min(-500).max(500);
const edge = z.tuple([metres, metres, metres, metres]);
const floorPlan = z.strictObject({
  frameId: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  outlines: z
    .array(
      z
        .array(z.tuple([metres, metres]))
        .min(3)
        .max(128),
    )
    .min(1)
    .max(12),
  walls: z.array(edge).max(256),
  openings: z.array(edge).max(128),
});
const plans = z.tuple([floorPlan, floorPlan]);
// The bridge only accepts bounded metric geometry, never asset URLs or model attachments.
const roomCoord = z.number().min(-100).max(100);
const floorPoint = z.tuple([roomCoord, roomCoord]);
const roomMesh = z
  .strictObject({
    origin: z.enum(['headset', 'import']),
    source: z.enum(['mesh', 'planes', 'depth']),
    xyz: z.array(z.int().min(-100000).max(100000)).min(9).max(60000),
    indices: z.array(z.int().nonnegative().lt(20000)).min(3).max(90000),
  })
  .refine(
    (m) =>
      m.xyz.length % 3 === 0 && m.indices.length % 3 === 0 && m.indices.every((i) => 3 * i < m.xyz.length),
  );
const roomState = z
  .strictObject({
    marks: z.tuple([floorPoint, floorPoint, floorPoint]).nullable(),
    position: floorPoint.nullable(),
    mesh: roomMesh.nullable(),
  })
  .refine((r) => !!r.marks || (!r.position && !!r.mesh))
  .nullable();
const roomResponse = z.strictObject({ version, scope: uuid, room: roomState });
// Proposed layouts live in a visit's plan frame. Keep their scope, version and history
// independent of both the measured room and observations. Only bounded values cross the port.
const dimension = z.number().min(0.05).max(6);
const itemFields = z.strictObject({
  id: uuid,
  observedId: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  kind: z.enum(['dishwasher', 'fridge', 'oven', 'cabinet', 'island', 'table', 'chair', 'counter']),
  x: metres,
  z: metres,
  width: dimension,
  depth: dimension,
  height: dimension,
  rotation: z.literal([0, 90, 180, 270]),
  projection: z.number().min(0).max(3),
  open: z.boolean(),
});
const item = itemFields.refine((i) => !i.open || i.projection > 0);
const designText = (limit: number) =>
  z
    .string()
    .max(limit)
    .refine((s) => s === s.trim() && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(s));
const name = designText(48).min(1);
const door = z
  .object({
    opening: z.number().int().min(0).max(127),
    hinge: z.enum(['start', 'end']),
    side: z.enum(['left', 'right', 'slide']),
    travel: z.number().finite().min(1).max(180),
    width: z.number().finite().min(0.1).max(6),
    height: z.number().finite().min(0.1).max(6),
    source: z.enum(['plan', 'tape']),
  })
  .strict();
const doors = z
  .array(door)
  .max(12)
  .refine((values) => new Set(values.map((d) => d.opening)).size === values.length);
const uniqueObservations = (items: Array<{ observedId?: string }>) => {
  const ids = items.flatMap((i) => (i.observedId ? [i.observedId] : []));

  return new Set(ids).size === ids.length;
};

const previewSchema = z.strictObject({
  record: z.enum(['a', 'b']),
  visitId: z.string().regex(/^[a-f0-9]{32}$/),
  revision: version.positive(),
  frameId: z.string().regex(/^[a-f0-9]{32}$/),
  version: version.positive(),
  plan: floorPlan,
  items: z
    .array(itemFields.omit({ id: true }).refine((i) => !i.open || i.projection > 0))
    .max(24)
    .refine(uniqueObservations),
  doors,
});
const permission = z.strictObject({
  grant: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  expiresAt: z.number().int().positive(),
  pair: visitFile,
  preview: previewSchema.optional(),
});
const layout = z.strictObject({
  doors: doors.optional(),
  name,
  items: z
    .array(item)
    .max(24)
    .refine(uniqueObservations)
    .refine((items) => new Set(items.map((i) => i.id.toLowerCase())).size === items.length),
});
const decision = z.enum(['draft', 'preferred']);
const note = designText(300);
const registration = z.strictObject({
  marks: z.tuple([floorPoint, floorPoint, floorPoint]).refine(([a, b, c]) => {
    const [u, v] = [b[0] - a[0], b[1] - a[1]];
    const [x, y] = [c[0] - a[0], c[1] - a[1]];
    const sides = [Math.hypot(u, v), Math.hypot(x, y), Math.hypot(x - u, y - v)];

    return Math.min(...sides) >= 0.75 && Math.abs(u * y - v * x) / Math.max(...sides) >= 0.45;
  }),
  position: floorPoint.nullable(),
});
const designValue = z
  .strictObject({
    layouts: z.array(layout).min(1).max(3),
    selected: z.int().nonnegative(),
    decision,
    note,
    aisle: z.number().min(0.05).max(10).nullable(),
    tolerance: z.number().min(0).max(1),
    registration: registration.nullable().optional(),
  })
  .refine((d) => d.selected < d.layouts.length)
  .nullable();
function matchesEdit(saved: z.infer<typeof designValue>, edit: z.infer<typeof designValue>) {
  // Omission leaves a prior registration intact. Null clears it and the
  // server omits the field on readback. Compare every explicitly sent point.
  if (!edit || !saved) {
    return edit === saved;
  }

  return (
    JSON.stringify({ ...edit, registration: edit.registration ?? undefined }) ===
    JSON.stringify({
      ...saved,
      registration: edit.registration === undefined ? undefined : saved.registration,
    })
  );
}

const designResponse = z
  .strictObject({
    scope: uuid,
    version,
    design: designValue,
    history: z.array(z.strictObject({ version: version.positive(), name, decision, note })).max(12),
  })
  .refine(({ version: current, design, history }) => {
    if (design === null) {
      return history.length === 0;
    }

    const latest = history.at(-1);

    return (
      latest?.version === current &&
      latest.name === design.layouts[design.selected]?.name &&
      latest.decision === design.decision &&
      latest.note === design.note &&
      history.every((entry, index) => entry.version === current - history.length + index + 1)
    );
  });

const recordKey = z.enum(['a', 'b']);
const envelope = { type: z.literal('companion.dialogue.request.v1'), id: uuid };
const dialogueRequest = z.discriminatedUnion('action', [
  z.strictObject({ ...envelope, action: z.literal('read') }),
  z.strictObject({ ...envelope, action: z.literal('design-read'), record: recordKey }),
  z.strictObject({
    ...envelope,
    action: z.literal('design-save'),
    record: recordKey,
    scope: uuid,
    version,
    design: designValue,
  }),
  z.strictObject({ ...envelope, action: z.literal('room-read'), record: recordKey }),
  z.strictObject({
    ...envelope,
    action: z.literal('room-save'),
    record: recordKey,
    version,
    room: roomState,
  }),
  z.strictObject({ ...envelope, action: z.literal('append'), version, turn }),
  z.strictObject({ ...envelope, action: z.literal('clear'), version }),
  z.strictObject({ ...envelope, action: z.literal('plans'), version, plans: plans.nullable() }),
]);
const dialogueState = z
  .strictObject({ version, turns: z.array(turn).max(24), plans: plans.optional() })
  .refine(({ turns }) => new Set(turns.map((t) => t.id)).size === turns.length);

const leaseMs = 60000;
const checkBackoffMs = [1000, 2000];
const renewed = z.strictObject({ valid: z.literal(true) });

// A check is read-only. Never replay a grant or a conversation write.
function transientCheckError(error: unknown, timeout: AbortSignal) {
  if (error instanceof FetchJsonError) {
    return [500, 502, 503, 504].includes(error.status);
  }

  return (
    error instanceof TypeError ||
    (error instanceof DOMException &&
      (error.name === 'TimeoutError' ||
        error.name === 'NetworkError' ||
        (timeout.aborted && error.name === 'AbortError')))
  );
}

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
  app: Viewer,
  comparison: Comparison,
  load: VisitRequest,
  status: (phase: Phase) => void,
  selection: { objectId: string; record: 'a' | 'b' },
  startWith?: Guide,
  allowRoom = false,
  allowDesign = false,
  allowPreview = false,
) {
  const { before, after } = comparison;
  const sameFrames = (values: z.infer<typeof plans>) =>
    values.every(({ frameId }, index) => {
      const visit = index === 0 ? before : after;

      return frameId === undefined || (visit.aligned && visit.frameId === frameId);
    });
  const pairKey = {
    before: before.visitId,
    after: after.visitId,
    beforeRevision: before.revision,
    afterRevision: after.revision,
  };
  // The existing API uses "oscar" for all guide grants. It never selects
  // the receiving origin. Only the Scan editor can open a conversation.
  const viewer = app === 'scan' ? 'oscar' : app;
  const dialogue = app === 'scan' && startWith ? { guide: startWith } : undefined;
  const room = !!dialogue && allowRoom;
  const design = !!dialogue && allowDesign;
  const permissions = { ...(room && { room: true }), ...(design && { design: true }) };
  const preview = app === 'compass' && allowPreview ? selection.record : undefined;
  const destination = new URL(destinations[app]);
  if (dialogue) {
    destination.searchParams.set('voiceReview', '1');
    if (room) {
      destination.searchParams.set('roomReview', '1');
    }

    if (design) {
      destination.searchParams.set('designReview', '1');
    }
  }

  destination.hash = 'spatial-review?' + new URLSearchParams({ from: location.origin }).toString();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const launchDeadline = Date.now() + 75000;
  let popup: Window | null = null;
  let port: MessagePort | undefined;
  let grant: string | undefined;
  let expires = 0;
  let checking = false;
  let lastVerified = 0;
  let timer: number | undefined;
  let deadline: number | undefined;
  let retry: number | undefined;
  let failures = 0;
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
    window.clearTimeout(retry);
    port?.postMessage('companion.review.close.v1');
    port?.close();
    if (grant) {
      revoke(grant);
    }

    status(phase);
  }

  const stop = () => close();
  const expired = () => popup?.closed || Date.now() >= expires || Date.now() - lastVerified >= leaseMs;

  function verified() {
    failures = 0;
    lastVerified = Date.now();
    window.clearTimeout(deadline);
    deadline = window.setTimeout(stop, Math.min(expires - lastVerified, leaseMs));
  }

  // Only an explicitly authorized Scan port can ask Memory for this thread.
  // The viewer supplies neither endpoint paths nor visit, account or grant IDs.
  const pending = new Set<string>();
  async function receive({ data }: MessageEvent<unknown>) {
    if (!dialogue || !grant || signal.aborted || expired()) {
      return close();
    }

    const request = dialogueRequest.safeParse(data);
    if (!request.success || pending.has(request.data.id) || pending.size >= 4) {
      return close();
    }

    const input = request.data;
    const forRoom = input.action === 'room-read' || input.action === 'room-save';
    const forDesign = input.action === 'design-read' || input.action === 'design-save';
    if (
      (input.action === 'plans' && input.plans && !sameFrames(input.plans)) ||
      (forRoom && !room) ||
      (forDesign && !design) ||
      (input.action === 'design-save' && input.design?.registration !== undefined && !room)
    ) {
      return close();
    }

    const permitted = ({ objectId }: z.infer<typeof turn>) =>
      objectId === null ||
      [before, after].some((v) => v.objects.some((o) => o.confirmed && o.objectId === objectId));
    if (input.action === 'append' && !permitted(input.turn)) {
      return close();
    }

    const response = { type: 'companion.dialogue.response.v1', id: input.id };
    pending.add(input.id);
    try {
      const result = await post(
        'dialogue/' + input.action,
        {
          ...pairKey,
          grant,
          ...('version' in input && { version: input.version }),
          ...((forRoom || forDesign) && { record: input.record }),
          ...(input.action === 'design-save' && { scope: input.scope, design: input.design }),
          ...(input.action === 'room-save' && { room: input.room }),
          ...(input.action === 'append' && { turn: input.turn }),
          ...(input.action === 'plans' && { plans: input.plans }),
        },
        AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      );
      if (forDesign) {
        const saved = designResponse.safeParse(result);
        if (
          signal.aborted ||
          expired() ||
          !saved.success ||
          saved.data.design?.registration === null ||
          (!room && saved.data.design?.registration !== undefined) ||
          (input.action === 'design-save' &&
            (saved.data.scope !== input.scope ||
              saved.data.version !== input.version + 1 ||
              !matchesEdit(saved.data.design, input.design)))
        ) {
          return close('unavailable');
        }

        port?.postMessage({ ...response, state: saved.data });

        return;
      }

      if (forRoom) {
        const saved = roomResponse.safeParse(result);
        if (signal.aborted || expired() || !saved.success) {
          return close('unavailable');
        }

        port?.postMessage({ ...response, state: saved.data });

        return;
      }

      const state = dialogueState.safeParse(result);
      if (
        signal.aborted ||
        expired() ||
        !state.success ||
        (state.data.plans && !sameFrames(state.data.plans)) ||
        !state.data.turns.every(permitted)
      ) {
        return close('unavailable');
      }

      port?.postMessage({ ...response, state: state.data });
    } catch (error) {
      if (
        signal.aborted ||
        expired() ||
        (error instanceof FetchJsonError && [401, 403, 404].includes(error.status))
      ) {
        return close('unavailable');
      }

      // A conflict requires a fresh read. Never overwrite a newer turn or
      // reveal an API error body to another origin.
      port?.postMessage({ ...response, error: true });
    } finally {
      pending.delete(input.id);
    }
  }

  async function renew() {
    if (signal.aborted || !grant) {
      return;
    }

    if (expired()) {
      close();

      return;
    }

    if (checking || retry !== undefined) {
      return;
    }

    checking = true;
    const timeout = AbortSignal.timeout(12000);
    let result: unknown;
    try {
      result = await post('review/check', { grant, viewer }, AbortSignal.any([signal, timeout]));
    } catch (error) {
      // Hold the existing deadline through network jitter. A denied or invalid
      // check, navigation, or an expired lease must always end access.
      const delay = checkBackoffMs[failures];
      if (signal.aborted || expired() || delay === undefined || !transientCheckError(error, timeout)) {
        return close('unavailable');
      }

      failures++;
      retry = window.setTimeout(() => {
        retry = undefined;
        void renew();
      }, delay);

      return;
    } finally {
      checking = false;
    }

    if (signal.aborted || expired() || !renewed.safeParse(result).success) {
      return close('unavailable');
    }

    try {
      verified();
      port?.postMessage('companion.review.renew.v1');
    } catch {
      close('unavailable');
    }
  }

  async function start() {
    try {
      const reply = permission.parse(
        await post(
          'review',
          {
            ...pairKey,
            viewer,
            ...(dialogue && { dialogue: true }),
            ...permissions,
            ...(preview && { preview }),
          },
          AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        ),
      );
      if (signal.aborted) {
        revoke(reply.grant);

        return;
      }

      grant = reply.grant;
      const visit = selection.record === 'a' ? before : after;
      if (
        reply.preview?.record !== preview ||
        (reply.preview &&
          (!visit.aligned ||
            visit.frameId !== reply.preview.frameId ||
            visit.frameId !== reply.preview.plan.frameId ||
            visit.revision !== reply.preview.revision ||
            visit.visitId !== reply.preview.visitId))
      ) {
        throw new Error('The proposed layout changed.');
      }

      expires = reply.expiresAt;
      const remaining = expires - Date.now();
      if (
        !popup ||
        popup.closed ||
        Date.now() >= launchDeadline ||
        remaining <= 0 ||
        remaining > 660000 ||
        JSON.stringify(reply.pair) !== JSON.stringify(localPair(comparison))
      ) {
        throw new Error('Selection changed');
      }

      expires = Math.min(expires, Date.now() + 600000);
      verified();
      if (dialogue) {
        port!.onmessage = (event) => void receive(event);
      }

      port!.postMessage({
        type: 'companion.review.open.v1',
        pair: reply.pair,
        ...(reply.preview && { preview: reply.preview }),
        selection,
        ...(dialogue && { dialogue: { ...dialogue, ...permissions } }),
      });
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

    if (Date.now() >= launchDeadline) {
      return close('unavailable');
    }

    port = event.ports[0]!;
    port.onmessage = stop;
    port.onmessageerror = stop;
    void start();
  }

  status('opening');
  window.addEventListener('message', ready, { signal });
  window.addEventListener('pagehide', stop, { signal });
  deadline = window.setTimeout(() => close('unavailable'), launchDeadline - Date.now());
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
