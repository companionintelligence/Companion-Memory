import { z } from 'zod';

import { visit, type Visit } from './visitImport';

const change = z.strictObject({
  objectId: z.string().regex(/^[0-9a-f]{32}$/),
  label: z.string().min(1).max(160),
  status: z.enum(['moved', 'within_error', 'unverified', 'only_before', 'only_after']),
  distanceM: z.number().finite().nonnegative().nullable(),
});
const response = z.strictObject({ before: visit, after: visit, changes: z.array(change).max(400) });
export type Comparison = z.infer<typeof response>;

export function comparableRooms(visits: Visit[]) {
  const groups = new Map<string, Visit[]>();
  for (const item of visits) {
    const key = item.placeId + '/' + item.roomId;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }

  return [...groups.entries()].flatMap(([key, items]) => {
    items.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
    const latest = items.at(-1)!;
    const earlier = items.filter((item) => Date.parse(item.observedAt) < Date.parse(latest.observedAt));

    return earlier.length ? [{ key, items, earlier, latest }] : [];
  });
}

function sameVisit(a: Visit, b: Visit) {
  return (
    a.visitId === b.visitId &&
    a.revision === b.revision &&
    a.placeId === b.placeId &&
    a.roomId === b.roomId &&
    Date.parse(a.observedAt) === Date.parse(b.observedAt)
  );
}

// A visit might have been edited, withdrawn or replaced while the picker
// was open. Never attach results or links to a different selection.
export function verifyComparison(input: unknown, earlier: Visit, later: Visit): Comparison {
  const result = response.parse(input);
  const { before, after, changes } = result;
  if (
    !sameVisit(before, earlier) ||
    !sameVisit(after, later) ||
    before.visitId === after.visitId ||
    before.roomId !== after.roomId ||
    before.placeId !== after.placeId ||
    Date.parse(before.observedAt) >= Date.parse(after.observedAt)
  ) {
    throw new Error('Visit selection changed');
  }

  const old = new Map(before.objects.map((item) => [item.objectId, item]));
  const recent = new Map(after.objects.map((item) => [item.objectId, item]));
  const expected = new Set([...old.keys(), ...recent.keys()]);
  const aligned = before.aligned && after.aligned && before.frameId === after.frameId;
  for (const item of changes) {
    const left = old.get(item.objectId);
    const right = recent.get(item.objectId);
    if (!expected.delete(item.objectId) || (right ?? left)?.label !== item.label) {
      throw new Error('Unknown or repeated sighting');
    }

    let status: Comparison['changes'][number]['status'] = 'unverified';
    let distance: number | null = null;
    if (!left || !right) {
      status = left ? 'only_before' : 'only_after';
    } else if (
      aligned &&
      left.confirmed &&
      right.confirmed &&
      left.positionM &&
      right.positionM &&
      left.accuracyM !== null &&
      right.accuracyM !== null
    ) {
      const [x, y, z] = left.positionM;
      const [a, b, c] = right.positionM;
      distance = Math.hypot(x - a, y - b, z - c);
      status = distance >= 0.15 && distance > left.accuracyM + right.accuracyM ? 'moved' : 'within_error';
    }

    if (
      item.status !== status ||
      (distance === null
        ? item.distanceM !== null
        : item.distanceM === null || Math.abs(item.distanceM - distance) > 1e-6)
    ) {
      throw new Error('Unsupported movement');
    }
  }

  if (expected.size) {
    throw new Error('Incomplete comparison');
  }

  return result;
}

// Fixed app origins. URL fragments carry only opaque selectors, never a
// login, Memory origin, room name, coordinates or a publication grant.
export function viewerLinks({ before, after }: Comparison) {
  const fragment = '#spatial?before=' + before.visitId + '&after=' + after.visitId;

  return [
    { app: 'Compass', href: 'https://xr.ci.computer/' + fragment },
    { app: 'Atlas', href: 'https://atlas.ci.computer/' + fragment },
    { app: 'Avatar', href: 'https://avatar.ci.computer/?visits' + fragment },
  ];
}
