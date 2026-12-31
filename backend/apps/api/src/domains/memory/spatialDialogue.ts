import { isDeepStrictEqual } from 'node:util';

import { BadRequestException, ConflictException } from '@nestjs/common';
import { z } from 'zod/v3';

import { spatialId, spatialReviewGrant, spatialRevision, type SpatialVisit } from './spatialVisit';

const version = z.number().int().min(0).max(2147483647);
const keep = 24;
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0 && !/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(value));
const turn = z
  .object({
    // v3's uuid() also accepts IDs that v4 clients cannot read back.
    id: z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i),
    guide: z.enum(['oscar', 'june', 'iris']),
    question: text(500),
    answer: text(2000),
    objectId: spatialId.nullable(),
    record: z.enum(['a', 'b']),
  })
  .strict();

// Plans are independent unless the owner confirms the exact metric visit frame.
// No external references, geographic positions or guessed transforms.
const metre = z.number().finite().min(-500).max(500);
const segment = z.tuple([metre, metre, metre, metre]);
export const spatialPlan = z
  .object({
    frameId: spatialId.optional(),
    outlines: z
      .array(
        z
          .array(z.tuple([metre, metre]))
          .min(3)
          .max(128),
      )
      .min(1)
      .max(12),
    walls: z.array(segment).max(256),
    openings: z.array(segment).max(128),
  })
  .strict();
const plans = z.tuple([spatialPlan, spatialPlan]);

export const dialogueRead = z
  .object({
    grant: spatialReviewGrant,
    before: spatialId,
    after: spatialId,
    beforeRevision: spatialRevision,
    afterRevision: spatialRevision,
  })
  .strict();
export const dialogueClear = dialogueRead.extend({ version });
export const dialogueAppend = dialogueClear.extend({ turn });
export const dialoguePlans = dialogueClear.extend({ plans: plans.nullable() });
export const dialogueState = z
  .object({ version, turns: z.array(turn).max(keep), plans: plans.optional() })
  .strict()
  .refine(({ turns }) => new Set(turns.map((item) => item.id)).size === turns.length);
export type DialogueRequest =
  | z.infer<typeof dialogueRead>
  | z.infer<typeof dialogueClear>
  | z.infer<typeof dialogueAppend>
  | z.infer<typeof dialoguePlans>;
type State = z.infer<typeof dialogueState>;

export function nextDialogue(
  state: State,
  input: DialogueRequest,
  before: SpatialVisit,
  after: SpatialVisit,
): State {
  if (!('version' in input)) {
    return state;
  }

  if ('plans' in input) {
    input.plans?.forEach((plan, index) => {
      const visit = index === 0 ? before : after;
      if (plan.frameId !== undefined && (!visit.aligned || plan.frameId !== visit.frameId)) {
        throw new BadRequestException('The plan does not match the selected visit frame.');
      }
    });
    if (state.version === input.version + 1 && isDeepStrictEqual(input.plans, state.plans ?? null)) {
      return state;
    }
  } else if ('turn' in input) {
    const { objectId, id } = input.turn;
    if (
      objectId &&
      ![before, after].some((visit) =>
        visit.objects.some((object) => object.confirmed && object.objectId === objectId),
      )
    ) {
      throw new BadRequestException('Unknown landmark');
    }

    const existing = state.turns.find((item) => item.id === id);
    if (existing) {
      if (isDeepStrictEqual(existing, input.turn) && input.version < state.version) {
        return state;
      }

      throw new ConflictException('This reply already exists');
    }
  } else if (state.version === input.version + 1 && state.turns.length === 0) {
    return state; // Lost clear receipt. Never erase an intervening reply.
  }

  if (input.version !== state.version || state.version === 2147483647) {
    throw new ConflictException('The conversation changed. Reload before saving.');
  }

  if ('plans' in input) {
    return { version: state.version + 1, turns: state.turns, ...(input.plans && { plans: input.plans }) };
  }

  return {
    ...state,
    version: state.version + 1,
    turns: 'turn' in input ? [...state.turns, input.turn].slice(-keep) : [],
  };
}
