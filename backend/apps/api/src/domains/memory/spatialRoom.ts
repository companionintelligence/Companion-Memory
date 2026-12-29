import { isDeepStrictEqual } from 'node:util';

import { BadRequestException, ConflictException } from '@nestjs/common';
import { z } from 'zod/v3';

import { dialogueRead } from './spatialDialogue';

type Mesh = {
  origin: 'headset' | 'import';
  source: 'mesh' | 'planes' | 'depth';
  xyz: number[];
  indices: number[];
};

// Linear, bounded checks. Letting a schema build one validation error for
// every malformed coordinate can turn a small upload into a large allocation.
function triples(input: unknown, min: number, max: number, lower: number, upper: number): input is number[] {
  if (
    !Array.isArray(input) ||
    input.length < min ||
    input.length > max ||
    input.length % 3 !== 0 ||
    Object.keys(input).length !== input.length
  ) {
    return false;
  }

  for (let i = 0; i < input.length; i++) {
    const n: unknown = input[i];
    if (!Object.hasOwn(input, i) || typeof n !== 'number' || !Number.isInteger(n) || n < lower || n > upper) {
      return false;
    }
  }

  return true;
}

function validMesh(value: unknown): value is Mesh {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4 ||
    !['origin', 'source', 'xyz', 'indices'].every((key) => Object.hasOwn(value, key))
  ) {
    return false;
  }

  const { origin, source, xyz, indices } = value as Record<string, unknown>;
  if (
    (origin !== 'headset' && origin !== 'import') ||
    (source !== 'mesh' && source !== 'planes' && source !== 'depth') ||
    !triples(xyz, 9, 60000, -100000, 100000) ||
    !triples(indices, 3, 90000, 0, xyz.length / 3 - 1)
  ) {
    return false;
  }

  // A cross product of integer millimetres is exact within these limits.
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3;
    const b = indices[i + 1] * 3;
    const c = indices[i + 2] * 3;
    const u = xyz[b] - xyz[a];
    const v = xyz[b + 1] - xyz[a + 1];
    const w = xyz[b + 2] - xyz[a + 2];
    const x = xyz[c] - xyz[a];
    const y = xyz[c + 1] - xyz[a + 1];
    const z = xyz[c + 2] - xyz[a + 2];
    if (v * z === w * y && w * x === u * z && u * y === v * x) {
      return false;
    }
  }

  return true;
}

const metre = z.number().finite().min(-100).max(100);
const point = z.tuple([metre, metre]);
const marks = z.tuple([point, point, point]).refine(([a, b, c]) => {
  const [u, v] = [b[0] - a[0], b[1] - a[1]];
  const [x, y] = [c[0] - a[0], c[1] - a[1]];
  const sides = [Math.hypot(u, v), Math.hypot(x, y), Math.hypot(x - u, y - v)];

  return Math.min(...sides) >= 0.75 && Math.abs(u * y - v * x) / Math.max(...sides) >= 0.45;
});

// The room frame is y-up with its floor at y=0. Only a shared floor spot
// and three local references travel between devices, never XR handles,
// camera frames, map coordinates, transforms from a prior session or URLs.
const room = z
  .object({
    marks: marks.nullable(),
    position: point.nullable(),
    mesh: z.custom<Mesh>(validMesh).nullable(),
  })
  .strict()
  .refine((r) => (r.marks !== null || r.mesh !== null) && (!r.position || r.marks !== null));

const version = z.number().int().min(0).max(2147483647);
export const roomRead = dialogueRead.extend({ record: z.enum(['a', 'b']) });
export const roomSave = roomRead.extend({ version, room: room.nullable() });
export const roomState = z.object({ version, scope: z.string().uuid(), room: room.nullable() }).strict();
export type RoomRequest = z.infer<typeof roomRead> | z.infer<typeof roomSave>;
type State = z.infer<typeof roomState>;

export function nextRoom(state: State, input: RoomRequest, hasPlan: boolean): State {
  if (!('version' in input)) {
    return state;
  }

  if (input.version + 1 === state.version && isDeepStrictEqual(input.room, state.room)) {
    return state;
  }

  if (input.version !== state.version || state.version === 2147483647) {
    throw new ConflictException('The room changed. Review it before saving.');
  }

  if (input.room && !input.room.mesh && !hasPlan) {
    throw new BadRequestException('A floor plan or mesh is required');
  }

  return { scope: state.scope, version: state.version + 1, room: input.room };
}
