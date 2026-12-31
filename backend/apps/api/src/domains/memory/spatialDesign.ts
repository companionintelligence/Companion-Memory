import { isDeepStrictEqual } from 'node:util';

import { ConflictException } from '@nestjs/common';
import { z } from 'zod/v3';

import { dialogueRead } from './spatialDialogue';

// Local plan coordinates only. A proposal can overlap a wall or another
// item while it is being edited. It is never a measured obstacle, an XR
// reference, an item of inventory or evidence that something moved.
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
const centre = z.number().finite().min(-500).max(500);
const dimension = z.number().finite().min(0.05).max(6);
const item = z
  .object({
    id: uuid,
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
const layout = z
  .object({ name, items: z.array(item).max(24) })
  .strict()
  .refine(({ items }) => items.length === new Set(items.map((i) => i.id.toLowerCase())).size);
const decision = z.enum(['draft', 'preferred']);
const design = z
  .object({
    layouts: z.array(layout).min(1).max(3),
    selected: z.number().int().min(0).max(2),
    decision,
    note,
    aisle: z.number().finite().min(0.05).max(10).nullable(),
    tolerance: z.number().finite().min(0).max(1),
  })
  .strict()
  .refine((d) => d.selected < d.layouts.length);

const version = z.number().int().min(0).max(2147483647);
const summary = z.object({ version: version.positive(), name, decision, note }).strict();
const keep = 12;
export const designRead = dialogueRead.extend({ record: z.enum(['a', 'b']) });
export const designSave = designRead.extend({ scope: uuid, version, design: design.nullable() });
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

export function nextDesign(state: State, input: DesignRequest): State {
  if (!('version' in input)) {
    return state;
  }

  if (
    input.scope === state.scope &&
    input.version + 1 === state.version &&
    isDeepStrictEqual(input.design, state.design)
  ) {
    return state; // Retry of a lost receipt, including a clear.
  }

  if (input.scope !== state.scope || input.version !== state.version || state.version === 2147483647) {
    throw new ConflictException('The design changed. Reload before saving.');
  }

  const version = state.version + 1;
  const { design } = input;
  const history = design
    ? [
        ...state.history,
        { version, name: design.layouts[design.selected].name, decision: design.decision, note: design.note },
      ].slice(-keep)
    : [];

  return { scope: state.scope, version, design, history };
}
