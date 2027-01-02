import { z } from 'zod/v3';

import { observationTime, spatialId, spatialRevision, spatialVisitSchema, uploadOnly } from './spatialVisit';

export const activityId = z.string().uuid().toLowerCase();
const privateText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cs}]+$/u);
export const activitySource = z
  .object({ visitId: spatialId, revision: spatialRevision, objectId: spatialId })
  .strict();
export type ActivitySource = z.infer<typeof activitySource>;

// The label and local placement are the only evidence allowed in a single-item
// publication. Reuse the original visit validator without widening v1 pairs.
export const activityVisit = z
  .object({ simulated: z.boolean().nullable() })
  .passthrough()
  .transform(({ simulated, ...rest }, ctx) => {
    const result = spatialVisitSchema.safeParse(rest);
    const item = result.success && result.data.objects.length === 1 ? result.data.objects[0] : null;
    if (
      !result.success ||
      !item?.confirmed ||
      item.earth !== null ||
      item.evidenceId !== null ||
      (result.data.aligned && (item.positionM === null || item.accuracyM === null)) ||
      (!result.data.aligned &&
        (item.positionM !== null || item.accuracyM !== null || result.data.frameId !== null))
    ) {
      ctx.addIssue({ code: 'custom', message: 'Select one confirmed local observation.' });

      return z.NEVER;
    }

    return { ...result.data, simulated };
  });
export type ActivityVisit = z.infer<typeof activityVisit>;

export const createActivity = z
  .object({
    id: activityId,
    title: privateText(200),
    dueAt: observationTime.nullable(),
    project: privateText(120).nullable(),
    repeatDays: z.number().int().min(1).max(365).nullable(),
    source: activitySource.nullable(),
  })
  .strict()
  .refine(({ repeatDays, dueAt }) => !repeatDays || dueAt !== null);
export type CreateActivity = z.infer<typeof createActivity>;

const action = z.object({ version: spatialRevision }).strict();
export const activityAction = z.discriminatedUnion('action', [
  action.extend({ action: z.enum(['packed', 'done', 'stop', 'unlink', 'delete']) }),
  action.extend({ action: z.literal('relink'), source: activitySource }),
  action.extend({ action: z.literal('snooze'), dueAt: observationTime }),
  action.extend({ action: z.literal('share'), recipientId: activityId, expiresAt: observationTime }),
  action.extend({ action: z.literal('revoke'), recipientId: activityId }),
]);
export type ActivityAction = z.infer<typeof activityAction>;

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

// Never spread an observation from the visit. Only this local point is
// available to the caller, and only when the original revision still matches.
export function selectedObservation(source: ActivitySource, raw: unknown, simulated: boolean | null) {
  const parsed = spatialVisitSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }

  const visit = parsed.data;
  if (visit.visitId !== source.visitId || visit.revision !== source.revision) {
    return null;
  }

  const item = visit.objects.find((o) => o.objectId === source.objectId && o.confirmed);
  if (!item) {
    return null;
  }

  return {
    label: item.label,
    roomName: visit.roomName,
    observedAt: visit.observedAt,
    basis: uploadOnly(visit) ? ('upload' as const) : ('capture' as const),
    revision: visit.revision,
    aligned: visit.aligned,
    simulated,
    positionM: visit.aligned ? item.positionM : null,
    accuracyM: visit.aligned && item.positionM ? item.accuracyM : null,
  };
}

// Repeat at the next future UTC interval, never issue a backlog of reminders.
export function nextDueAt(previous: Date, days: number, now: number) {
  const interval = days * 86_400_000;
  const elapsed = now - previous.getTime();
  const next = previous.getTime() + Math.max(1, Math.floor(elapsed / interval) + 1) * interval;

  return new Date(next).toISOString();
}
