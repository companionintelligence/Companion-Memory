import { describe, expect, it } from 'vitest';

import { gapSummary, describeGap } from './PositionDifferences';
import { analyzeAlignment } from './visitAlignment';

type Snapshot = Parameters<typeof analyzeAlignment>[0];
const layout = [
  [0, 0, 0],
  [2, 0, 0],
  [0, 0, 3],
  [0, 2, 0],
  [1, 1, 1],
  [2, 2, 3],
];
function room(visitId: string, points: number[][], error: number | null = 0.01): Snapshot {
  return {
    visitId,
    placeId: 'home',
    roomId: 'room',
    aligned: false,
    frameId: null,
    objects: points.map((positionM, i) => ({
      label: 'Fixture ' + i,
      objectId: String(i),
      confirmed: true,
      positionM,
      accuracyM: error,
    })),
  };
}

const first = room('A', layout);
const second = room(
  'B',
  layout.map(([x = 0, y = 0, z = 0], i) => [3 - z, 8 + x + (i === 4 ? 0.54 : 0), 7 - y]),
);
const shared = { aligned: true, frameId: 'survey' };
describe('local visit alignment', () => {
  it('fits a proper 3D rotation with translation while holding the changed point out of the fit', () => {
    const original = JSON.stringify([first, second]);
    const result = analyzeAlignment(first, second);
    expect(result).toMatchObject({ mode: 'automatic', matched: 6, inliers: 5 });
    expect(result.rmsM).toBeLessThan(1e-8);
    expect(result.points.map((p) => p.status)).toEqual([
      'unverified',
      'unverified',
      'unverified',
      'unverified',
      'estimated',
      'unverified',
    ]);
    expect(result.points[4]?.distanceM).toBeCloseTo(0.54);
    expect(gapSummary(result)).toContain('possible change');
    expect(analyzeAlignment(first, { ...second, objects: [...second.objects].reverse() }).points).toEqual(
      result.points,
    );
    expect(JSON.stringify([first, second])).toEqual(original);
  });
  it('preserves shared frames and the original gaps when accuracy is unknown', () => {
    const a = { ...room('A', [[0, 0, 0]], null), ...shared },
      b = { ...room('B', [[0.093, 0, 0]], null), ...shared };
    const analysis = analyzeAlignment(a, b);
    expect(analysis.mode).toBe('shared');
    expect(analysis.points[0]).toMatchObject({ distanceM: 0.093, status: 'unverified', uncertaintyM: null });
    expect(gapSummary(analysis)).toContain('9.3 cm');
    expect(describeGap(analysis.points[0]!)).toContain('can’t confirm movement');
  });
  it('requires the shared-frame floor and a strict excess over both errors', () => {
    const a = { ...room('A', [[0, 0, 0]], 0.04), ...shared };
    const test = (x: number, error: number) =>
      analyzeAlignment(a, { ...room('B', [[x, 0, 0]], error), ...shared }).points[0]?.status;
    expect(test(0.149, 0.01)).toBe('within_error');
    expect(test(0.15, 0.11)).toBe('within_error');
    expect(test(0.15, 0.01)).toBe('moved');
  });
  it.each([0, 4])('withholds movement when control or target %i lacks accuracy', (idx) => {
    const analysis = analyzeAlignment(first, {
      ...second,
      objects: second.objects.map((p, i) => (i === idx ? { ...p, accuracyM: null } : p)),
    });
    expect(analysis.mode).toBe('automatic');
    expect(analysis.points.every((p) => p.status === 'unverified')).toBe(true);
  });
  it('ignores unconfirmed matches and refuses duplicate ids or an unrelated visit', () => {
    expect(
      analyzeAlignment(first, {
        ...second,
        objects: second.objects.map((p, i) => ({ ...p, confirmed: i !== 4 })),
      }).matched,
    ).toBe(5);
    for (const b of [
      first,
      { ...second, roomId: 'other' },
      { ...second, placeId: 'other' },
      { ...second, objects: [...second.objects, second.objects[0]!] },
    ]) {
      expect(analyzeAlignment(first, b).matched).toBe(0);
    }
  });
  it('does not infer a frame from sparse, repeated, reflected, collinear or rescaled points', () => {
    const rejected = (a: number[][], b = a) => {
      const fit = analyzeAlignment(room('a', a), room('b', b));
      expect(fit.toA).toBeNull();
      expect(fit.points.every((p) => p.distanceM === null && p.status === 'unverified')).toBe(true);
    };

    rejected(layout.slice(0, 3));
    rejected([...layout.slice(0, 3), layout[0]!, layout[1]!]);
    rejected(
      layout,
      layout.map(([x = 0, y = 0, z = 0]) => [-x, y, z]),
    );
    rejected(layout.map((_, i) => [i, 2 * i, 3 * i]));
    rejected(
      layout,
      layout.map((p) => p.map((n) => n * 1.1)),
    );
  });
});
