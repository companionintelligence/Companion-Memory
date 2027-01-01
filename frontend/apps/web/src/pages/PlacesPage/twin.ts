import { z } from 'zod';

export type TwinRequest = (
  path: string,
  account: string,
  signal: AbortSignal,
  init?: RequestInit,
) => Promise<unknown>;
function trustedOrigin(origin: string | undefined | null) {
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

export const twinsPath = 'activities/twins';
export const kinds = ['book', 'chair', 'table'] as const;
export const twinSession = z.object({
  version: z.literal(1),
  accountId: z.string().min(1),
  canTwins: z.literal(true),
  scanOrigin: z.string().nullish().transform(trustedOrigin),
});

const id = z.string().regex(/^[a-f0-9]{32}$/);
const version = z.number().int().positive().max(2147483647);
const coordinate = z.number().min(-1000).max(1000);
const point = z.tuple([coordinate, coordinate, coordinate]);
const recorded = z.strictObject({ objectId: id, positionM: point, accuracyM: z.number().min(0).max(10) });
const size = (x: number, y: number, zLength: number) =>
  z.tuple([z.literal(x), z.literal(y), z.literal(zLength)]);

export const twin = z.strictObject({
  schema: z.literal('companion.twin.v1'),
  observed: z
    .strictObject({
      sourceId: id,
      roomName: z
        .string()
        .min(1)
        .max(120)
        .refine(
          (value) =>
            value.trim() === value &&
            !/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value),
        ),
      observedAt: z.iso
        .datetime()
        .refine((value) => !value.startsWith('0000') && /T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)),
      simulated: z.boolean().nullable(),
      objects: z.strictObject({ book: recorded, chair: recorded, table: recorded }),
    })
    .refine(
      ({ sourceId, objects }) =>
        new Set([sourceId, ...kinds.map((kind) => objects[kind].objectId)]).size === 4,
    ),
  inferred: z.strictObject({
    method: z.literal('support-boxes-v1'),
    floorY: coordinate,
    sizesM: z.strictObject({
      book: size(0.24, 0.04, 0.17),
      chair: size(0.46, 0.9, 0.48),
      table: size(1.2, 0.75, 0.8),
    }),
    bookSupport: z.enum(['table', 'floor', 'unknown']),
  }),
  proposed: z.strictObject({
    positionsM: z.strictObject({ book: point, chair: point, table: point }),
    bookSupport: z.enum(['table', 'floor']),
  }),
});

export type Twin = z.infer<typeof twin>;
export const savedTwin = z.strictObject({ id: z.uuid(), version, twin });
export type SavedTwin = z.infer<typeof savedTwin>;
export const twinList = z.strictObject({
  items: z
    .array(savedTwin)
    .refine(
      (items) =>
        new Set(items.map((item) => item.twin.observed.sourceId)).size === items.length &&
        new Set(items.map((item) => item.id)).size === items.length,
    ),
});
export const deletion = z.strictObject({ deleted: z.literal(true) });

// Each value has already passed the same strict schema, including key order.
export function sameTwin(a: Twin, b: Twin) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function sameSource(a: Twin, b: Twin) {
  return sameTwin({ ...a, proposed: b.proposed }, b);
}

// Nothing in the URL selects a record or grants permission. A reply can travel
// only on the original port, and carries just the confirmed version number.
export function receiveTwin(
  origin: string,
  accept: (value: Twin, channel: MessagePort) => void,
  reject: (message: string) => void,
) {
  const sender = window.opener as Window | null;
  if (
    !sender ||
    sender.closed ||
    window.top !== window ||
    !trustedOrigin(origin) ||
    origin === location.origin ||
    location.hash !== '#twins' ||
    location.search
  ) {
    return;
  }

  const deadline = Date.now() + 120000;
  const timer = window.setTimeout(() => {
    stop();
    reject('The connection to Scan expired. Send the room again from Scan.');
  }, 120000);
  function stop() {
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    window.opener = null;
  }

  function receive(event: MessageEvent) {
    if (event.origin !== origin || event.source !== sender || event.ports.length !== 1) {
      return;
    }

    const channel = event.ports[0]!;
    const valid =
      !sender?.closed &&
      sender === window.opener &&
      location.hash === '#twins' &&
      !location.search &&
      !document.hidden &&
      Date.now() < deadline;
    stop();
    const packet = valid && twin.safeParse(event.data);
    if (!packet || !packet.success) {
      channel.close();
      reject('This room could not be verified. Review the source in Scan and try again.');

      return;
    }

    accept(packet.data, channel);
  }

  window.addEventListener('message', receive);
  sender.postMessage('companion.twin.ready.v1', origin);

  return stop;
}
