// Local, read-only registration of validated companion.visits.v1 pairs.
// A measured shared frame is authoritative. Never realign visits by
// treating the objects being compared as if they were surveyed control points.
type Vec = [number, number, number];
type Position = readonly number[];
type Transform = (p: Position) => Vec;
type Observation = {
  objectId: string;
  label: string;
  confirmed: boolean;
  positionM: Position | null;
  accuracyM: number | null;
};
type Snapshot = {
  placeId: string;
  roomId: string;
  visitId: string;
  aligned: boolean;
  frameId: string | null;
  objects: readonly Observation[];
};
export type AlignedPoint = {
  objectId: string;
  label: string;
  a: Vec;
  b: Vec | null;
  distanceM: number | null;
  uncertaintyM: number | null;
  status: 'moved' | 'within_error' | 'estimated' | 'unverified';
};
export type Alignment = {
  mode: 'shared' | 'automatic' | 'insufficient' | 'ambiguous';
  matched: number;
  inliers: number;
  rmsM: number | null;
  points: AlignedPoint[];
  toA: Transform | null;
};
type Match = { objectId: string; label: string; a: Vec; b: Vec; error: number | null };
const copy = (p: Position): Vec => [p[0]!, p[1]!, p[2]!];
const sub = (u: Position, v: Vec): Vec => [u[0]! - v[0], u[1]! - v[1], u[2]! - v[2]];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const lengthM = (a: Vec) => Math.hypot(...a);
const distance = (a: Vec, b: Vec) => lengthM(sub(a, b));
const baseline = 0.15;
// A fit tolerance is a registration gate, never a manufactured accuracy.
const tolerance = 0.06;

function center(points: Match[], side: 'a' | 'b'): Vec {
  const sum: Vec = [0, 0, 0];
  for (const p of points) {
    sum[0] += p[side][0];
    sum[1] += p[side][1];
    sum[2] += p[side][2];
  }

  return [sum[0] / points.length, sum[1] / points.length, sum[2] / points.length];
}

// Horn's rigid absolute orientation. Jacobi diagonalization of the symmetric
// 4x4 quaternion matrix gives the largest algebraic eigenvalue, including
// half turns. A unit quaternion cannot rescale or mirror a room.
function rigid(points: Match[]): Transform {
  const ca = center(points, 'a'),
    cb = center(points, 'b');
  let xx = 0,
    xy = 0,
    xz = 0,
    yx = 0,
    yy = 0,
    yz = 0,
    zx = 0,
    zy = 0,
    zz = 0;
  for (const p of points) {
    const [x, y, z] = sub(p.b, cb),
      [i, j, k] = sub(p.a, ca);
    xx += x * i;
    xy += x * j;
    xz += x * k;
    yx += y * i;
    yy += y * j;
    yz += y * k;
    zx += z * i;
    zy += z * j;
    zz += z * k;
  }

  const m = [
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, yy - xx - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, zz - xx - yy],
  ];
  const q = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  for (let sweep = 0; sweep < 12; sweep++) {
    let changed = false;
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 4; j++) {
        const a = m[i]!,
          b = m[j]!;
        if (Math.abs(a[j]!) < 1e-13 * (1 + Math.abs(a[i]!) + Math.abs(b[j]!))) {
          continue;
        }

        changed = true;
        const angle = 0.5 * Math.atan2(2 * a[j]!, a[i]! - b[j]!);
        const c = Math.cos(angle),
          s = Math.sin(angle);
        for (const row of q.concat(m)) {
          const u = row[i]!,
            v = row[j]!;
          row[i] = c * u + s * v;
          row[j] = c * v - s * u;
        }

        for (let k = 0; k < 4; k++) {
          const u = a[k]!,
            v = b[k]!;
          a[k] = c * u + s * v;
          b[k] = c * v - s * u;
        }

        a[j] = 0;
        b[i] = 0;
      }
    }

    if (!changed) {
      break;
    }
  }

  let best = 0;
  for (let i = 1; i < 4; i++) {
    if (m[i]![i]! > m[best]![best]!) {
      best = i;
    }
  }

  const w = q[0]![best]!,
    axis: Vec = [q[1]![best]!, q[2]![best]!, q[3]![best]!];

  return (position) => {
    const v = sub(position, cb),
      r = cross(axis, v),
      t = cross(axis, r);

    return [
      ca[0] + v[0] + 2 * (w * r[0] + t[0]),
      ca[1] + v[1] + 2 * (w * r[1] + t[1]),
      ca[2] + v[2] + 2 * (w * r[2] + t[2]),
    ];
  };
}

function spread(p: Vec, q: Vec, r: Vec) {
  const u = sub(q, p),
    v = sub(r, p);
  const longest = Math.max(lengthM(u), lengthM(v), distance(q, r));

  return longest >= 0.5 && lengthM(cross(u, v)) / longest >= Math.max(0.2, 0.05 * longest);
}

function stable(a: Match, b: Match, c: Match) {
  return spread(a.a, b.a, c.a) && spread(a.b, b.b, c.b);
}

function consistent(p: Match, q: Match) {
  return Math.abs(distance(p.a, q.a) - distance(p.b, q.b)) <= 2 * tolerance;
}

type Fit = { transform: Transform; support: Match[]; rms: number };
function score(matches: Match[], transform: Transform): Fit {
  const support: Match[] = [];
  let cost = 0;
  for (const item of matches) {
    const d = distance(item.a, transform(item.b));
    if (d <= tolerance) {
      support.push(item);
      cost += d * d;
    }
  }

  return { transform, support, rms: Math.sqrt(cost / Math.max(1, support.length)) };
}

// Require independent control positions in both frames. Several labels at
// one corner cannot supply redundancy. Check the span of the refined set,
// not just the initial triangle, and reject materially inconsistent scale.
function controls(points: Match[]) {
  const distinct: Match[] = [];
  for (const p of points) {
    if (distinct.some((q) => distance(q.a, p.a) < 0.1 || distance(q.b, p.b) < 0.1)) {
      return false;
    }

    distinct.push(p);
  }

  if (distinct.length < 4) {
    return false;
  }

  const ca = center(points, 'a'),
    cb = center(points, 'b');
  let sa = 0,
    sb = 0;
  let left = points[0]!,
    right = left;
  for (const p of points) {
    const a = sub(p.a, ca),
      b = sub(p.b, cb);
    sa += dot(a, a);
    sb += dot(b, b);
    if (lengthM(a) > distance(left.a, ca)) {
      left = p;
    }
  }

  for (const p of points) {
    if (distance(p.a, left.a) > distance(right.a, left.a)) {
      right = p;
    }
  }

  const ratio = Math.sqrt(sa / sb);

  return ratio >= 1 / 1.03 && ratio <= 1.03 && points.some((p) => stable(left, right, p));
}

// Bound work for the 200-point wire format. Sample by spatial extent in A,
// with deterministic ID ordering. Every hypothesis is scored on ALL matches.
function sample(matches: Match[]) {
  if (matches.length <= 16) {
    return matches;
  }

  const pool = matches.slice(),
    chosen: Match[] = [];
  const distances = new Map<Match, number>();
  let last = center(matches, 'a');
  while (chosen.length < 16) {
    let best = 0,
      max = -1;
    for (const [i, p] of pool.entries()) {
      const d = Math.min(distances.get(p) ?? Infinity, distance(p.a, last));
      distances.set(p, d);
      if (d > max) {
        max = d;
        best = i;
      }
    }

    const p = pool.splice(best, 1)[0]!;
    chosen.push(p);
    last = p.a;
  }

  return chosen;
}

function estimate(matches: Match[]): Fit | 'insufficient' | 'ambiguous' {
  if (matches.length < 4) {
    return 'insufficient';
  }

  const seeds = sample(matches);
  const needed = Math.max(4, Math.ceil(matches.length * 0.7));
  const sets = new Set<string>(),
    refinedSets = new Set<string>();
  const fits: Fit[] = [];
  let spreadFound = false;
  for (let i = 0; i < seeds.length - 2; i++) {
    for (let j = i + 1; j < seeds.length - 1; j++) {
      for (let k = j + 1; k < seeds.length; k++) {
        const a = seeds[i]!,
          b = seeds[j]!,
          c = seeds[k]!;
        if (!stable(a, b, c)) {
          continue;
        }

        spreadFound = true;
        if (!consistent(a, b) || !consistent(a, c) || !consistent(b, c)) {
          continue;
        }

        const initial = score(matches, rigid([a, b, c]));
        if (initial.support.length < needed) {
          continue;
        }

        const key = JSON.stringify(initial.support.map((p) => p.objectId));
        if (sets.has(key)) {
          continue;
        }

        sets.add(key);
        const refined = score(matches, rigid(initial.support));
        if (refined.support.length < needed) {
          continue;
        }

        const refinedKey = JSON.stringify(refined.support.map((p) => p.objectId));
        if (refinedSets.has(refinedKey)) {
          continue;
        }

        refinedSets.add(refinedKey);
        const final = score(matches, rigid(refined.support));
        if (
          final.support.length < needed ||
          final.support.some((p, n) => p !== refined.support[n]) ||
          final.support.length !== refined.support.length ||
          final.rms > 0.04 ||
          !controls(final.support)
        ) {
          continue;
        }

        // Reject an apparent mirror when even the outliers preserve all ranges.
        if (
          matches.some(
            (p) =>
              distance(p.a, final.transform(p.b)) >= baseline && final.support.every((q) => consistent(p, q)),
          )
        ) {
          continue;
        }

        fits.push(final);
      }
    }
  }

  fits.sort((a, b) => b.support.length - a.support.length || a.rms - b.rms);
  const best = fits[0];
  if (!best) {
    return spreadFound ? 'ambiguous' : 'insufficient';
  }

  for (const other of fits) {
    if (other.support.length < best.support.length - 1) {
      break;
    }

    if (matches.some((p) => distance(best.transform(p.b), other.transform(p.b)) > tolerance)) {
      return 'ambiguous';
    }
  }

  return best;
}

function usable(v: Observation) {
  return (
    v.confirmed === true &&
    v.positionM?.length === 3 &&
    v.positionM.every((n) => Number.isFinite(n) && Math.abs(n) <= 1e6)
  );
}

function bound(n: number | null): n is number {
  return n !== null && Number.isFinite(n) && n >= 0;
}

export function analyzeAlignment(before: Snapshot, after: Snapshot): Alignment {
  const empty: Alignment = {
    mode: 'insufficient',
    matched: 0,
    inliers: 0,
    rmsM: null,
    points: [],
    toA: null,
  };
  if (
    !before.placeId ||
    !before.roomId ||
    before.placeId !== after.placeId ||
    before.roomId !== after.roomId ||
    !before.visitId ||
    !after.visitId ||
    before.visitId === after.visitId
  ) {
    return empty;
  }

  for (const visit of [before, after]) {
    if (
      visit.objects.length > 200 ||
      visit.objects.some((o) => !o.objectId) ||
      new Set(visit.objects.map((o) => o.objectId)).size !== visit.objects.length
    ) {
      return empty;
    }
  }

  const right = new Map(after.objects.map((o) => [o.objectId, o]));
  const matches: Match[] = [];
  for (const l of before.objects) {
    const r = right.get(l.objectId);
    if (!r || !usable(l) || !usable(r)) {
      continue;
    }

    const error = bound(l.accuracyM) && bound(r.accuracyM) ? l.accuracyM + r.accuracyM : null;
    matches.push({
      objectId: l.objectId,
      label: r.label,
      a: copy(l.positionM!),
      b: copy(r.positionM!),
      error,
    });
  }

  const shared =
    before.aligned === true && after.aligned === true && !!before.frameId && before.frameId === after.frameId;
  if (!matches.length && !shared) {
    return empty;
  }

  const fit = shared
    ? null
    : estimate(
        matches.slice().sort((l, r) => (l.objectId < r.objectId ? -1 : l.objectId > r.objectId ? 1 : 0)),
      );
  const mode = shared ? 'shared' : typeof fit === 'string' ? fit : 'automatic';
  const automatic = typeof fit === 'object' ? fit : null;
  const toA = shared ? copy : (automatic?.transform ?? null);
  const support = automatic?.support ?? [];
  const maxError = support.reduce((n, p) => Math.max(n, p.error ?? Infinity), 0);
  const anchorError = automatic
    ? maxError + Math.max(...support.map((p) => distance(p.a, automatic.transform(p.b))))
    : 0;
  const ca: Vec = support.length ? center(support, 'a') : [0, 0, 0],
    cb: Vec = support.length ? center(support, 'b') : [0, 0, 0];
  const radius = Math.max(0, ...support.map((p) => distance(p.a, ca)));
  const points = matches.map((p): AlignedPoint => {
    const b = toA?.(p.b) ?? null;
    const distanceM = b ? distance(p.a, b) : null;
    const uncertaintyM =
      p.error === null || !Number.isFinite(anchorError) || !toA ? null : p.error + anchorError;
    let status: AlignedPoint['status'] = 'unverified';
    if (distanceM !== null && uncertaintyM !== null) {
      if (shared) {
        status = distanceM >= baseline && distanceM > uncertaintyM ? 'moved' : 'within_error';
      } else if (
        automatic &&
        !support.includes(p) &&
        distanceM > baseline + uncertaintyM &&
        Math.max(distance(p.a, ca), distance(p.b, cb)) <= 3 * radius &&
        support.filter((q) => !consistent(p, q)).length >= 2
      ) {
        // The candidate contributed nothing to the final fit. Agreement among
        // other objects is not proof that those objects stayed fixed.
        status = 'estimated';
      }
    }

    return { objectId: p.objectId, label: p.label, a: p.a, b, distanceM, uncertaintyM, status };
  });

  return {
    mode,
    matched: matches.length,
    inliers: shared ? matches.length : support.length,
    rmsM: automatic?.rms ?? null,
    points,
    toA,
  };
}
