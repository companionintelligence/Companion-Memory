import { randomUUID } from 'node:crypto';

import { BadRequestException, ConflictException } from '@nestjs/common';

import { reviewSelection } from '../spatialReview';
import { nextRoom, roomRead, roomSave, roomState } from '../spatialRoom';

const pair = { before: 'a'.repeat(32), after: 'b'.repeat(32), beforeRevision: 1, afterRevision: 1 };
const read = { ...pair, grant: 'c'.repeat(64), record: 'a' };
const mesh = {
  origin: 'headset',
  source: 'depth',
  xyz: [0, 0, 0, 3000, 0, 0, 0, 0, 3000, 0, 1800, 0],
  indices: [0, 1, 2, 0, 1, 3],
};
const room = {
  mesh,
  marks: [
    [0, 0],
    [1, 0],
    [0, 1],
  ],
  position: [0.1, 0.1],
};
const save = { ...read, room, version: 0 };

it('requires the extra room consent on an owner dialogue grant', () => {
  const consent = { ...pair, viewer: 'oscar', dialogue: true, room: true };
  expect(reviewSelection.parse(consent)).toEqual(consent);
  for (const bad of [{ viewer: 'atlas' }, { viewer: 'compass' }, { dialogue: undefined }, { room: 'yes' }]) {
    expect(reviewSelection.safeParse({ ...consent, ...bad }).success).toBe(false);
  }

  expect(roomRead.parse(read)).toEqual(read);
  expect(roomSave.parse(save)).toEqual(save);
  for (const bad of [
    { scope: randomUUID() },
    { record: 'c' },
    { record: undefined },
    { url: 'invalid' },
    { token: 'secret' },
  ]) {
    expect(roomSave.safeParse({ ...save, ...bad }).success).toBe(false);
  }
});

it('checks every mesh coordinate and triangle, never accepting opaque attachments', () => {
  const sparse = [0, 1, 2];
  delete sparse[1];
  for (const malformed of [
    { xyz: mesh.xyz.slice(1) },
    { xyz: [0, 0, 0, 0, 0, 1, 0, 0, 2] },
    { xyz: [...mesh.xyz, 1, 2, 100001] },
    { xyz: [...mesh.xyz, 1, 2, 0.5] },
    { xyz: Array.from({ length: 60003 }, () => 0) },
    { indices: Array.from({ length: 90003 }, () => 0) },
    { indices: [...mesh.indices, 0, 1, 4] },
    { indices: [0, 0, 2] },
    { indices: [0, -1, 2] },
    { indices: [0, 1, NaN] },
    { indices: [0, 1, 2, 3] },
    { indices: [...mesh.indices, 0, 1, 1] },
    { indices: [] },
    { indices: sparse },
    { indices: [0, 0.5, 2] },
    { indices: Object.assign([0, 1, 2], { url: 'extra' }) },
    { source: 'Depth' },
    { origin: 'archive' },
    { origin: undefined },
    { bytes: 'opaque' },
    { source: 'photo' },
    { url: 'https://outside.invalid/' },
  ]) {
    expect(roomSave.safeParse({ ...save, room: { ...room, mesh: { ...mesh, ...malformed } } }).success).toBe(
      false,
    );
  }
});

it('requires a measured floor and vertical surfaces supporting every marked point', () => {
  const accepts = (change: object) => roomSave.safeParse({ ...save, room: { ...room, ...change } }).success;
  const boundary = { ...mesh, xyz: [0, 0, 0, 1000, 0, 0, 0, 0, 2000, 0, 1500, 0] };
  expect(accepts({ mesh: boundary })).toBe(true);
  expect(accepts({ mesh: { ...boundary, indices: [3, 1, 0, 2, 1, 0] } })).toBe(true);
  expect(accepts({ mesh: { ...mesh, indices: [0, 1, 2] } })).toBe(false);
  expect(accepts({ mesh: { ...mesh, indices: [0, 1, 3] } })).toBe(false);
  for (const xyz of [
    [0, 0, 0, 1000, 0, 0, 0, 0, 1999, 0, 1500, 0], // floor below one square metre
    [0, 0, 0, 999, 0, 0, 0, 0, 2500, 0, 1500, 0], // vertical projection below 0.75 m²
    [0, 0, 0, 3000, 0, 0, 0, 0, 3000, 0, 1499, 0], // insufficient height
    [0, 81, 0, 3000, 81, 0, 0, 81, 3000, 0, 1800, 0], // floor too far from zero
    [0, -80, 0, 300, 80, 0, 0, -80, 20000, 0, 6000, 0], // steep surface
  ]) {
    expect(accepts({ mesh: { ...mesh, xyz }, marks: null, position: null })).toBe(false);
  }

  // Both failures are inside the bounding rectangle but outside the measured triangle.
  expect(accepts({ position: [1.5, 1.5] })).toBe(true);
  expect(accepts({ position: [2, 2] })).toBe(false);
  expect(
    accepts({
      marks: [
        [0, 0],
        [1, 0],
        [2, 2],
      ],
    }),
  ).toBe(false);
});

it('admits maximum meshes as compact requests under 1 MiB', () => {
  const xyz = Array.from({ length: 60000 }, () => -100000);
  xyz.splice(59988, 12, ...mesh.xyz);
  const indices = Array.from({ length: 90000 }, (_, i) => 19996 + mesh.indices[i % 6]);
  const data = { ...save, room: { ...room, mesh: { origin: 'import', source: 'mesh', xyz, indices } } };
  expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(1048576);
  expect(roomSave.safeParse(data).success).toBe(true);
});

it('rejects uncertain calibration and positions with no frame', () => {
  for (const bad of [
    { marks: null },
    {
      marks: [
        [0, 0],
        [0.74, 0],
        [0, 1],
      ],
    },
    {
      marks: [
        [0, 0],
        [2, 0],
        [1, 0.44],
      ],
    },
    {
      marks: [
        [0, 0],
        [2, 0],
        [4, 0],
      ],
    },
    { position: [1, Infinity] },
    { position: [-101, 0] },
    { mesh: null, marks: null, position: null },
    { orientation: [0, 1, 2] },
    { gps: [1, 2] },
  ]) {
    expect(roomSave.safeParse({ ...save, room: { ...room, ...bad } }).success).toBe(false);
  }

  expect(
    roomSave.safeParse({
      ...save,
      room: {
        ...room,
        marks: [
          [0, 0],
          [2, 0],
          [1, 0.45],
        ],
      },
    }).success,
  ).toBe(true);
  expect(roomSave.safeParse({ ...save, room: { ...room, marks: null, position: null } }).success).toBe(true);
});

it('reconciles a lost receipt exactly once, preserves the scope and prevents restoring a cleared position', () => {
  const empty = roomState.parse({ version: 0, scope: randomUUID(), room: null });
  const write = roomSave.parse(save);
  const saved = nextRoom(empty, write, false);
  expect(nextRoom(saved, write, false)).toBe(saved);
  expect(saved.scope).toBe(empty.scope);
  const cleared = nextRoom(saved, { ...write, version: 1, room: null }, false);
  expect(cleared).toEqual({ ...empty, version: 2 });
  expect(() => nextRoom(cleared, write, true)).toThrow(ConflictException);
  expect(() => nextRoom(empty, roomSave.parse({ ...save, room: { ...room, mesh: null } }), false)).toThrow(
    BadRequestException,
  );
});
