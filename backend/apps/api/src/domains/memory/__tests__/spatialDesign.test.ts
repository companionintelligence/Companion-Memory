import { randomUUID } from 'node:crypto';

import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import {
  designPreview,
  designRead,
  designReferencesMatch,
  designSave,
  designState,
  nextDesign,
  visibleDesign,
} from '../spatialDesign';
import { dialoguePlans, nextDialogue, spatialPlan } from '../spatialDialogue';
import { reviewSelection } from '../spatialReview';

const pair = { before: 'a'.repeat(32), after: 'b'.repeat(32), beforeRevision: 1, afterRevision: 1 };
const read = { ...pair, grant: 'e'.repeat(64), record: 'b' };
const scope = randomUUID();
const item = {
  id: '8a52ac4a-97fd-4411-baeb-6c2f30e8b7c5',
  kind: 'dishwasher',
  x: -0.2,
  z: 4.1,
  width: 0.6,
  depth: 0.6,
  height: 0.9,
  rotation: 0,
  projection: 0.6,
  open: true,
};
const layout = { name: 'Island', items: [item] };
const design = {
  layouts: [layout, { ...layout, name: 'Galley' }],
  selected: 1,
  decision: 'preferred',
  note: 'More light',
  aisle: 1.35,
  tolerance: 0.05,
};
const save = { ...read, scope, version: 0, design };
const empty = { scope, version: 0, design: null, history: [] };

const marks = [
  [0, 0],
  [2, 0],
  [0, 2],
];
const registration = { marks, position: [1, 1] };
const plan = {
  outlines: [
    [
      [0, 0],
      [3, 0],
      [3, 1],
      [1, 1],
      [1, 3],
      [0, 3],
    ],
  ],
  walls: [],
  openings: [],
};

it('accepts plan points only, rejecting handles, invalid triangles and non-local data', () => {
  for (const bad of [
    { uuid: randomUUID() },
    { transform: [1, 0, 0] },
    { position: [1, 0, 2] },
    { position: [0, NaN] },
    { position: [-101, 0] },
    { marks: marks.slice(1) },
    { marks: [...marks, marks[0]] },
    {
      marks: [
        [0, 0],
        [2, 0],
        [3, 0.1],
      ],
    },
    {
      marks: [
        [0, 0],
        [2, 0],
        [0, 0.7],
      ],
    },
  ]) {
    expect(
      designSave.safeParse({ ...save, design: { ...design, registration: { ...registration, ...bad } } })
        .success,
    ).toBe(false);
  }
});

it('checks marks and guide against the precise outline, including boundary points and concavities', () => {
  const edit = (value: unknown) => designSave.parse({ ...save, design: { ...design, registration: value } });
  expect(nextDesign(empty, edit(registration), true, plan).design?.registration).toEqual(registration);
  expect(
    nextDesign(empty, edit({ marks, position: null }), true, plan).design?.registration?.position,
  ).toBeNull();
  for (const wrong of [
    { marks, position: [2, 2] },
    {
      marks: [
        [0, 0],
        [2, 0],
        [2, 2],
      ],
      position: null,
    },
    {
      marks: [
        [0, 0],
        [2, 0],
        [-0.01, 2],
      ],
      position: [0, 0],
    },
  ]) {
    expect(() => nextDesign(empty, edit(wrong), true, plan)).toThrow(BadRequestException);
  }

  expect(() => nextDesign(empty, edit(registration), true)).toThrow(BadRequestException);
});

it('separates permission to edit a layout from permission to see, change or clear its registration', () => {
  const create = designSave.parse({ ...save, design: { ...design, registration } });
  expect(() => nextDesign(empty, create)).toThrow(NotFoundException);
  const saved = nextDesign(empty, create, true, plan);
  expect(nextDesign(saved, create, true, plan)).toBe(saved);
  expect(visibleDesign(saved, false).design).toEqual(design);
  expect(visibleDesign(saved, true).design?.registration).toEqual(registration);
  const edit = designSave.parse({ ...save, version: 1, design: { ...design, note: 'New' } });
  const changed = nextDesign(saved, edit);
  expect(changed.design?.registration).toEqual(registration);
  expect(nextDesign(changed, edit)).toBe(changed);
  expect(visibleDesign(changed, false).design).not.toHaveProperty('registration');
  expect(changed.history).toEqual(
    changed.history.map(({ name, version, decision, note }) => ({ name, version, decision, note })),
  );
  const clear = designSave.parse({ ...save, version: 2, design: { ...design, registration: null } });
  expect(() => nextDesign(changed, clear)).toThrow(NotFoundException);
  const unregistered = nextDesign(changed, clear, true, plan);
  expect(unregistered.design).toEqual(design);
  expect(nextDesign(unregistered, clear, true, plan)).toBe(unregistered);
  expect(() => nextDesign(unregistered, create, true, plan)).toThrow(ConflictException);
});

it('only grants design access on a separately opted-in guide conversation', () => {
  const selection = { ...pair, viewer: 'oscar', dialogue: true, design: true };
  expect(reviewSelection.parse(selection)).toEqual(selection);
  for (const bad of [{ viewer: 'atlas' }, { viewer: 'compass' }, { dialogue: undefined }, { design: 1 }]) {
    expect(reviewSelection.safeParse({ ...selection, ...bad }).success).toBe(false);
  }

  expect(designRead.parse(read)).toEqual(read);
  expect(designRead.safeParse(save).success).toBe(false);
  expect(designSave.parse(save)).toEqual(save);
  for (const bad of [
    { record: 'c' },
    { scope: undefined },
    { history: [] },
    { owner: 'another' },
    { room: {} },
    { version: -1 },
  ]) {
    expect(designSave.safeParse({ ...save, ...bad }).success).toBe(false);
  }
});

it('rejects non-metric, ambiguous, unbounded and imported evidence fields', () => {
  for (const invalid of [
    { width: 0 },
    { x: Infinity },
    { depth: 7 },
    { height: -1 },
    { kind: 'mesh' },
    { rotation: 360 },
    { projection: 0 },
    { id: 'chair' },
    { earth: [1, 2] },
    { image: 'file' },
  ]) {
    const layouts = [{ ...layout, items: [{ ...item, ...invalid }] }];
    expect(designSave.safeParse({ ...save, design: { ...design, layouts } }).success).toBe(false);
  }

  for (const invalid of [
    { layouts: [] },
    { layouts: Array(4).fill(layout) },
    { layouts: [{ name: '', items: [] }] },
    { layouts: [{ ...layout, items: [item, { ...item, id: item.id.toUpperCase() }] }] },
    { layouts: [{ ...layout, items: Array.from({ length: 25 }, () => ({ ...item, id: randomUUID() })) }] },
    { layouts: [{ ...layout, name: 'a'.repeat(49) }] },
    { note: ' leading' },
    { note: 'a\u202e' },
    { note: 'x'.repeat(301) },
    { note: 'x\nnext' },
    { selected: 2 },
    { decision: 'installed' },
    { aisle: 0 },
    { tolerance: 1.1 },
    { price: 1 },
  ]) {
    expect(designSave.safeParse({ ...save, design: { ...design, selected: 0, ...invalid } }).success).toBe(
      false,
    );
  }
});

it('retains twelve ordered decisions, checks the latest summary and never revives a clear', () => {
  let state = designState.parse(empty);
  for (let version = 0; version < 16; version++) {
    const next = designSave.parse({ ...save, version, design: { ...design, note: String(version) } });
    state = nextDesign(state, next);
    expect(nextDesign(state, next)).toBe(state);
  }

  expect(state.history.map((h) => h.version)).toEqual(Array.from({ length: 12 }, (_, i) => i + 5));
  expect(state.history.at(-1)).toEqual({ name: 'Galley', decision: 'preferred', note: '15', version: 16 });
  expect(designState.parse(state)).toEqual(state);
  for (const invalid of [
    { version: 15 },
    { history: [] },
    { history: state.history.slice().reverse() },
    { design: null },
    { design: { ...design, selected: 9 } },
  ]) {
    expect(designState.safeParse({ ...state, ...invalid }).success).toBe(false);
  }

  expect(() => nextDesign(state, designSave.parse({ ...save, scope: randomUUID(), version: 16 }))).toThrow(
    ConflictException,
  );
  const clear = designSave.parse({ ...save, version: 16, design: null });
  const cleared = nextDesign(state, clear);
  expect(cleared).toEqual({ ...empty, version: 17 });
  expect(nextDesign(cleared, clear)).toBe(cleared);
  expect(() => nextDesign(cleared, designSave.parse({ ...save, version: 16 }))).toThrow(ConflictException);
});

it('stores door choices and scoped links, and discloses only the selected proposal', () => {
  const door = {
    opening: 0,
    hinge: 'end',
    side: 'right',
    travel: 100,
    width: 0.8,
    height: 2,
    source: 'tape',
  };
  const objectId = 'f'.repeat(32);
  const linked = { ...item, observedId: objectId };
  const proposed = { ...layout, items: [linked], doors: [door] };
  const edit = { ...save, design: { ...design, layouts: [layout, proposed] } };
  const state = nextDesign(empty, designSave.parse(edit));
  const visit = {
    visitId: pair.after,
    revision: 1,
    aligned: true,
    frameId: 'c'.repeat(32),
    placeId: '3'.repeat(32),
    roomId: '4'.repeat(32),
    placeName: 'Home',
    roomName: 'Hall',
    observedAt: '2026-01-01T00:00:00Z',
    objects: [
      {
        objectId,
        label: 'Dishwasher',
        confirmed: true,
        positionM: [1, 0, 1] as [number, number, number],
        accuracyM: null,
        earth: null,
        evidenceId: null,
      },
    ],
  };
  const floor = { ...plan, frameId: visit.frameId, openings: [[0, 0, 1, 0]] };
  const base = { ...pair, grant: read.grant, version: 0 };
  const attach = dialoguePlans.parse({ ...base, plans: [plan, floor] });
  const original = { version: 0, turns: [] };
  const other = { ...visit, visitId: pair.before, frameId: 'e'.repeat(32) };
  expect(nextDialogue(original, attach, other, visit)).toMatchObject({ plans: [plan, floor] });
  for (const wrong of [other, { ...visit, aligned: false }, { ...visit, frameId: null }]) {
    expect(() => nextDialogue(original, attach, other, wrong)).toThrow(BadRequestException);
  }

  const independent = spatialPlan.parse(plan);
  const saved = nextDesign(empty, designSave.parse(save));
  expect(designReferencesMatch(saved.design!, independent, visit)).toBe(true);
  for (const invalid of [
    { ...floor, frameId: undefined },
    { ...floor, frameId: other.frameId },
    { ...floor, openings: [[0, 0, 0.01, 0]] },
  ]) {
    expect(designReferencesMatch(state.design!, spatialPlan.parse(invalid), visit)).toBe(false);
    expect(() => designPreview(state, invalid, visit, 'b')).toThrow(NotFoundException);
  }

  expect(() => designPreview(saved, plan, visit, 'b')).toThrow(NotFoundException);
  const { preview } = designPreview(state, floor, visit, 'b');
  expect(preview).toEqual({
    visitId: pair.after,
    revision: 1,
    frameId: visit.frameId,
    record: 'b',
    version: 1,
    plan: floor,
    doors: [door],
    items: [
      {
        kind: item.kind,
        x: item.x,
        z: item.z,
        width: item.width,
        height: item.height,
        depth: item.depth,
        projection: item.projection,
        open: true,
        rotation: 0,
        observedId: objectId,
      },
    ],
  });
  expect(() => designPreview(state, plan, visit, 'b')).toThrow(NotFoundException);
  for (const bad of [
    { aligned: false },
    { frameId: null },
    { objects: [] },
    { objects: [{ ...visit.objects[0], confirmed: false }] },
  ]) {
    expect(() => designPreview(state, floor, { ...visit, ...bad }, 'b')).toThrow(NotFoundException);
  }

  for (const change of [
    { doors: [door, door] },
    { doors: [{ ...door, travel: 181 }] },
    { doors: [{ ...door, opening: 128 }] },
    { items: [linked, { ...linked, id: randomUUID() }] },
    { items: [{ ...linked, observedId: 'foreign' }] },
  ]) {
    expect(
      designSave.safeParse({ ...save, design: { ...design, layouts: [layout, { ...proposed, ...change }] } })
        .success,
    ).toBe(false);
  }
});
