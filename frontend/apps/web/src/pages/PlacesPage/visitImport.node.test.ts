import { describe, expect, it } from 'vitest';

import { checkReceipt, visitFile } from './visitImport';

const visit = {
  placeId: '1'.repeat(32),
  roomId: '2'.repeat(32),
  frameId: '3'.repeat(32),
  aligned: true,
  placeName: 'Workshop',
  roomName: 'Bench',
  revision: 1,
  objects: [
    {
      objectId: '4'.repeat(32),
      label: 'Drill',
      positionM: [1, 0, 1],
      confirmed: true,
      accuracyM: 0.05,
      earth: null,
      evidenceId: null,
    },
  ],
};
const before = { ...visit, visitId: '5'.repeat(32), observedAt: '2026-10-02T00:00:00Z' };
const after = { ...visit, visitId: '6'.repeat(32), observedAt: '2026-10-03T00:00:00Z' };
const pair = { schema: 'companion.visits.v1', visits: [before, after] };
describe('Reviewed visit handoff', () => {
  it('only accepts two ordered visits in one room without private media', () => {
    expect(visitFile.parse(pair)).toEqual(pair);
    for (const bad of [
      before,
      { ...after, roomId: '7'.repeat(32) },
      { ...after, photo: 'private' },
      { ...after, observedAt: '2026-10-03T00:00Z' },
      { ...after, objects: [{ ...after.objects[0], token: 'private' }] },
      { ...after, objects: after.objects.concat(after.objects) },
    ]) {
      expect(visitFile.safeParse({ ...pair, visits: [before, bad] }).success).toBe(false);
    }

    expect(visitFile.safeParse({ ...pair, visits: [after, before] }).success).toBe(false);
  });
  it('matches both visit IDs and revisions before telling Scan that the save succeeded', () => {
    const file = visitFile.parse(pair);
    const visits = file.visits.map(({ visitId, revision }) => ({ visitId, revision }));
    expect(checkReceipt({ visits }, file)).toEqual({ visits });
    for (const bad of [[visits[0]], [...visits].reverse(), [visits[0], { ...visits[1], revision: 2 }]]) {
      expect(() => checkReceipt({ visits: bad }, file)).toThrow();
    }
  });
});
