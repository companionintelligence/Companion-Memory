import { BadRequestException } from '@nestjs/common';
import { z } from 'zod/v3';

// Scan alone keeps the raw sources. Validate stored rows again before disclosure.
export const spatialId = z
  .string()
  .length(32)
  .regex(/^[0-9a-f]+$/);
const name = z
  .string()
  .min(1)
  .max(160)
  .refine((value) => value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value));
const coordinate = z.number().finite().min(-1e6).max(1e6);
const accuracyM = z.number().finite().min(0).max(1e6).nullable();
export const spatialRevision = z.number().int().positive().max(2147483647);
export const spatialReviewGrant = z.string().regex(/^[a-f0-9]{64}$/);
export const observationTime = z
  .string()
  .datetime()
  .refine(
    (value) =>
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) &&
      !value.startsWith('0000') &&
      Number.isFinite(Date.parse(value)),
  )
  .transform((value) => new Date(value).toISOString());

const earth = z
  .object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    accuracyM,
    approximate: z.boolean(),
  })
  .strict()
  .refine((point) => point.approximate || point.accuracyM !== null);

const observedObject = z
  .object({
    objectId: spatialId,
    label: name,
    confirmed: z.boolean(),
    positionM: z.tuple([coordinate, coordinate, coordinate]).nullable(),
    accuracyM,
    earth: earth.nullable(),
    evidenceId: spatialId.nullable(),
  })
  .strict();

const visitMetadata = z
  .object({
    visitId: spatialId,
    revision: spatialRevision,
    placeId: spatialId,
    placeName: name,
    roomId: spatialId,
    roomName: name,
    observedAt: observationTime,
  })
  .strict();

// The v1 file names the source time in the room label. Never promote a
// legacy upload timestamp to a capture date, even after a later correction.
export const uploadOnly = (visit: { roomName: string }) => visit.roomName.endsWith(' · upload times');

export function visitTiming(visit: Pick<SpatialVisit, 'roomName' | 'observedAt'>, received: Date) {
  const upload = uploadOnly(visit);

  return {
    basis: upload ? 'upload' : 'capture',
    capturedAt: upload ? null : visit.observedAt,
    uploadedAt: upload ? visit.observedAt : null,
    // Receipt of this reviewed revision by Memory, not the raw frame upload.
    receivedAt: received.toISOString(),
  };
}

export const spatialVisitSummarySchema = visitMetadata.extend({
  objectCount: z.number().int().min(0).max(200),
});

export const spatialVisitSchema = visitMetadata
  .extend({
    aligned: z.boolean(),
    frameId: spatialId.nullable(),
    objects: z.array(observedObject).max(200),
  })
  .strict()
  .refine((visit) => !visit.aligned || visit.frameId !== null)
  .refine((visit) => new Set(visit.objects.map((object) => object.objectId)).size === visit.objects.length);

export type SpatialVisit = z.infer<typeof spatialVisitSchema>;
type Observation = z.infer<typeof observedObject>;

export interface SpatialChange {
  objectId: string;
  label: string;
  status: 'only_before' | 'only_after' | 'unverified' | 'within_error' | 'moved';
  distanceM: number | null;
}

function changeFor(
  sharedFrame: boolean,
  left: Observation | undefined,
  right: Observation | undefined,
): SpatialChange {
  const object = right ?? left;
  if (!object) {
    throw new Error('A comparison requires a sighting');
  }

  const identity = { objectId: object.objectId, label: object.label };
  if (!left || !right) {
    return { ...identity, status: left ? 'only_before' : 'only_after', distanceM: null };
  }

  if (
    !sharedFrame ||
    !left.confirmed ||
    !right.confirmed ||
    !left.positionM ||
    !right.positionM ||
    left.accuracyM === null ||
    right.accuracyM === null
  ) {
    return { ...identity, status: 'unverified', distanceM: null };
  }

  const [x, y, z] = left.positionM;
  const [u, v, w] = right.positionM;
  const distanceM = Math.hypot(x - u, y - v, z - w);
  // Each sighting has its own uncertainty radius. Two overlapping bounds
  // cannot establish motion, even when the measured centres are different.
  const threshold = left.accuracyM + right.accuracyM;
  const moved = distanceM >= 0.15 && distanceM > threshold;

  return { ...identity, status: moved ? 'moved' : 'within_error', distanceM };
}

export function compareSpatialVisits(before: SpatialVisit, after: SpatialVisit) {
  if (
    before.visitId === after.visitId ||
    before.placeId !== after.placeId ||
    before.roomId !== after.roomId ||
    before.observedAt >= after.observedAt
  ) {
    throw new BadRequestException('Choose two visits to the same room in chronological order');
  }

  const sharedFrame =
    before.aligned && after.aligned && before.frameId !== null && before.frameId === after.frameId;
  const left = new Map(before.objects.map((object) => [object.objectId, object]));
  const right = new Map(after.objects.map((object) => [object.objectId, object]));
  const changes = [...new Set([...left.keys(), ...right.keys()])]
    .sort()
    .map((id) => changeFor(sharedFrame, left.get(id), right.get(id)));

  return { before, after, changes };
}
