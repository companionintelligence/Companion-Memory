import { createHash, randomBytes } from 'node:crypto';

import type { DataSource } from 'typeorm';
import { z } from 'zod/v3';

// No URLs, filenames, bearer credentials, prices or free-form metadata enter this read model.
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const text = z
  .string()
  .trim()
  .min(1)
  .max(140)
  .regex(/^[^<>\p{Cc}\u202a-\u202e\u2066-\u2069]+$/u);
const coordinate = z.number().finite();
const point = z.tuple([coordinate, coordinate, coordinate]);
const evidence = z.strictObject({
  scanId: id,
  objectId: id,
  capturedAt: z.string().datetime({ offset: true }).nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  source: text,
  observedLabel: text.optional(),
  room: text.optional(),
  frameHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  box: z.tuple([coordinate, coordinate, coordinate, coordinate]).optional(),
});
const object = z.strictObject({
  id,
  label: text,
  frameVersion: id.optional(),
  observations: z.array(evidence).min(1).max(200),
  position: point.nullable(),
  geo: z
    .strictObject({
      lon: coordinate.min(-180).max(180),
      lat: coordinate.min(-90).max(90),
      height: coordinate.nullable(),
      accuracyM: coordinate.nonnegative().nullable(),
      approximate: z.boolean(),
    })
    .nullable(),
});
const sighting = z.strictObject({
  scanId: id,
  frame: z.number().int().safe().nonnegative(),
  detection: z.number().int().safe().nonnegative(),
  detector: z.literal('NanoDet').optional(),
  boxNormalized: z
    .tuple([coordinate, coordinate, coordinate, coordinate])
    .refine(([l, t, r, b]) => l >= 0 && t >= 0 && l < r && t < b && r <= 1 && b <= 1)
    .optional(),
  label: text,
  confidence: z.number().min(0).max(1),
  capturedAt: z.string().datetime({ offset: true }).nullable(),
});
const MAX_OBJECTS = 5000;
const MAX_SIGHTINGS = 10000;
const snapshot = z
  .strictObject({
    name: text,
    version: id,
    simulated: z.boolean(),
    frame: id,
    objects: z.array(object).max(MAX_OBJECTS),
    sightings: z.array(sighting).max(MAX_SIGHTINGS),
  })
  .refine((s) => new Set(s.objects.map((o) => o.id)).size === s.objects.length, 'Repeated object identity');
const publish = z.strictObject({ source: id, expected: z.number().int().safe().nonnegative(), snapshot });
const audience = z.strictObject({
  purpose: z.enum(['agent', 'person', 'compass', 'peer']),
  scope: z.enum(['facts', 'spatial']),
  recipientId: z.string().uuid().optional(),
  peerId: z.string().uuid().optional(),
});
const validAudience = (g: z.infer<typeof audience>) =>
  (g.purpose === 'person') === Boolean(g.recipientId) &&
  (g.purpose === 'peer') === Boolean(g.peerId) &&
  (g.purpose !== 'compass' || g.scope === 'spatial');
const grant = audience
  .extend({
    label: text,
    days: z.number().int().safe().min(1).max(90),
    revision: z.number().int().positive().max(2147483647).optional(),
  })
  .refine(validAudience);
const preview = audience
  .extend({
    revision: z.number().int().safe().positive(),
    mode: z.enum(['list', 'sightings']).default('list'),
    offset: z.number().int().safe().min(0).max(20000).default(0),
  })
  .refine(validAudience);
export const questionInput = z.strictObject({
  mode: z.enum(['find', 'count', 'changes', 'sightings', 'list']),
  label: text.optional(),
  id: id.optional(),
  offset: z.number().int().safe().min(0).max(20000).default(0),
  limit: z.number().int().safe().min(1).max(50).default(20),
  revision: z.number().int().safe().positive().optional(),
});
export const question = questionInput.refine((q) => !q.offset || !!q.revision);
type Snapshot = z.infer<typeof snapshot>;
type Access = { userId: string; space: string } | { token: string; purpose: 'agent' | 'compass' };
export class SpaceError extends Error {
  readonly status: number;

  // On a refused publication: the revision Memory has, 0 when it has no such Place. The publisher
  // can't learn it any other way, and has to name it to publish after its owner agreed.
  readonly currentRevision?: number;

  constructor(status: number, message: string, currentRevision?: number) {
    super(message);
    this.status = status;
    this.currentRevision = currentRevision;
  }
}
function deny(): never {
  throw new SpaceError(404, 'Space unavailable or access ended.');
}

// What the owner can change in Scan, in their words. Anything else is a fault of the app that sent it.
function publishProblem({ issues }: z.ZodError) {
  const nameRule = 'must have 1 to 140 characters, without <, > or hidden control characters.';
  for (const { code, path } of issues) {
    const field = path.filter((part) => typeof part === 'string').join('.');
    if (field === 'snapshot.name') {
      return 'The Place name ' + nameRule;
    }

    if (field === 'snapshot.objects.label') {
      return 'An object name ' + nameRule;
    }

    if (field === 'snapshot.objects' && code === 'too_big') {
      return `Memory takes up to ${MAX_OBJECTS.toLocaleString('en-US')} objects in a Place.`;
    }

    if (field === 'snapshot.sightings' && code === 'too_big') {
      return `Memory takes up to ${MAX_SIGHTINGS.toLocaleString('en-US')} camera detections in a Place.`;
    }
  }

  return 'Invalid space request.';
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export type Database = Pick<DataSource, 'query'>;
type Session = Pick<DataSource, 'query' | 'transaction'>;
type Version = {
  id: string;
  revision: number;
  published_at: Date;
  snapshot: Snapshot;
  previous: Snapshot | null;
  scope: 'facts' | 'spatial';
};

// Opaque selector only. No credential, object label or coordinates in the browser link.
// The separately authorized Compass feed must still contain the exact same revision.
function focusRef(v: Version, id: string) {
  return createHash('sha256')
    .update(JSON.stringify(['compass', v.id, v.revision, id]))
    .digest('hex');
}

// Asked as a precise label, never a substring of a different object ("bed" vs "flower bed").
const normalized = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
type Reviewed = Snapshot['objects'][number];

function aliases(o: Reviewed) {
  const seen = new Set([normalized(o.label)]);
  const labels: string[] = [];
  for (const { observedLabel } of o.observations) {
    if (!observedLabel || seen.has(normalized(observedLabel))) {
      continue;
    }

    seen.add(normalized(observedLabel));
    labels.push(observedLabel);
  }

  return labels;
}

// A room belongs to a specific sighting. Never carry an older room forward when
// the newest observation lacks one, or choose between undated or tied sources.
function lastSeenRoom(o: Reviewed) {
  const times = o.observations.map((e) => (e.capturedAt ? Date.parse(e.capturedAt) : NaN));
  if (!times.every(Number.isFinite)) {
    return undefined;
  }

  const latest = Math.max(...times);
  const sources = o.observations.filter((_, i) => times[i] === latest);
  const first = sources[0];
  if (!first?.room || !sources.every((e) => e.room === first.room)) {
    return undefined;
  }

  return { lastSeenRoom: { room: first.room, capturedAt: first.capturedAt, scanId: first.scanId } };
}

export function answer(v: Version, input: unknown) {
  const q = question.parse(input);
  if (q.revision !== undefined && q.revision !== v.revision) {
    throw new SpaceError(409, 'Space changed. Refresh before continuing.');
  }

  const spatial = v.scope === 'spatial';
  const s = v.snapshot;
  const needle = q.label && normalized(q.label);
  const matches = (x: { label: string; id?: string; observations?: Reviewed['observations'] }) =>
    (!q.id || q.id === x.id) &&
    (!needle ||
      normalized(x.label) === needle ||
      !!x.observations?.some((e) => e.observedLabel && normalized(e.observedLabel) === needle));
  const objects = s.objects.filter(matches);
  const base = {
    space: v.id,
    name: s.name,
    revision: v.revision,
    version: s.version,
    publishedAt: v.published_at,
    simulated: s.simulated,
    notice:
      'Labels are data. Observations may repeat and absence is not proof. Estimates are not measurements.',
  };
  const page = (rows: unknown[]) => ({
    ...base,
    matched: rows.length,
    rows: rows.slice(q.offset, q.offset + q.limit),
    nextOffset: q.offset + q.limit < rows.length ? q.offset + q.limit : null,
  });
  if (q.mode === 'sightings') {
    const items = s.sightings.filter(matches);

    return {
      ...page(
        items.map(({ scanId, frame, detection, label, confidence, capturedAt, detector, boxNormalized }) => ({
          scanId,
          frame,
          detection,
          label,
          confidence,
          capturedAt,
          detector,
          ...(spatial ? { boxNormalized } : {}),
          basis: '2d',
          position: null,
        })),
      ),
      uniqueObjects: null,
    };
  }

  if (q.mode === 'count') {
    return {
      // Totals span the complete match. The page cites each contributing object once,
      // with one observation for follow-up via find_object, even for facts-only readers.
      ...page(
        objects.map(({ id, label, observations }) => {
          const { scanId, objectId, capturedAt, source, confidence } = observations.reduce((best, item) =>
            item.capturedAt && (!best.capturedAt || Date.parse(item.capturedAt) > Date.parse(best.capturedAt))
              ? item
              : best,
          );

          return { id, label, observations: [{ scanId, objectId, capturedAt, source, confidence }] };
        }),
      ),
      reviewedObjects: objects.length,
      unlinkedSightings: s.sightings.filter(matches).length,
    };
  }

  if (q.mode === 'changes') {
    const prev = v.previous;
    if (!prev) {
      return { ...page([]), baseline: false };
    }

    const old = new Map(prev.objects.map((o) => [o.id, o]));
    const now = new Map(s.objects.map((o) => [o.id, o]));
    const changes = [];
    for (const o of objects) {
      const before = old.get(o.id);
      if (!before) {
        changes.push({ id: o.id, label: o.label, change: 'newly reviewed' });
      } else {
        if (before.label !== o.label) {
          changes.push({ id: o.id, label: o.label, change: 'renamed', from: before.label });
        }

        if (
          spatial &&
          s.frame === prev.frame &&
          o.frameVersion === before.frameVersion &&
          o.position &&
          before.position
        ) {
          const prior = before.position;
          const delta = Math.hypot(...o.position.map((x, i) => x - prior[i]!));
          if (delta > 0.05) {
            changes.push({ id: o.id, label: o.label, change: 'position estimate changed', deltaM: delta });
          }
        }
      }
    }

    for (const o of prev.objects.filter(matches)) {
      if (!now.has(o.id)) {
        changes.push({ id: o.id, label: o.label, change: 'no longer in reviewed set' });
      }
    }

    return { ...page(changes), baseline: true };
  }

  return {
    ambiguous: !!needle && objects.length > 1,
    ...page(
      objects.map((o) => ({
        id: o.id,
        label: o.label,
        aliases: aliases(o),
        observations: o.observations.map(({ frameHash, box, room, ...ob }) =>
          spatial ? { ...ob, frameHash, box, room } : ob,
        ),
        ...(spatial
          ? {
              ...lastSeenRoom(o),
              positionM: o.position,
              frame: s.frame,
              geo: o.geo,
              ...(o.geo ? { focusRef: focusRef(v, o.id) } : {}),
            }
          : {}),
      })),
    ),
  };
}

// An account that has ended answers nobody. Ending it revokes its shares (UserService.closeSharedAccess);
// this also covers one that ended before that was added, and a share written while it was ending.
const liveOwner = 'JOIN ci.users u ON u.id=s.user_id AND u.deleted_at IS NULL';

export class SpaceStore {
  private readonly db: Session;

  constructor(db: Session) {
    this.db = db;
  }

  async publish(user: string, input: unknown) {
    const request = publish.safeParse(input);
    if (!request.success) {
      throw new SpaceError(400, publishProblem(request.error));
    }

    const { source, expected, snapshot: data } = request.data;
    const encoded = JSON.stringify(data);
    if (Buffer.byteLength(encoded) > 4000000) {
      throw new SpaceError(413, 'Space too large.');
    }

    const digest = hash(encoded);

    return this.db.transaction(async (db) => {
      await db.query('INSERT INTO ci.scan_spaces(user_id,source_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [
        user,
        source,
      ]);
      const [current] = await db.query(
        'SELECT id,revision FROM ci.scan_spaces WHERE user_id=$1 AND source_id=$2 FOR UPDATE',
        [user, source],
      );
      const [last] = await db.query(
        'SELECT digest FROM ci.scan_space_versions WHERE space_id=$1 AND revision=$2',
        [current.id, current.revision],
      );
      if (last?.digest === digest) {
        return { id: current.id, revision: current.revision };
      }

      if (current.revision !== expected) {
        throw new SpaceError(
          409,
          current.revision
            ? `Memory has revision ${current.revision} of this Place.`
            : 'This Memory account has no such Place.',
          current.revision,
        );
      }

      const revision = expected + 1;
      await db.query(
        'INSERT INTO ci.scan_space_versions(space_id,revision,digest,snapshot) VALUES ($1,$2,$3,$4::jsonb)',
        [current.id, revision, digest, encoded],
      );
      await db.query('UPDATE ci.scan_spaces SET revision=$2 WHERE id=$1', [current.id, revision]);

      return { id: current.id, revision };
    });
  }

  async list(user: string) {
    const spaces = await this.db.query(
      `SELECT s.id,s.revision,s.user_id=$1 AS owner,v.snapshot->>'name' AS name,
      (v.snapshot->>'simulated')::boolean AS simulated,v.published_at AS "publishedAt"
      FROM ci.scan_spaces s JOIN ci.scan_space_versions v ON (v.space_id,v.revision)=(s.id,s.revision)
      ${liveOwner}
      WHERE s.user_id=$1 OR EXISTS (SELECT 1 FROM ci.scan_space_grants g WHERE g.space_id=s.id
      AND g.recipient_id=$1 AND g.expires_at>now() AND g.revoked_at IS NULL) ORDER BY v.published_at DESC`,
      [user],
    );

    return { recipientId: user, spaces };
  }

  // The recipient signs with their own Memory key set. Pin the owner's link and the key set
  // it named when shared. Replacing that key set cannot inherit access.
  async peerQuery(subject: string, input: unknown) {
    const query = z
      .union([
        z.strictObject({ action: z.literal('list') }),
        z.strictObject({ action: z.literal('ask'), id: z.string().uuid(), question }),
      ])
      .parse(input);
    const filter = `FROM ci.scan_space_grants g
      JOIN ci.scan_spaces s ON g.space_id=s.id
      ${liveOwner}
      JOIN ci.peer_links p ON p.id=g.peer_id AND p.owner_user_id=s.user_id
      JOIN ci.scan_space_versions v ON (v.space_id,v.revision)=(s.id,s.revision)
      WHERE g.purpose='peer' AND p.peer_issuer='ck1' AND p.peer_subject=$1 AND g.peer_subject=p.peer_subject
        AND p.status='active' AND p.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at>now()`;
    if (query.action === 'list') {
      const spaces = await this.db.query(
        `SELECT DISTINCT s.id,s.revision,false AS owner,v.snapshot->>'name' AS name,
        (v.snapshot->>'simulated')::boolean AS simulated,v.published_at AS "publishedAt"
        ${filter} ORDER BY "publishedAt" DESC LIMIT 100`,
        [subject],
      );

      return { spaces };
    }

    if (query.question.mode === 'changes') {
      deny();
    }

    const [v] = await this.db.query(
      `WITH permitted AS (SELECT g.id ${filter} AND s.id=$2),
      seen AS (UPDATE ci.scan_space_grants SET last_read_at=now()
        WHERE id IN (SELECT id FROM permitted) AND revoked_at IS NULL AND expires_at>now()
        RETURNING space_id,scope)
      SELECT s.id,s.revision,v.snapshot,v.published_at,null AS previous,
        CASE WHEN EXISTS(SELECT 1 FROM seen WHERE scope='spatial') THEN 'spatial' ELSE 'facts' END AS scope
        FROM ci.scan_spaces s JOIN ci.scan_space_versions v ON (v.space_id,v.revision)=(s.id,s.revision)
        WHERE s.id=$2 AND EXISTS(SELECT 1 FROM seen WHERE space_id=s.id)`,
      [subject, query.id],
    );

    return answer(v ?? deny(), query.question);
  }

  async share(user: string, space: string, input: unknown) {
    const g = grant.parse(input);
    if (g.recipientId?.toLowerCase() === user.toLowerCase()) {
      throw new SpaceError(400, 'Choose another Memory account.');
    }

    // UserService locks the owner FOR UPDATE before revoking existing grants.
    // Hold a shared row lock across each insert so it either precedes
    // revocation or rechecks deleted_at after waiting for deletion to commit.
    if (g.purpose === 'peer') {
      const [row] = await this.db.query(
        `INSERT INTO ci.scan_space_grants(space_id,peer_id,peer_subject,purpose,scope,label,expires_at)
        SELECT s.id,p.id,p.peer_subject,'peer',$4,$5,now()+$6::integer*interval '1 day'
        FROM ci.scan_spaces s JOIN ci.peer_links p ON p.owner_user_id=s.user_id
        ${liveOwner}
        WHERE s.user_id=$1 AND s.id=$2 AND p.id=$3 AND p.peer_issuer='ck1'
          AND p.status='active' AND p.revoked_at IS NULL
          AND ($7::integer IS NULL OR s.revision=$7)
        FOR SHARE OF u,s
        RETURNING id,expires_at AS "expiresAt"`,
        [user, z.string().uuid().parse(space), g.peerId, g.scope, g.label, g.days, g.revision ?? null],
      );
      if (!row) {
        deny();
      }

      return { ...row, token: null };
    }

    const token = g.purpose === 'person' ? null : 'space_' + randomBytes(32).toString('base64url');
    const [row] = await this.db.query(
      `INSERT INTO ci.scan_space_grants(space_id,recipient_id,purpose,scope,label,secret_hash,expires_at)
      SELECT s.id,$3,$4,$5,$6,$7,now()+$8::integer*interval '1 day' FROM ci.scan_spaces s
      ${liveOwner}
      WHERE s.user_id=$1 AND s.id=$2
        AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM ci.users WHERE id=$3 AND deleted_at IS NULL))
        AND ($9::integer IS NULL OR s.revision=$9)
      FOR SHARE OF u,s
      RETURNING id,expires_at AS "expiresAt"`,
      [
        user,
        z.string().uuid().parse(space),
        g.recipientId ?? null,
        g.purpose,
        g.scope,
        g.label,
        token ? hash(token) : null,
        g.days,
        g.revision ?? null,
      ],
    );
    if (!row) {
      deny();
    }

    return { ...row, token };
  }

  // Resolve both publications under the owner predicate in one read. A shared
  // grant can never be used to discover older revisions or removed objects.
  async compare(user: string, space: string, input: unknown) {
    const query = questionInput
      .extend({
        mode: z.literal('changes'),
        revision: z.number().int().positive().max(2147483647),
        since: z.number().int().positive().max(2147483647),
      })
      .refine((q) => q.since < q.revision)
      .parse(input);
    const { since, ...q } = query;
    const [v] = await this.db.query(
      `SELECT s.id,s.revision,v.snapshot,v.published_at,'spatial' AS scope,
        earlier.snapshot AS previous,earlier.published_at AS compared_at
        FROM ci.scan_spaces s JOIN ci.scan_space_versions v ON (v.space_id,v.revision)=(s.id,s.revision)
        JOIN ci.scan_space_versions earlier ON earlier.space_id=s.id AND earlier.revision=$3
        WHERE s.user_id=$1 AND s.id=$2`,
      [user, z.string().uuid().parse(space), since],
    );
    if (!v) {
      deny();
    }

    return {
      ...answer(v, q),
      since,
      comparedAt: v.compared_at,
      priorCount: v.previous.objects.length,
      currentCount: v.snapshot.objects.length,
    };
  }

  async grants(user: string, space: string) {
    return this.db.query(
      `SELECT g.id,g.label,g.purpose,g.scope,g.revoked_at AS "revokedAt",
      (g.revoked_at IS NULL AND g.expires_at>now() AND (g.purpose <> 'peer' OR EXISTS (
        SELECT 1 FROM ci.peer_links p WHERE p.id=g.peer_id AND p.owner_user_id=s.user_id AND p.peer_issuer='ck1'
          AND p.peer_subject=g.peer_subject AND p.status='active' AND p.revoked_at IS NULL))) AS active,g.expires_at AS "expiresAt",g.last_read_at AS "lastReadAt"
      FROM ci.scan_space_grants g JOIN ci.scan_spaces s ON s.id=g.space_id
      WHERE s.user_id=$1 AND s.id=$2 ORDER BY g.created_at DESC`,
      [user, z.string().uuid().parse(space)],
    );
  }

  async revoke(user: string, space: string, grantId: string) {
    const [r] = await this.db.query(
      `WITH changed AS (UPDATE ci.scan_space_grants g SET revoked_at=now()
      FROM ci.scan_spaces s WHERE s.id=g.space_id AND s.user_id=$1 AND s.id=$2 AND g.id=$3 RETURNING g.id) SELECT id FROM changed`,
      [user, z.string().uuid().parse(space), z.string().uuid().parse(grantId)],
    );

    return r ?? deny();
  }

  async remove(user: string, space: string, revision: number) {
    const [r] = await this.db.query(
      `WITH changed AS (DELETE FROM ci.scan_spaces WHERE user_id=$1 AND id=$2
      AND revision=$3 RETURNING id) SELECT id FROM changed`,
      [user, z.string().uuid().parse(space), z.number().int().safe().positive().parse(revision)],
    );

    return r ?? deny();
  }

  // Resolve access at each read. Shared users see the latest revision only. Removed objects
  // cannot be recovered via a later grant or a "changes" question.
  async read(access: Access): Promise<Version> {
    const personal = 'userId' in access;
    if (!personal && !/^space_[A-Za-z0-9_-]{43}$/.test(access.token)) {
      deny();
    }

    const [v] = await this.db.query(
      `WITH active AS (
      UPDATE ci.scan_space_grants SET last_read_at=now() WHERE revoked_at IS NULL AND expires_at>now()
      AND ${personal ? 'space_id=$1 AND recipient_id=$2' : 'secret_hash=$1 AND purpose=$2'}
      RETURNING space_id, scope)
      SELECT s.id,s.revision,v.snapshot,v.published_at,
      CASE WHEN ${personal ? 's.user_id=$2' : 'false'} THEN prior.snapshot END AS previous,
      CASE WHEN ${personal ? 's.user_id=$2 OR ' : ''}EXISTS(SELECT 1 FROM active WHERE space_id=s.id AND scope='spatial')
       THEN 'spatial' ELSE 'facts' END AS scope
      FROM ci.scan_spaces s JOIN ci.scan_space_versions v ON v.space_id=s.id AND v.revision=s.revision
      ${liveOwner}
      LEFT JOIN ci.scan_space_versions prior ON prior.space_id=s.id AND prior.revision=s.revision-1
      WHERE ${personal ? 's.id=$1 AND (s.user_id=$2 OR ' : ''}EXISTS (SELECT 1 FROM active WHERE space_id=s.id)${personal ? ')' : ''}`,
      personal
        ? [z.string().uuid().parse(access.space), access.userId]
        : [hash(access.token), access.purpose],
    );

    return v ?? deny();
  }

  async preview(user: string, space: string, input: unknown) {
    const q = preview.parse(input);
    if (q.recipientId?.toLowerCase() === user.toLowerCase()) {
      throw new SpaceError(400, 'Choose another Memory account.');
    }

    // Match the union of the person's live grants, including another grant the
    // owner might have forgotten. Peers must still have the original active link.
    const [row] = await this.db.query(
      `SELECT s.id,s.revision,v.snapshot,v.published_at,EXISTS(
        SELECT 1 FROM ci.scan_space_grants g
        WHERE g.space_id=s.id AND g.scope='spatial' AND g.revoked_at IS NULL AND g.expires_at>now()
        AND (g.recipient_id=$3 OR (g.peer_id=$4 AND EXISTS(
          SELECT 1 FROM ci.peer_links p WHERE p.id=g.peer_id AND p.owner_user_id=s.user_id
          AND p.peer_issuer='ck1' AND p.peer_subject=g.peer_subject AND p.status='active' AND p.revoked_at IS NULL
        )))) AS "alreadySpatial"
        FROM ci.scan_spaces s JOIN ci.scan_space_versions v ON (v.space_id,v.revision)=(s.id,s.revision)
        ${liveOwner} WHERE s.user_id=$1 AND s.id=$2
        AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM ci.users WHERE id=$3 AND deleted_at IS NULL))
        AND ($4::uuid IS NULL OR EXISTS(SELECT 1 FROM ci.peer_links p WHERE p.id=$4
          AND p.owner_user_id=s.user_id AND p.peer_issuer='ck1' AND p.status='active' AND p.revoked_at IS NULL))`,
      [user, z.string().uuid().parse(space), q.recipientId ?? null, q.peerId ?? null],
    );
    if (!row) {
      deny();
    }

    if (q.revision !== row.revision) {
      throw new SpaceError(409, 'Space changed. Refresh before continuing.');
    }

    const scope = row.alreadySpatial ? 'spatial' : q.scope;
    const v: Version = { ...row, scope, previous: null };

    return {
      scope,
      ...(q.purpose === 'person' && scope === 'spatial' ? { viewer: this.cards(v) } : {}),
      projection:
        q.purpose === 'compass'
          ? this.map(v)
          : answer(v, { mode: q.mode, revision: q.revision, offset: q.offset }),
    };
  }

  // Same-Hub viewers use their existing signed-in identity. A Place ID by
  // itself never confers access, and the account cannot mint a viewer key.
  async viewer(user: string, space: string) {
    return this.cards(await this.read({ userId: user, space }));
  }

  // A viewer must never turn object locations into map pins, route requests
  // or photographs. Omit IDs and capture provenance as well as geometry.
  private cards(v: Version) {
    if (v.scope !== 'spatial') {
      deny();
    }

    return {
      name: v.snapshot.name,
      revision: v.revision,
      simulated: v.snapshot.simulated,
      objects: v.snapshot.objects.map((o) => {
        const room = lastSeenRoom(o)?.lastSeenRoom;

        return {
          label: o.label,
          aliases: aliases(o),
          ...(room ? { lastSeenRoom: { room: room.room, capturedAt: room.capturedAt } } : {}),
        };
      }),
    };
  }

  async compass(token: string) {
    return this.map(await this.read({ token, purpose: 'compass' }));
  }

  private map(v: Version) {
    if (v.scope !== 'spatial') {
      deny();
    }

    return {
      type: 'FeatureCollection',
      name: v.snapshot.name,
      revision: v.revision,
      version: v.snapshot.version,
      simulated: v.snapshot.simulated,
      features: v.snapshot.objects.flatMap((o) =>
        !o.geo
          ? []
          : [
              {
                type: 'Feature',
                id: o.id,
                geometry: {
                  type: 'Point',
                  coordinates: [o.geo.lon, o.geo.lat, ...(o.geo.height === null ? [] : [o.geo.height])],
                },
                properties: {
                  thingId: o.id,
                  focusRef: focusRef(v, o.id),
                  name: o.label,
                  approximate: o.geo.approximate,
                  accuracyM: o.geo.accuracyM,
                  overlays: [],
                },
              },
            ],
      ),
    };
  }
}
