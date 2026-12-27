import { z } from 'zod';

import { visit, type Visit, type Choice } from './visitImport';

const change = z.strictObject({
  objectId: z.string().regex(/^[0-9a-f]{32}$/),
  label: z.string().min(1).max(160),
  status: z.enum(['moved', 'within_error', 'unverified', 'only_before', 'only_after']),
  distanceM: z.number().finite().nonnegative().nullable(),
});
const response = z.strictObject({ before: visit, after: visit, changes: z.array(change).max(400) });
export type Comparison = z.infer<typeof response>;

export function comparableRooms(visits: Choice[]) {
  const groups = new Map<string, Choice[]>();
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

function sameVisit(a: Visit, b: Choice) {
  return (
    a.visitId === b.visitId &&
    a.revision === b.revision &&
    a.placeId === b.placeId &&
    a.roomId === b.roomId &&
    a.placeName === b.placeName &&
    a.roomName === b.roomName &&
    a.objects.length === ('objectCount' in b ? b.objectCount : b.objects.length) &&
    Date.parse(a.observedAt) === Date.parse(b.observedAt)
  );
}

// A visit might have been edited, withdrawn or replaced while the picker
// was open. Never attach results or links to a different selection.
export function verifyComparison(input: unknown, earlier: Choice, later: Choice): Comparison {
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

  const expected = new Map(compareEvidence(before, after).changes.map((item) => [item.objectId, item]));
  for (const item of changes) {
    const wanted = expected.get(item.objectId);
    if (!wanted || wanted.label !== item.label) {
      throw new Error('Unknown or repeated sighting');
    }

    expected.delete(item.objectId);
    if (
      wanted.status !== item.status ||
      (wanted.distanceM === null
        ? item.distanceM !== null
        : item.distanceM === null || Math.abs(wanted.distanceM - item.distanceM) > 1e-6)
    ) {
      throw new Error('Unsupported movement');
    }
  }

  if (expected.size) {
    throw new Error('Incomplete comparison');
  }

  return result;
}

// Used for both a validated, unsaved Scan file and a signed-in server comparison.
export function compareEvidence(before: Visit, after: Visit): Comparison {
  if (
    before.visitId === after.visitId ||
    before.roomId !== after.roomId ||
    before.placeId !== after.placeId ||
    !(Date.parse(before.observedAt) < Date.parse(after.observedAt))
  ) {
    throw new Error('Visit selection changed');
  }

  const old = new Map(before.objects.map((item) => [item.objectId, item]));
  const recent = new Map(after.objects.map((item) => [item.objectId, item]));
  const expected = new Set([...old.keys(), ...recent.keys()]);
  const aligned =
    before.aligned && after.aligned && before.frameId !== null && before.frameId === after.frameId;
  const changes: Comparison['changes'] = [];
  for (const objectId of expected) {
    const left = old.get(objectId);
    const right = recent.get(objectId);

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

    changes.push({ objectId, label: (right ?? left)!.label, status, distanceM: distance });
  }

  return { before, after, changes };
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
