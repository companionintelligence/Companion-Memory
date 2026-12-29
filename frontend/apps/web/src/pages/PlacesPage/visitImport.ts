import { z } from 'zod';

const id = z.string().regex(/^[0-9a-f]{32}$/);
const name = z
  .string()
  .min(1)
  .max(160)
  .refine((value) => value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value));
const coord = z.number().finite().min(-1e6).max(1e6);
const error = z.number().finite().min(0).max(1e6).nullable();
const point = z
  .strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracyM: error,
    approximate: z.boolean(),
  })
  .refine((p) => p.approximate || p.accuracyM !== null);
const sighting = z.strictObject({
  objectId: id,
  label: name,
  confirmed: z.boolean(),
  positionM: z.tuple([coord, coord, coord]).nullable(),
  accuracyM: error,
  earth: point.nullable(),
  evidenceId: id.nullable(),
});
const receipt = z.strictObject({ visitId: id, revision: z.number().int().positive().max(2147483647) });
export const visit = receipt
  .extend({
    placeId: id,
    placeName: name,
    roomId: id,
    roomName: name,
    observedAt: z.iso
      .datetime()
      .refine((value) => !value.startsWith('0000') && /T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)),
    aligned: z.boolean(),
    frameId: id.nullable(),
    objects: z.array(sighting).max(200),
  })
  .refine((v) => !v.aligned || v.frameId !== null)
  .refine((v) => new Set(v.objects.map((o) => o.objectId)).size === v.objects.length);

export type Visit = z.infer<typeof visit>;
export const visitFile = z
  .strictObject({
    schema: z.literal('companion.visits.v1'),
    visits: z.tuple([visit, visit]),
  })
  .refine(
    ({ visits: [a, b] }) =>
      a.placeId === b.placeId &&
      a.roomId === b.roomId &&
      a.visitId !== b.visitId &&
      Date.parse(a.observedAt) < Date.parse(b.observedAt),
  );
export type VisitFile = z.infer<typeof visitFile>;
export const session = z.object({
  version: z.literal(1),
  accountId: z.string().min(1),
  canWrite: z.literal(true),
  canRead: z.literal(true),
  canSummarize: z.boolean().optional(),
  timedSummaries: z.boolean().optional(),
  canAsk: z.boolean().optional(),
  canDialogue: z.boolean().optional(),
});
export const historyPage = z.object({ visits: z.array(visit).max(50), nextCursor: z.string().nullable() });
const heading = receipt
  .extend({
    placeId: id,
    placeName: name,
    roomId: id,
    roomName: name,
    observedAt: visit.shape.observedAt,
    objectCount: z.number().int().min(0).max(200),
    timing: z
      .strictObject({
        basis: z.enum(['capture', 'upload']),
        capturedAt: visit.shape.observedAt.nullable(),
        uploadedAt: visit.shape.observedAt.nullable(),
        receivedAt: visit.shape.observedAt,
      })
      .optional(),
  })
  .refine(({ roomName, observedAt, timing }) => {
    if (!timing) {
      return true;
    }

    const upload = roomName.endsWith(' · upload times');

    return (
      timing.basis === (upload ? 'upload' : 'capture') &&
      timing.uploadedAt === (upload ? observedAt : null) &&
      timing.capturedAt === (upload ? null : observedAt)
    );
  });
export type VisitHeading = z.infer<typeof heading>;
export type Choice = VisitHeading | Visit;
// Preserve Scan's exact marker in stored records and exported files. Dates
// marked this way establish upload order only, even in a mixed comparison.
export const isUploadTime = (visit: Choice) => visit.roomName.endsWith(' · upload times');
export const uploadNotice =
  'Upload times show when files arrived. They cannot tell us when or in what order the scans were taken.';
export function visitDate(visit: Choice) {
  const date = new Date(visit.observedAt).toLocaleString();

  const source = isUploadTime(visit) ? 'Uploaded ' + date : date;
  if (!('timing' in visit) || !visit.timing) {
    return source;
  }

  const received = new Date(visit.timing.receivedAt).toLocaleString();

  return (visit.timing.basis === 'capture' ? 'Captured ' : '') + source + ' · Received by Memory ' + received;
}

export function toHeading(item: Visit): VisitHeading {
  const { visitId, revision, observedAt, placeId, placeName, roomId, roomName, objects } = item;

  return { visitId, revision, observedAt, placeId, placeName, roomId, roomName, objectCount: objects.length };
}

const summaryPage = z.strictObject({ visits: z.array(heading).max(50), nextCursor: z.string().nullable() });
export function headings(data: unknown, compact: boolean) {
  if (compact) {
    return summaryPage.parse(data);
  }

  const { visits, nextCursor } = historyPage.parse(data);

  return { visits: visits.map(toHeading), nextCursor };
}

export const withdrawal = receipt;
export function checkReceipt(input: unknown, file: VisitFile) {
  const parsed = z.strictObject({ visits: z.tuple([receipt, receipt]) }).parse(input);
  if (
    !file.visits.every(
      (v, i) => parsed.visits[i]?.visitId === v.visitId && parsed.visits[i]?.revision === v.revision,
    )
  ) {
    throw new Error('Receipt does not match both visits');
  }

  return parsed;
}
