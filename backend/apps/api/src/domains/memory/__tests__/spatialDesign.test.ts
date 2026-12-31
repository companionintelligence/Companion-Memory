import { randomUUID } from 'node:crypto';

import { ConflictException } from '@nestjs/common';

import { designRead, designSave, designState, nextDesign } from '../spatialDesign';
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
