import { z } from 'zod/v3';

const spatialId = z.string().regex(/^[a-f0-9]{32}$/);
const spatialRevision = z.number().int().positive().max(2147483647);
const observationTime = z
  .string()
  .datetime()
  .refine(
    (value) =>
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) &&
      !value.startsWith('0000') &&
      Number.isFinite(Date.parse(value)),
  );

const metre = z.number().finite().min(-1000).max(1000);
const point = z.tuple([metre, metre, metre]);
const record = z
  .object({
    objectId: spatialId,
    positionM: point,
    accuracyM: z.number().finite().min(0).max(10),
  })
  .strict();
const observed = z
  .object({
    sourceId: spatialId,
    roomName: z
      .string()
      .min(1)
      .max(120)
      .refine((s) => s === s.trim() && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(s)),
    // Preserve the approved spelling (including fractional precision) for
    // exact comparison when Scan hands off another proposal for this walk.
    observedAt: z.string().refine((value) => observationTime.safeParse(value).success),
    simulated: z.boolean().nullable(),
    objects: z.object({ book: record, chair: record, table: record }).strict(),
  })
  .strict()
  .refine(
    ({ sourceId, objects }) =>
      new Set([sourceId, objects.book.objectId, objects.chair.objectId, objects.table.objectId]).size === 4,
  );

const dimensions = (x: number, y: number, zMetres: number) =>
  z.tuple([z.literal(x), z.literal(y), z.literal(zMetres)]);

// The fixed boxes and support labels are estimates. They cannot add new
// observations, change the captured room, or certify a physical clearance.
const inferred = z
  .object({
    method: z.literal('support-boxes-v1'),
    floorY: metre,
    sizesM: z
      .object({
        book: dimensions(0.24, 0.04, 0.17),
        chair: dimensions(0.46, 0.9, 0.48),
        table: dimensions(1.2, 0.75, 0.8),
      })
      .strict(),
    bookSupport: z.enum(['table', 'floor', 'unknown']),
  })
  .strict();
const proposed = z
  .object({
    positionsM: z.object({ book: point, chair: point, table: point }).strict(),
    bookSupport: z.enum(['table', 'floor']),
  })
  .strict();

export const spatialTwin = z
  .object({
    schema: z.literal('companion.twin.v1'),
    observed,
    inferred,
    proposed,
  })
  .strict();
export const saveTwin = z
  .object({
    version: z.union([z.literal(0), spatialRevision]),
    twin: spatialTwin,
  })
  .strict();
export type SaveTwin = z.infer<typeof saveTwin>;

export const removeTwin = z
  .object({
    version: z
      .string()
      .regex(/^[1-9]\d{0,9}$/)
      .transform(Number)
      .pipe(spatialRevision),
  })
  .strict();

export function activityOrigin(raw: string | undefined) {
  if (!raw) {
    return undefined;
  }

  try {
    const value = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(value.hostname);
    if (
      (value.protocol === 'https:' || (local && value.protocol === 'http:')) &&
      (raw === value.origin || raw === value.origin + '/')
    ) {
      return value.origin;
    }
  } catch {
    /* A malformed optional viewer is unavailable. */
  }

  return undefined;
}
