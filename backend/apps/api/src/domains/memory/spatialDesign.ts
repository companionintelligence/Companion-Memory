import { isDeepStrictEqual } from 'node:util';

import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { z } from 'zod/v3';

import { dialogueRead, spatialPlan } from './spatialDialogue';
import { planRegistration } from './spatialRoom';
import { spatialId, type SpatialVisit } from './spatialVisit';

// Local plan coordinates only. A proposal can overlap a wall or another
// item while it is being edited. Only separately selected floor marks can
// locate it in XR. Furniture never serves as a measured obstacle or reference.
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
const centre = z.number().finite().min(-500).max(500);
const dimension = z.number().finite().min(0.05).max(6);
const item = z
  .object({
    id: uuid,
    observedId: spatialId.optional(),
    kind: z.enum(['dishwasher', 'fridge', 'oven', 'cabinet', 'island', 'table', 'chair', 'counter']),
    x: centre,
    z: centre,
    width: dimension,
    depth: dimension,
    height: dimension,
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
    projection: z.number().finite().min(0).max(3),
    open: z.boolean(),
  })
  .strict()
  .refine((i) => !i.open || i.projection > 0);
const text = (limit: number) =>
  z
    .string()
    .max(limit)
    .refine((s) => s === s.trim() && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(s));
const name = text(48).refine((s) => s.length > 0);
const note = text(300);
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

const layout = z
  .object({ name, items: z.array(item).max(24).refine(uniqueObservations), doors: doors.optional() })
  .strict()
  .refine(({ items }) => items.length === new Set(items.map((i) => i.id.toLowerCase())).size);
const decision = z.enum(['draft', 'preferred']);
const layoutSet = z
  .object({
    layouts: z.array(layout).min(1).max(3),
    selected: z.number().int().min(0).max(2),
    decision,
    note,
    aisle: z.number().finite().min(0.05).max(10).nullable(),
    tolerance: z.number().finite().min(0).max(1),
  })
  .strict();
const hasSelection = (d: z.infer<typeof layoutSet>) => d.selected < d.layouts.length;
const design = layoutSet.extend({ registration: planRegistration.optional() }).refine(hasSelection);
// An omitted field preserves the saved registration. Only an explicit null
// on a dual-granted request removes it without clearing the entire design.
const edit = layoutSet.extend({ registration: planRegistration.nullable().optional() }).refine(hasSelection);

const version = z.number().int().min(0).max(2147483647);
const summary = z.object({ version: version.positive(), name, decision, note }).strict();
const keep = 12;
export const designRead = dialogueRead.extend({ record: z.enum(['a', 'b']) });
export const designSave = designRead.extend({ scope: uuid, version, design: edit.nullable() });
export const designState = z
  .object({ scope: uuid, version, design: design.nullable(), history: z.array(summary).max(keep) })
  .strict()
  .refine((s) => {
    const latest = s.history.at(-1);
    if (!s.design) {
      return !latest;
    }

    return (
      !!latest &&
      latest.name === s.design.layouts[s.design.selected]?.name &&
      latest.decision === s.design.decision &&
      latest.note === s.design.note &&
      s.history.every((h, i) => h.version === s.version - s.history.length + i + 1)
    );
  });
export type DesignRequest = z.infer<typeof designRead> | z.infer<typeof designSave>;
type State = z.infer<typeof designState>;

type Point = [number, number];

// Same boundary tolerance as Scan's insideFloor. Test the actual polygon, not
// the bounding box, so a room with a recess cannot accept marks in the recess.
function onFloor(poly: Point[], [x, z]: Point) {
  let inside = false;
  let area = 0;
  let boundary = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [a, b] = poly[j];
    const [c, d] = poly[i];
    const u = c - a;
    const v = d - b;
    const length2 = u * u + v * v;
    const t = length2 ? Math.min(1, Math.max(0, ((x - a) * u + (z - b) * v) / length2)) : 0;
    area += a * d - c * b;
    if (Math.hypot(a + t * u - x, b + t * v - z) < 0.001) {
      boundary = true;
    }

    if (b > z !== d > z && x < a + ((z - b) * u) / v) {
      inside = !inside;
    }
  }

  return Math.abs(area) > 1e-8 && (inside || boundary);
}

export function onPlan(registration: z.infer<typeof planRegistration>, value: unknown) {
  const plan = spatialPlan.safeParse(value);
  const points = registration.position ? [...registration.marks, registration.position] : registration.marks;

  return plan.success && points.every((p) => plan.data.outlines.some((poly) => onFloor(poly, p)));
}

export function visibleDesign(state: State, allowRegistration: boolean): State {
  if (allowRegistration || !state.design?.registration) {
    return state;
  }

  const { registration: _registration, ...layout } = state.design;

  return { ...state, design: layout };
}

// Never allow a foreign or unconfirmed observation to become the source of a
// moved item. Door indices are local to the saved plan, not global entity IDs.
export function designReferencesMatch(
  design: NonNullable<State['design']>,
  plan: z.infer<typeof spatialPlan>,
  visit: SpatialVisit,
) {
  const aligned = visit.aligned && !!visit.frameId && plan.frameId === visit.frameId;
  const ids = new Set(visit.objects.filter((o) => o.confirmed && o.positionM).map((o) => o.objectId));

  return design.layouts.every(
    (layout) =>
      layout.items.every((i) => !i.observedId || (aligned && ids.has(i.observedId))) &&
      (layout.doors ?? []).every(({ opening }) => {
        const edge = plan.openings[opening];

        return !!edge && Math.hypot(edge[0] - edge[2], edge[1] - edge[3]) >= 0.1;
      }),
  );
}

// A Compass view is a one-way projection of one reviewed plan. Never expose
// private marks, notes, history, scope IDs, object UUIDs or alternative layouts.
export function designPreview(stored: unknown, planValue: unknown, visit: SpatialVisit, record: 'a' | 'b') {
  const state = designState.safeParse(stored);
  const plan = spatialPlan.safeParse(planValue);
  if (
    !state.success ||
    !state.data.design ||
    !plan.success ||
    !visit.aligned ||
    !visit.frameId ||
    plan.data.frameId !== visit.frameId ||
    !designReferencesMatch(state.data.design, plan.data, visit)
  ) {
    throw new NotFoundException();
  }

  const layout = state.data.design.layouts[state.data.design.selected];

  return {
    scope: state.data.scope,
    preview: {
      record,
      visitId: visit.visitId,
      revision: visit.revision,
      frameId: visit.frameId,
      version: state.data.version,
      plan: plan.data,
      items: layout.items.map(
        ({ kind, x, z, width, depth, height, rotation, projection, open, observedId }) => ({
          kind,
          x,
          z,
          width,
          depth,
          height,
          rotation,
          projection,
          open,
          ...(observedId && { observedId }),
        }),
      ),
      doors: layout.doors ?? [],
    },
  };
}

export function nextDesign(
  state: State,
  input: DesignRequest,
  allowRegistration = false,
  plan?: unknown,
): State {
  if (!('version' in input)) {
    return state;
  }

  if (!allowRegistration && input.design?.registration !== undefined) {
    throw new NotFoundException();
  }

  if (!allowRegistration && !input.design && state.design?.registration) {
    throw new ConflictException('Open with room and design permissions to clear this design.');
  }

  if (input.design?.registration && !onPlan(input.design.registration, plan)) {
    throw new BadRequestException('Check the floor marks and guide position on this plan.');
  }

  let design: State['design'] = null;
  if (input.design) {
    const { registration = state.design?.registration, ...layout } = input.design;
    design = registration ? { ...layout, registration } : layout;
  }

  if (
    input.scope === state.scope &&
    input.version + 1 === state.version &&
    isDeepStrictEqual(design, state.design)
  ) {
    return state; // Retry of a lost receipt, including a clear.
  }

  if (input.scope !== state.scope || input.version !== state.version || state.version === 2147483647) {
    throw new ConflictException('The design changed. Reload before saving.');
  }

  const version = state.version + 1;
  const history = design
    ? [
        ...state.history,
        { version, name: design.layouts[design.selected].name, decision: design.decision, note: design.note },
      ].slice(-keep)
    : [];

  return { scope: state.scope, version, design, history };
}
