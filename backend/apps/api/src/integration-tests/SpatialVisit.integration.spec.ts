import { randomUUID } from 'node:crypto';

import { type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { RequestContextMiddleware } from '@ci/common/context';
import { FeatureService } from '@ci/common/feature';
import { IdFormatGuard } from '@ci/common/guards';
import { PORTAL_TOKEN_VERIFIER, type PortalPrincipal } from '@ci/common/guards/PortalTokenVerifier';
import config from '@ci/configuration';
import { JwtStrategy } from '@ci/domains/auth/services/JwtStrategy';
import { SpatialActivityController } from '@ci/domains/memory/controllers/SpatialActivityController';
import { SpatialVisitController } from '@ci/domains/memory/controllers/SpatialVisitController';
import { SpatialActivityService } from '@ci/domains/memory/services/SpatialActivityService';
import { SpatialVisitService } from '@ci/domains/memory/services/SpatialVisitService';

import { databaseAvailability, resolveConnection } from '../domains/__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../domains/__tests__/support/schemaLock';

const options = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(options);
const describeWithDb = availability.available ? describe : describe.skip;
if (!availability.available) {
  console.warn(`[SpatialVisit.integration] SKIPPED — ${availability.reason}`);
}

const owner = randomUUID();
const other = randomUUID();
const base = '/v1/spatial';
const object = {
  objectId: 'a'.repeat(32),
  label: 'Drill',
  confirmed: true,
  positionM: [0, 1, 0],
  accuracyM: 0.02,
  earth: { lat: 0, lng: 0, accuracyM: 5, approximate: true },
  evidenceId: 'b'.repeat(32),
};
const before = {
  visitId: '1'.repeat(32),
  placeId: '2'.repeat(32),
  roomId: '3'.repeat(32),
  roomName: 'Kitchen',
  placeName: 'Flat',
  observedAt: '2026-01-01T00:00:00.000Z',
  revision: 1,
  aligned: true,
  frameId: '4'.repeat(32),
  objects: [object],
};
const after = {
  ...before,
  visitId: '5'.repeat(32),
  observedAt: '2026-01-02T00:00:00.000Z',
  objects: [{ ...object, positionM: [0, 1, 2] }],
};
const pair = { schema: 'companion.visits.v1', visits: [before, after] };
const compare = base + '/compare?before=' + before.visitId + '&after=' + after.visitId;
const one = base + '/visits/' + before.visitId;
const review = base + '/review';
const selection = {
  before: before.visitId,
  beforeRevision: before.revision,
  after: after.visitId,
  afterRevision: after.revision,
  viewer: 'oscar',
};

function portalPrincipal(token: string): PortalPrincipal | null {
  const user = { id: owner };
  if (token === 'history') {
    return {
      user,
      admin: false,
      credentialRoutes: false,
      limits: { scopes: ['history'], capability: 'read' },
    };
  }

  if (token === 'capture' || token === 'unaddressed') {
    return {
      user,
      admin: false,
      credentialRoutes: false,
      limits: { scopes: ['capture'], capability: 'write' },
      mintsCaptureKeys: token === 'capture',
    };
  }

  if (token === 'legacy') {
    return { user, admin: false, credentialRoutes: true, limits: null };
  }

  return null;
}

jest.setTimeout(60000);
describeWithDb('reviewed spatial snapshots through the HTTP API', () => {
  let db: DataSource;
  let lock: SchemaLock | null = null;
  let app: INestApplication;
  const jwt = new JwtService({ secret: config.auth.jwt.authTokenSecret });
  const headers = (token: string, account = owner) => ({
    Authorization: 'Bearer ' + token,
    'X-Spatial-Account': account,
  });
  const a = headers(jwt.sign({ sub: owner }));
  const b = headers(jwt.sign({ sub: other }), other);
  const history = headers('history');
  const capture = headers('capture');
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const connection = resolveConnection(options);
    if (!connection) {
      throw new Error('Missing test database');
    }

    db = new DataSource({ type: 'postgres', ...connection });
    await db.initialize();
    lock = await acquireSchemaWriteLock(db, 'SpatialVisit.integration');
    for (const account of [owner, other]) {
      await db.query('INSERT INTO ci.users (id,name,email) VALUES ($1,$2,$3)', [
        account,
        'Spatial test',
        account + '@example.invalid',
      ]);
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [SpatialVisitController, SpatialActivityController],
      providers: [
        { provide: DataSource, useValue: db },
        SpatialVisitService,
        SpatialActivityService,
        {
          provide: FeatureService,
          useValue: { isFeatureEnabled: async (name: string) => name === 'planning.enabled' },
        },
        { provide: APP_GUARD, useClass: IdFormatGuard },
        { provide: PORTAL_TOKEN_VERIFIER, useValue: { enabled: true, verifyAndProvision: portalPrincipal } },
        {
          provide: JwtStrategy,
          useFactory: () =>
            new JwtStrategy(
              {
                findById: async (_ctx: unknown, id: string) => (id === owner || id === other ? { id } : null),
              } as never,
              { isSessionLive: async () => false } as never,
            ),
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use(new RequestContextMiddleware().use);
    await app.init();
  });

  afterEach(async () => {
    await db.query('DELETE FROM ci.reviewed_spatial_visits WHERE user_id = ANY($1::uuid[])', [
      [owner, other],
    ]);
  });

  afterAll(async () => {
    await app?.close();
    if (db?.isInitialized) {
      await db.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [[owner, other]]);
      await lock?.release();
      await db.destroy();
    }
  });

  describe('private spatial twins', () => {
    const path = base + '/activities/twins';
    const point = (key: string, x: number) => ({
      objectId: key.repeat(32),
      positionM: [x, 1, 0],
      accuracyM: 0.02,
    });
    const observed = {
      sourceId: '4'.repeat(32),
      roomName: 'Workshop',
      observedAt: '2026-12-10T02:30:00Z',
      simulated: null,
      objects: { book: point('1', 0), chair: point('2', 1), table: point('3', 2) },
    };
    const inferred = {
      method: 'support-boxes-v1',
      floorY: 0,
      bookSupport: 'unknown',
      sizesM: { book: [0.24, 0.04, 0.17], chair: [0.46, 0.9, 0.48], table: [1.2, 0.75, 0.8] },
    };
    const proposed = (x: number) => ({
      positionsM: { book: [x, 0.02, 1], chair: [1, 0.45, 0], table: [2, 0.375, 0] },
      bookSupport: 'floor',
    });
    const twin = { schema: 'companion.twin.v1', observed, inferred, proposed: proposed(0) };
    const get = (auth = a) => http().get(path).set(auth);
    const save = (version: number, value: object = twin, auth = a) =>
      http().post(path).set(auth).send({ version, twin: value });
    const remove = (id: string, version: number, auth = a) =>
      http()
        .delete(path + '/' + id + '?version=' + version)
        .set(auth);
    afterEach(async () => {
      await db.query('DELETE FROM ci.spatial_twins WHERE twin_owner=ANY($1::uuid[])', [[owner, other]]);
    });

    it('requires a pinned owner, scopes the same capture to each account and publishes no history or task', async () => {
      await http().get(path).expect(401);
      const created = await save(0).expect(200);
      const { id } = created.body;
      expect(created.body).toEqual({ id: expect.any(String), version: 1, twin });
      expect(created.headers['cache-control']).toBe('private, no-store');
      for (const auth of [capture, history, { ...a, 'X-Spatial-Account': other }]) {
        await get(auth).expect(403);
        await save(0, twin, auth).expect(403);
        await remove(id, 1, auth).expect(403);
      }

      await get(b).expect(200, { items: [] });
      await remove(id, 1, b).expect(404);
      await save(1, twin, b).expect(409);
      const otherTwin = await save(0, { ...twin, observed: { ...observed, simulated: true } }, b).expect(200);
      expect(otherTwin.body.id).not.toBe(id);
      await get().expect(200, { items: [created.body] });
      await http()
        .get(base + '/visits')
        .set(history)
        .expect(200, { visits: [], nextCursor: null });
      await http()
        .get(base + '/activities')
        .set(a)
        .expect(200, { items: [] });
      await http()
        .get(base + '/activities/sources')
        .set(a)
        .expect(200, { items: [] });
      expect(
        await db.query('SELECT id FROM ci.tasks WHERE user_id=ANY($1::uuid[])', [[owner, other]]),
      ).toEqual([]);
      await remove(otherTwin.body.id, 1, b).expect(200);
      await get().expect(200, { items: [created.body] });
    });

    it('isolates layers, serializes competing updates, supports retries and erases every field on withdrawal', async () => {
      const [first, retry] = await Promise.all([save(0).expect(200), save(0).expect(200)]);
      const { id } = first.body;
      expect(retry.body).toEqual(first.body);
      await save(1, { ...twin, observed: { ...observed, simulated: false } }).expect(409);
      await save(1, {
        ...twin,
        observed: { ...observed, objects: { ...observed.objects, book: point('1', 5) } },
      }).expect(409);
      await save(1, { ...twin, inferred: { ...inferred, floorY: 0.01 } }).expect(409);
      const second = { ...twin, proposed: proposed(2) };
      const third = { ...twin, proposed: proposed(3) };
      const wins = await Promise.all([save(1, second), save(1, third)]);
      expect(wins.map((r) => r.status).sort()).toEqual([200, 409]);
      const latest = wins[0].status === 200 ? second : third;
      const result = { id, version: 2, twin: latest };
      await save(1, latest).expect(200, result);
      await save(2, latest).expect(200, result);
      await save(0).expect(409);
      await remove(id, 1).expect(409);
      await get().expect(200, { items: [result] });
      await remove(id, 2).expect(200, { deleted: true });
      await get().expect(200, { items: [] });
      await save(0).expect(409);
      await save(2, latest).expect(409);
      const [receipt] = await db.query(
        'SELECT jsonb_strip_nulls(to_jsonb(t)) AS data FROM ci.spatial_twins t WHERE twin_owner=$1',
        [owner],
      );
      expect(receipt.data).toEqual({
        twin_owner: owner,
        source_key: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    });

    it('rejects raw media, location, impersonation, other schemas and unbounded or ambiguous geometry', async () => {
      const invalid = [
        { ...twin, schema: 'companion.activity.v1' },
        { ...twin, source: before },
        { ...twin, observed: { ...observed, roomName: ' room ' } },
        { ...twin, observed: { ...observed, objects: { ...observed.objects, chair: point('1', 1) } } },
        {
          ...twin,
          observed: {
            ...observed,
            objects: { ...observed.objects, table: { ...point('3', 1), accuracyM: 11 } },
          },
        },
        {
          ...twin,
          observed: {
            ...observed,
            objects: { ...observed.objects, book: { ...point('1', 1), earth: object.earth } },
          },
        },
        { ...twin, inferred: { ...inferred, sizesM: { ...inferred.sizesM, book: [1, 2, 3] } } },
        { ...twin, proposed: proposed(1001) },
        { ...twin, proposed: { ...proposed(1), bookSupport: 'unknown' } },
        { ...twin, proposed: { ...proposed(1), media: 'private' } },
      ];
      for (const value of invalid) {
        await save(0, value).expect(400);
      }

      await http().post(path).set(a).send({ owner: other, version: 0, twin }).expect(400);
      await save(-1).expect(400);
      await get().expect(200, { items: [] });
    });
  });

  describe('private activities', () => {
    const path = base + '/activities';
    const date = (offset: number) => new Date(Date.now() + offset).toISOString();
    const single = { ...before, simulated: false, objects: [{ ...object, earth: null, evidenceId: null }] };
    const source = { visitId: before.visitId, revision: before.revision, objectId: object.objectId };
    const input = () => ({
      id: randomUUID(),
      title: 'Return tool',
      source,
      project: 'Workshop',
      dueAt: null,
      repeatDays: null,
    });
    const read = (auth = a) => http().get(path).set(auth);
    const post = (body: object, auth = a) => http().post(path).set(auth).send(body);
    const save = (body: object = single) =>
      http()
        .post(path + '/sources')
        .set(a)
        .send(body);
    const act = (id: string, version: number, action: string, extra: object = {}, auth = a) =>
      http()
        .post(path + '/' + id + '/action')
        .set(auth)
        .send({ version, action, ...extra });
    afterEach(async () => {
      for (const table of ['spatial_activity_receipts', 'spatial_activity_sources']) {
        await db.query('DELETE FROM ci.' + table + ' WHERE activity_owner=ANY($1::uuid[])', [[owner, other]]);
      }

      await db.query('DELETE FROM ci.tasks WHERE user_id=ANY($1::uuid[])', [[owner, other]]);
    });

    it('binds every call to a full, pinned owner session and rejects oversized disclosure', async () => {
      await http().get(path).expect(401);
      await read({ ...a, 'X-Spatial-Account': other }).expect(403);
      for (const auth of [history, capture]) {
        await read(auth).expect(403);
        await post(input(), auth).expect(403);
        await http()
          .post(base + '/visits')
          .set(auth)
          .send(single)
          .expect(403);
      }

      await save({ ...before, simulated: false }).expect(400);
      await save({
        ...single,
        objects: [...single.objects, { ...single.objects[0], objectId: 'd'.repeat(32) }],
      }).expect(400);
      await http()
        .post(base + '/visits')
        .set(a)
        .send(single)
        .expect(200, { visitId: before.visitId, revision: 1 });
      await save().expect(200);
      await http()
        .get(base + '/visits')
        .set(history)
        .expect(200, { visits: [], nextCursor: null });
      await http().get(one).set(a).expect(404);
      await http()
        .get(path + '/sources')
        .set(b)
        .expect(200, { items: [] });
      await http()
        .post(path + '/preview')
        .set(b)
        .send(source)
        .expect(404);
      await http()
        .post(path + '/preview')
        .set(a)
        .send({ ...source, objectId: '9'.repeat(32) })
        .expect(404);
      const preview = await http()
        .post(path + '/preview')
        .set(a)
        .send(source)
        .expect(200);
      expect(preview.body.observation).toMatchObject({
        label: 'Drill',
        roomName: 'Kitchen',
        simulated: false,
        basis: 'capture',
      });
      expect(preview.text).not.toMatch(/earth|evidenceId|objectId|visitId|placeName|frameId/);
      await read().expect(200, { items: [] });
    });

    it('relinks to a new revision with the same provenance, with separate private Plan shortcuts', async () => {
      await save().expect(200);
      const {
        body: { id, taskId },
      } = await post(input()).expect(200);
      expect(taskId).toEqual(expect.any(String));
      await act(id, 1, 'share', { recipientId: other, expiresAt: date(60_000) }).expect(200);
      await http()
        .get(path + '/task-ids')
        .set(a)
        .expect(200, { taskIds: [taskId] });
      await http()
        .get(path + '/task-ids')
        .set(b)
        .expect(200, { taskIds: [] });
      expect((await read(b)).body.items[0]).not.toHaveProperty('taskId');
      await save({ ...single, revision: 2 }).expect(200);
      await act(id, 2, 'relink', { source }).expect(404);
      const revised = { source: { ...source, revision: 2 } };
      await act(id, 2, 'relink', revised, b).expect(404);
      const linked = await act(id, 2, 'relink', revised).expect(200);
      expect(linked.body).toMatchObject({ ...revised, taskId, version: 3, sourceState: 'available' });
      expect((await act(id, 2, 'relink', revised).expect(200)).body).toEqual(linked.body);
      for (const simulated of [true, null]) {
        const visitId = (simulated ? '5' : '6').repeat(32);
        await save({ ...single, visitId, simulated }).expect(200);
        await act(id, 3, 'relink', { source: { ...source, visitId } }).expect(400);
      }

      await act(id, 3, 'unlink').expect(200);
      await act(id, 4, 'relink', revised).expect(200);
      await db.query("UPDATE ci.tasks SET status='archived' WHERE id=$1", [taskId]);
      await http()
        .get(path + '/task-ids')
        .set(a)
        .expect(200, { taskIds: [] });
      await db.query("UPDATE ci.tasks SET status='open' WHERE id=$1", [taskId]);
      await read(b).expect(200, { items: [] });
    });

    it('deduplicates creation, version-locks changes and retains only the task on revision or withdrawal', async () => {
      await save().expect(200);
      const task = input();
      const { id } = task;
      const [first, retry] = await Promise.all([post(task).expect(200), post(task).expect(200)]);
      expect(first.body).toEqual(retry.body);
      expect(first.body).toMatchObject({
        version: 1,
        status: 'open',
        source,
        sourceState: 'available',
        suggested: false,
      });
      await post({ ...task, title: 'changed' }).expect(409);
      await post({ ...input(), source: { ...source, revision: 2 } }).expect(404);
      await post(input(), b).expect(404);
      const tasks = await db.query('SELECT title,metadata,source_ref FROM ci.tasks WHERE user_id=$1', [
        owner,
      ]);
      expect(tasks).toEqual([{ title: task.title, metadata: {}, source_ref: null }]);
      await act(id, 1, 'packed', {}, b).expect(404);
      const [packed, again] = await Promise.all([
        act(id, 1, 'packed').expect(200),
        act(id, 1, 'packed').expect(200),
      ]);
      expect(again.body).toEqual(packed.body);
      expect(packed.body).toMatchObject({ version: 2, status: 'packed' });
      await act(id, 1, 'done').expect(409);
      await save({ ...single, revision: 2 }).expect(200);
      expect((await read()).body.items[0]).toMatchObject({
        sourceState: 'stale',
        observation: null,
        title: task.title,
      });
      await http()
        .post(path + '/preview')
        .set(a)
        .send(source)
        .expect(404);
      const updated = { ...input(), source: { ...source, revision: 2 } };
      await post(updated).expect(200);
      const discard = path + '/sources/' + before.visitId + '?revision=2';
      await http().delete(discard).set(b).expect(409);
      await http().delete(discard).set(a).expect(200);
      await http().delete(discard).set(a).expect(200);
      await save({ ...single, revision: 3 }).expect(409);
      const after = (await read()).body.items;
      expect(after).toHaveLength(2);
      for (const row of after) {
        expect(row).toMatchObject({ observation: null, sourceState: 'stale' });
      }

      expect((await act(id, 2, 'unlink').expect(200)).body).toMatchObject({
        source: null,
        sourceState: 'unlinked',
        version: 3,
      });
      await act(id, 3, 'done').expect(200);
      await act(id, 4, 'snooze', { dueAt: date(60_000) }).expect(409);
      await act(id, 4, 'delete').expect(200, { id, deleted: true });
      await act(id, 4, 'delete').expect(200, { id, deleted: true });
      await post(task).expect(409);
    });

    it.each([true, null])(
      'keeps demo and unknown sources out of suggestions and shares even after unlink (%s)',
      async (simulated) => {
        await save({ ...single, simulated }).expect(200);
        const task = input();
        await post({ ...task, dueAt: date(60_000) }).expect(400);
        expect((await post(task).expect(200)).body).toMatchObject({ simulated, observation: { simulated } });
        await act(task.id, 1, 'unlink').expect(200);
        await act(task.id, 2, 'share', { expiresAt: date(10_000), recipientId: other }).expect(400);
        await act(task.id, 2, 'snooze', { dueAt: date(60_000) }).expect(400);
        await act(task.id, 2, 'done').expect(200);
        if (simulated) {
          expect(await db.query('SELECT id FROM ci.tasks WHERE user_id=$1', [owner])).toEqual([]);
        }
      },
    );

    it('uses one confirmed observation from legacy visits, without assuming provenance', async () => {
      await http()
        .post(base + '/pair')
        .set(a)
        .send(pair)
        .expect(200);
      const result = await post(input()).expect(200);
      expect(result.body.observation).toMatchObject({
        label: 'Drill',
        simulated: null,
        positionM: [0, 1, 0],
      });
      expect(result.text).not.toMatch(/evidenceId|earth|Flat/);
      await http()
        .delete(one + '?revision=1')
        .set(a)
        .expect(200);
      expect((await read()).body.items[0]).toMatchObject({ sourceState: 'stale', observation: null });
    });

    it('shows only explicitly due reminders, snoozes, stops and repeats without re-sharing or linking', async () => {
      await save().expect(200);
      const task = { ...input(), dueAt: date(-60_000), repeatDays: 7 };
      const { id } = task;
      expect((await post(task).expect(200)).body.suggested).toBe(true);
      const dueAt = date(60_000);
      expect((await act(id, 1, 'snooze', { dueAt }).expect(200)).body).toMatchObject({
        dueAt,
        version: 2,
        suggested: false,
        repeatDays: 7,
      });
      await act(id, 2, 'share', { recipientId: other, expiresAt: date(60_000) }).expect(200);
      await Promise.all([act(id, 3, 'done').expect(200), act(id, 3, 'done').expect(200)]);
      const items = (await read()).body.items;
      expect(items).toHaveLength(2);
      const next = items.find((row: { status: string }) => row.status === 'open');
      expect(next).toMatchObject({
        title: task.title,
        project: 'Workshop',
        source: null,
        sharedWith: [],
        repeatDays: 7,
      });
      expect((await read(b)).body.items).toHaveLength(1);
      expect(
        await db.query(`SELECT delivery_mode FROM ci.reminders WHERE user_id=$1 AND status='pending'`, [
          owner,
        ]),
      ).toEqual([{ delivery_mode: 'device' }]);
      expect((await act(next.id, 1, 'stop').expect(200)).body).toMatchObject({
        dueAt: null,
        repeatDays: null,
        suggested: false,
      });
      expect(
        await db.query("SELECT id FROM ci.reminders WHERE user_id=$1 AND status='pending'", [owner]),
      ).toEqual([]);
    });

    it('limits sharing to a read-only task, rechecks expiry and revocation and rejects a silent rename', async () => {
      await save().expect(200);
      const task = input();
      const { id } = task;
      const share = (version: number, recipientId = other, expiresAt = date(60_000)) =>
        act(id, version, 'share', { recipientId, expiresAt });
      await post(task).expect(200);
      await share(1, owner).expect(400);
      await share(1, randomUUID()).expect(404);
      await share(1, other, date(-2000)).expect(400);
      await share(1, other, date(31 * 86400000)).expect(400);
      await share(1).expect(200);
      const recipient = await read(b).expect(200);
      expect(recipient.body.items[0]).toMatchObject({
        owner: false,
        title: task.title,
        status: 'open',
        source: null,
        observation: null,
        project: null,
      });
      expect(recipient.text).not.toMatch(/Kitchen|Workshop|Drill|sharedWith|recipientId/);
      await act(id, 2, 'done', {}, b).expect(404);
      await act(id, 2, 'revoke', { recipientId: other }).expect(200);
      await read(b).expect(200, { items: [] });
      await share(3).expect(200);
      await db.query(
        "UPDATE ci.spatial_activity_shares SET expires_at=now()-interval '1 minute' WHERE activity_id=$1",
        [id],
      );
      await read(b).expect(200, { items: [] });
      await share(4).expect(200);
      await db.query("UPDATE ci.tasks SET title='Not approved' WHERE user_id=$1", [owner]);
      await read(b).expect(200, { items: [] });
      await act(id, 5, 'done').expect(409);
      await db.query('DELETE FROM ci.tasks WHERE user_id=$1', [owner]);
      await post(task).expect(409);
    });
  });

  it('denies unsigned, expired, revoked, app-key, legacy and unaddressed requests', async () => {
    await http()
      .get(base + '/session')
      .expect(401);
    await http()
      .get(base + '/session')
      .set('X-Api-Key', 'app')
      .expect(401);
    await http()
      .get(base + '/session')
      .set(headers(jwt.sign({ sub: owner, exp: 10 })))
      .expect(401);
    await http()
      .get(base + '/session')
      .set(headers(jwt.sign({ sub: owner, sid: 'revoked' })))
      .expect(401);
    await http()
      .get(base + '/session')
      .set(headers('legacy'))
      .expect(403);
    await http()
      .get(base + '/session')
      .set(headers('unaddressed'))
      .expect(403);
    await http()
      .get(base + '/visits')
      .set('Authorization', a.Authorization)
      .expect(403);
    await http()
      .post(base + '/pair')
      .set({ ...a, 'X-Spatial-Account': other })
      .send(pair)
      .expect(403);
  });

  it('confines Portal capture to writing and device history to reading', async () => {
    await http()
      .get(base + '/session')
      .set(capture)
      .expect(200, {
        version: 1,
        accountId: owner,
        canWrite: true,
        canRead: false,
        canSummarize: false,
        timedSummaries: false,
        canAsk: false,
      });
    await http()
      .get(base + '/session')
      .set(history)
      .expect(200, {
        version: 1,
        accountId: owner,
        canWrite: false,
        canRead: true,
        canSummarize: true,
        timedSummaries: true,
        canAsk: false,
      });
    await http()
      .post(base + '/pair')
      .set(history)
      .send(pair)
      .expect(403);
    await http()
      .post(base + '/pair')
      .set(capture)
      .send(pair)
      .expect(200);
    for (const grant of [capture, history]) {
      await http()
        .post(base + '/ask')
        .set(grant)
        .send({
          before: before.visitId,
          after: after.visitId,
          beforeRevision: before.revision,
          afterRevision: after.revision,
          question: 'What moved?',
        })
        .expect(403);
    }

    await http().get(compare).set(capture).expect(403);
    await http()
      .get(base + '/visits')
      .set(capture)
      .expect(403);
    await http().get(one).set(capture).expect(403);
    await http()
      .delete(one + '?revision=1')
      .set(capture)
      .expect(403);
    await http()
      .delete(one + '?revision=1')
      .set(history)
      .expect(403);
    await http()
      .post(base + '/visits')
      .set(history)
      .send(before)
      .expect(403);
    await http()
      .get(compare)
      .set(history)
      .expect('cache-control', 'private, no-store')
      .expect(200, {
        before,
        after,
        changes: [{ objectId: object.objectId, label: object.label, status: 'moved', distanceM: 2 }],
      });
  });

  it.each([
    [true, false],
    [false, true],
    [true, true],
  ])(
    'rejects owner questions on upload timestamps (%s, %s) while preserving comparison and download data',
    async (first, second) => {
      const visits = [before, after].map((visit, i) => ({
        ...visit,
        roomName: visit.roomName + ((i === 0 ? first : second) ? ' · upload times' : ''),
      }));
      await http()
        .post(base + '/pair')
        .set(a)
        .send({ ...pair, visits })
        .expect(200);
      const input = {
        before: before.visitId,
        after: after.visitId,
        beforeRevision: 1,
        afterRevision: 1,
        question: 'Which was last?',
      };
      await http()
        .post(base + '/ask')
        .set(b)
        .send(input)
        .expect(404);
      await http()
        .post(base + '/ask')
        .set(a)
        .send({ ...input, beforeRevision: 2 })
        .expect(404);
      await http()
        .post(base + '/ask')
        .set(a)
        .send(input)
        .expect(400);
      await http()
        .get(compare)
        .set(a)
        .expect(200, {
          before: visits[0],
          after: visits[1],
          changes: [{ objectId: object.objectId, label: object.label, status: 'moved', distanceM: 2 }],
        });
    },
  );

  describe('consented dialogue across devices', () => {
    const read = base + '/dialogue/read';
    const append = base + '/dialogue/append';
    const clear = base + '/dialogue/clear';
    const attach = base + '/dialogue/plans';
    const plan = {
      outlines: [
        [
          [0, 0],
          [3, 0],
          [3, 4],
          [0, 4],
        ],
      ],
      walls: [[0, 0, 3, 0]],
      openings: [[0, 1, 0, 2]],
    };
    const plans = [plan, { ...plan, openings: [] }];
    const turn = {
      id: randomUUID(),
      guide: 'oscar',
      question: 'Where is this?',
      answer: 'The marked point is here.',
      objectId: object.objectId,
      record: 'b',
    };
    const start = async (auth = a, revision = 1) => {
      const { body } = await http()
        .post(review)
        .set(auth)
        .send({
          ...selection,
          dialogue: true,
          beforeRevision: revision,
        })
        .expect(200);

      return {
        grant: body.grant as string,
        before: before.visitId,
        after: after.visitId,
        beforeRevision: revision,
        afterRevision: 1,
      };
    };

    beforeEach(async () => {
      await http()
        .post(base + '/pair')
        .set(a)
        .send(pair)
        .expect(200);
    });

    it('requires a full session and explicit consent bound to that owner, revision and viewer', async () => {
      await http()
        .post(base + '/pair')
        .set(b)
        .send(pair)
        .expect(200);
      const handle = await start();
      const regular = await http().post(review).set(a).send(selection).expect(200);
      for (const viewer of ['compass', 'atlas']) {
        await http()
          .post(review)
          .set(a)
          .send({ ...selection, viewer, dialogue: true })
          .expect(400);
      }

      for (const [path, body] of [
        [read, handle],
        [append, { ...handle, version: 0, turn }],
        [clear, { ...handle, version: 0 }],
        [attach, { ...handle, version: 0, plans }],
      ] as const) {
        await http().post(path).send(body).expect(401);
        for (const auth of [history, capture, { ...a, 'X-Spatial-Account': other }]) {
          await http().post(path).set(auth).send(body).expect(403);
        }

        await http().post(path).set(b).send(body).expect(404);
        await http()
          .post(path)
          .set(a)
          .send({ ...body, grant: regular.body.grant })
          .expect(404);
        await http()
          .post(path)
          .set(a)
          .send({ ...body, afterRevision: 2 })
          .expect(404);
        await http()
          .post(path)
          .set(a)
          .send({ ...body, after: 'f'.repeat(32) })
          .expect(404);
      }

      await http()
        .post(read)
        .set(a)
        .send({ ...handle, turn })
        .expect(400);
      for (const bad of [
        { objectId: 'e'.repeat(32) },
        { guide: 'other' },
        { question: ' ' },
        { question: 'x'.repeat(501) },
        { answer: 'x'.repeat(2001) },
        { answer: '\u0000' },
        { answer: 'line\nbreak' },
        { question: 'C1\u0085line' },
        { answer: 'label\u2069' },
        { question: '\u202ehidden' },
        { question: '\ud800' },
        { id: 'not uuid' },
        { record: 'c' },
        { photo: 'private' },
      ]) {
        await http()
          .post(append)
          .set(a)
          .send({ ...handle, version: 0, turn: { ...turn, ...bad } })
          .expect(400);
      }

      await http().post(read).set(a).send(handle).expect(200, { version: 0, turns: [] });
    });

    it('shares a versioned pair of local floor plans independently of the saved conversation', async () => {
      const phone = await start();
      const desktop = await start();
      const save = { ...phone, version: 0, plans };
      for (const malformed of [
        [],
        [plan],
        [plan, plan, plan],
        ...[
          { photo: 'private' },
          { outlines: [] },
          {
            outlines: [
              [
                [1, 1],
                [2, 2],
              ],
            ],
          },
          { outlines: Array(13).fill(plan.outlines[0]) },
          { outlines: [Array(129).fill([1, 1])] },
          { walls: Array(257).fill(plan.walls[0]) },
          { openings: Array(129).fill(plan.openings[0]) },
          { walls: [[1, 0, 2]] },
          { openings: [[0, 0, 0, 501]] },
          { walls: [[-501, 0, 0, 0]] },
          { walls: [[0, '1', 2, 3]] },
        ].map((change) => [plan, { ...plan, ...change }]),
      ]) {
        await http()
          .post(attach)
          .set(a)
          .send({ ...save, plans: malformed })
          .expect(400);
      }

      await http()
        .post(append)
        .set(a)
        .send({ ...save, turn })
        .expect(400);
      const saved = { version: 1, turns: [], plans };
      await http()
        .post(attach)
        .set(a)
        .send(save)
        .expect('cache-control', 'private, no-store')
        .expect(200, saved);
      await http().post(attach).set(a).send(save).expect(200, saved);
      await http().post(read).set(a).send(desktop).expect(200, saved);
      await http()
        .post(append)
        .set(a)
        .send({ ...desktop, version: 1, turn })
        .expect(200, { version: 2, turns: [turn], plans });
      await http()
        .post(clear)
        .set(a)
        .send({ ...phone, version: 2 })
        .expect(200, { version: 3, turns: [], plans });
      await http()
        .post(attach)
        .set(a)
        .send({ ...desktop, version: 1, plans: null })
        .expect(409);
      await http()
        .post(append)
        .set(a)
        .send({ ...phone, version: 3, turn })
        .expect(200);
      await http()
        .post(attach)
        .set(a)
        .send({ ...desktop, version: 4, plans: null })
        .expect(200, { version: 5, turns: [turn] });
      await http().post(attach).set(a).send(save).expect(409);
      await http()
        .post(read)
        .set(a)
        .send(phone)
        .expect(200, { version: 5, turns: [turn] });
    });

    it('resumes on another login, handles retries, and prevents old sends from undoing clear', async () => {
      const phone = await start();
      const desktop = await start(headers(jwt.sign({ sub: owner, jti: randomUUID() })));
      await http()
        .post(base + '/pair')
        .set(b)
        .send(pair)
        .expect(200);
      const unrelated = await start(b);
      const first = { ...phone, version: 0, turn };
      await http()
        .post(append)
        .set(a)
        .send(first)
        .expect('cache-control', 'private, no-store')
        .expect(200, { version: 1, turns: [turn] });
      await http().post(read).set(b).send(unrelated).expect(200, { version: 0, turns: [] });
      await http()
        .post(read)
        .set(a)
        .send(desktop)
        .expect('cache-control', 'private, no-store')
        .expect(200, { version: 1, turns: [turn] });
      await http()
        .post(append)
        .set(a)
        .send({ ...first, turn: { ...turn, answer: 'Changed' } })
        .expect(409);

      const next = { ...turn, id: randomUUID(), guide: 'june', question: 'And the other record?' };
      const both = { version: 2, turns: [turn, next] };
      await http()
        .post(append)
        .set(a)
        .send({ ...desktop, version: 1, turn: next })
        .expect(200, both);
      await http().post(append).set(a).send(first).expect(200, both);
      await http()
        .post(clear)
        .set(a)
        .send({ ...phone, version: 1 })
        .expect(409);
      for (let i = 0; i < 2; i++) {
        await http()
          .post(clear)
          .set(a)
          .send({ ...desktop, version: 2 })
          .expect('cache-control', 'private, no-store')
          .expect(200, { version: 3, turns: [] });
      }

      await http().post(append).set(a).send(first).expect(409);
      await http()
        .post(review + '/close')
        .set(a)
        .send({ viewer: 'oscar', grant: phone.grant })
        .expect(200);
      await http()
        .post(append)
        .set(a)
        .send({ ...first, version: 3 })
        .expect(404);
      await http()
        .post(read)
        .set(a)
        .send(await start())
        .expect(200, { version: 3, turns: [] });
    });

    it('serializes competing first writes and bounds cross-device history to the latest 24 replies', async () => {
      const phone = await start();
      const desktop = await start();
      const writes = await Promise.all(
        [phone, desktop].map((handle) =>
          http()
            .post(append)
            .set(a)
            .send({ ...handle, version: 0, turn: { ...turn, id: randomUUID() } }),
        ),
      );
      expect(writes.map((res) => res.status).sort()).toEqual([200, 409]);
      const turns = Array.from({ length: 24 }, (_, i) => ({
        ...turn,
        id: randomUUID(),
        guide: 'iris',
        objectId: null,
        question: 'Point ' + i,
      }));
      for (const [i, message] of turns.entries()) {
        await http()
          .post(append)
          .set(a)
          .send({ ...phone, version: i + 1, turn: message })
          .expect(200);
      }

      await http().post(read).set(a).send(desktop).expect(200, { version: 25, turns });
    });

    describe('private What if plans', () => {
      const fetchDesign = base + '/dialogue/design-read';
      const saveDesign = base + '/dialogue/design-save';
      const design = {
        layouts: [
          {
            name: 'Galley',
            items: [
              {
                id: randomUUID(),
                kind: 'dishwasher',
                width: 0.6,
                depth: 0.6,
                height: 0.88,
                x: -1,
                z: 2,
                rotation: 90,
                open: true,
                projection: 0.6,
              },
            ],
          },
        ],
        selected: 0,
        decision: 'preferred',
        note: 'Keep this alternative',
        aisle: 1,
        tolerance: 0.03,
      };
      const handles: { grant: string; auth: typeof a }[] = [];
      afterEach(async () => {
        for (const { grant, auth } of handles.splice(0)) {
          await http()
            .post(review + '/close')
            .set(auth)
            .send({ viewer: 'oscar', grant })
            .expect(200);
        }
      });
      const openDesign = async (auth = a, room = false) => {
        const { body } = await http()
          .post(review)
          .set(auth)
          .send({ ...selection, dialogue: true, design: true, ...(room && { room: true }) })
          .expect(200);
        handles.push({ grant: body.grant, auth });

        return {
          grant: body.grant as string,
          before: before.visitId,
          after: after.visitId,
          beforeRevision: 1,
          afterRevision: 1,
          record: 'a',
        };
      };

      const attachPlans = async (auth = a) => {
        const key = await start(auth);
        handles.push({ grant: key.grant, auth });
        await http()
          .post(attach)
          .set(auth)
          .send({ ...key, plans, version: 0 })
          .expect(200);

        return key;
      };

      const empty = { version: 0, design: null, history: [] };

      it('keeps registration per plan, requiring both grants on a single review even after a lost save response', async () => {
        await attachPlans();
        const dual = await openDesign(a, true);
        const limited = await openDesign();
        const fresh = await http().post(fetchDesign).set(a).send(dual).expect(200);
        const { scope } = fresh.body;
        const registration = {
          marks: [
            [0, 0],
            [2, 0],
            [0, 2],
          ],
          position: [1, 1],
        };
        const registered = { ...design, registration };
        const save = { ...dual, scope, version: 0, design: registered };
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...save, ...limited })
          .expect(404);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...save, design: { ...design, registration: { ...registration, position: [3.2, 1] } } })
          .expect(400);
        const saved = await http().post(saveDesign).set(a).send(save).expect(200);
        expect(saved.body.design).toEqual(registered);
        await http().post(saveDesign).set(a).send(save).expect(200, saved.body);
        const other = await http()
          .post(fetchDesign)
          .set(a)
          .send({ ...dual, record: 'b' })
          .expect(200);
        expect(other.body).toEqual({ ...empty, scope: expect.any(String) });
        expect(other.body.scope).not.toBe(scope);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...save, record: 'b' })
          .expect(409);

        const reopened = await openDesign(headers(jwt.sign({ sub: owner, jti: randomUUID() })), true);
        await http().post(fetchDesign).set(a).send(reopened).expect(200, saved.body);
        await http()
          .post(fetchDesign)
          .set(a)
          .send(limited)
          .expect(200, { ...saved.body, design });
        const plain = { ...limited, scope, version: 1, design: { ...design, note: 'New choice' } };
        const changed = await http().post(saveDesign).set(a).send(plain).expect(200);
        expect(changed.body.design).toEqual(plain.design);
        await http().post(saveDesign).set(a).send(plain).expect(200, changed.body);
        const reread = await http().post(fetchDesign).set(a).send(dual).expect(200);
        expect(reread.body.design).toEqual({ ...plain.design, registration });
        const erase = { ...limited, version: 2, scope, design: null };
        await http().post(saveDesign).set(a).send(erase).expect(409);
        const unmark = { ...erase, design: { ...design, registration: null } };
        await http().post(saveDesign).set(a).send(unmark).expect(404);
        const cleared = await http()
          .post(saveDesign)
          .set(a)
          .send({ ...unmark, ...dual })
          .expect(200);
        expect(cleared.body.design).toEqual(design);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...unmark, ...dual })
          .expect(200, cleared.body);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...erase, version: 3 })
          .expect(200);
        await http()
          .post(fetchDesign)
          .set(a)
          .send(dual)
          .expect(200, { ...empty, scope, version: 4 });
      });

      it('requires independent consent, a current plan and the right owner on every operation', async () => {
        const original = await openDesign();
        await http().post(fetchDesign).set(a).send(original).expect(409);
        await attachPlans();
        await http().post(fetchDesign).set(a).send(original).expect(404);
        const key = await openDesign();
        const { body } = await http()
          .post(fetchDesign)
          .set(a)
          .send(key)
          .expect('cache-control', 'private, no-store')
          .expect(200);
        expect(body).toEqual({ ...empty, scope: expect.any(String) });
        await http()
          .post(base + '/dialogue/room-read')
          .set(a)
          .send(key)
          .expect(404);
        const room = await http()
          .post(review)
          .set(a)
          .send({ ...selection, dialogue: true, room: true })
          .expect(200);
        const plain = await start();
        handles.push({ grant: plain.grant, auth: a }, { grant: room.body.grant, auth: a });
        const write = { ...key, version: 0, scope: body.scope, design };
        for (const [path, input] of [
          [fetchDesign, key],
          [saveDesign, write],
        ] as const) {
          await http().post(path).send(input).expect(401);
          for (const auth of [history, capture, { ...a, 'X-Spatial-Account': other }]) {
            await http().post(path).set(auth).send(input).expect(403);
          }

          await http().post(path).set(b).send(input).expect(404);
          for (const grant of [room.body.grant, plain.grant]) {
            await http()
              .post(path)
              .set(a)
              .send({ ...input, grant })
              .expect(404);
          }

          await http()
            .post(path)
            .set(a)
            .send({ ...input, afterRevision: 2 })
            .expect(404);
          await http()
            .post(path)
            .set(a)
            .send({ ...input, earth: [0, 0] })
            .expect(400);
        }

        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...write, record: 'b' })
          .expect(409);
        await http().post(saveDesign).set(a).send(write).expect(200);
        await http()
          .post(base + '/pair')
          .set(b)
          .send(pair)
          .expect(200);
        await attachPlans(b);
        const otherKey = await openDesign(b);
        const unrelated = await http().post(fetchDesign).set(b).send(otherKey).expect(200);
        expect(unrelated.body).toMatchObject(empty);
        expect(unrelated.body.scope).not.toBe(body.scope);
        await http()
          .post(saveDesign)
          .set(b)
          .send({ ...write, ...otherKey })
          .expect(409);
        await http()
          .post(review + '/close')
          .set(a)
          .send({ viewer: 'oscar', grant: key.grant })
          .expect(200);
        await http().post(fetchDesign).set(a).send(key).expect(404);
        await http().post(saveDesign).set(a).send(write).expect(404);
      });

      it('shares only the selected record across devices, resolves retries and protects deletion', async () => {
        const conversation = await attachPlans();
        const first = await openDesign();
        const desktop = await openDesign(headers(jwt.sign({ sub: owner, jti: randomUUID() })));
        const {
          body: { scope },
        } = await http().post(fetchDesign).set(a).send(first).expect(200);
        const write = { ...first, version: 0, scope, design };
        const writes = await Promise.all(
          [write, { ...write, ...desktop, design: { ...design, note: 'Alternate' } }].map((w) =>
            http().post(saveDesign).set(a).send(w).expect('cache-control', 'private, no-store'),
          ),
        );
        expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
        const won = writes.find((r) => r.status === 200)!.body;
        expect(won).toEqual({
          scope,
          version: 1,
          design: won.design,
          history: [{ version: 1, name: 'Galley', decision: 'preferred', note: won.design.note }],
        });
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...write, design: won.design })
          .expect(200, won);
        await http().post(fetchDesign).set(a).send(desktop).expect(200, won);
        expect(
          (
            await http()
              .post(fetchDesign)
              .set(a)
              .send({ ...desktop, record: 'b' })
              .expect(200)
          ).body,
        ).toMatchObject(empty);
        await http().post(read).set(a).send(conversation).expect(200, { version: 1, turns: [], plans });
        await http()
          .get(base + '/visits/' + before.visitId)
          .set(a)
          .expect(200, before);
        const clear = { ...desktop, scope, version: 1, design: null };
        for (let i = 0; i < 2; i++) {
          await http()
            .post(saveDesign)
            .set(a)
            .send(clear)
            .expect(200, { ...empty, scope, version: 2 });
        }

        await http().post(saveDesign).set(a).send(write).expect(409);
        await http()
          .post(fetchDesign)
          .set(a)
          .send(first)
          .expect(200, { ...empty, scope, version: 2 });
      });

      it('invalidates stale plan grants before the first read and drops only the replaced frame', async () => {
        const conversation = await attachPlans();
        const stale = await openDesign();
        const key = await openDesign();
        const {
          body: { scope },
        } = await http().post(fetchDesign).set(a).send(key).expect(200);
        const second = { ...key, record: 'b' };
        const oldB = await http().post(fetchDesign).set(a).send(second).expect(200);
        const nextB = await http()
          .post(saveDesign)
          .set(a)
          .send({ ...second, scope: oldB.body.scope, version: 0, design })
          .expect(200);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...key, scope, version: 0, design })
          .expect(200);
        await http()
          .post(append)
          .set(a)
          .send({ ...conversation, version: 1, turn })
          .expect(200);
        await http().post(fetchDesign).set(a).send(second).expect(200, nextB.body);
        const replace = { ...conversation, version: 2, plans: [plans[1], plans[1]] };
        await http().post(attach).set(a).send(replace).expect(409);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...key, scope, version: 1, design: null })
          .expect(200);
        await http().post(attach).set(a).send(replace).expect(200);
        await http().post(fetchDesign).set(a).send(stale).expect(404);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...key, scope, version: 1, design })
          .expect(404);
        await http()
          .post(review + '/check')
          .set(a)
          .send({ grant: key.grant, viewer: 'oscar' })
          .expect(404);
        const fresh = await openDesign();
        const { body } = await http().post(fetchDesign).set(a).send(fresh).expect(200);
        expect(body).toMatchObject(empty);
        expect(body.scope).not.toEqual(scope);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...fresh, scope, version: 0, design })
          .expect(409);
        await http()
          .post(fetchDesign)
          .set(a)
          .send({ ...fresh, record: 'b' })
          .expect(200, nextB.body);
        await http()
          .post(attach)
          .set(a)
          .send({ ...conversation, version: 3, plans: null })
          .expect(409);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...fresh, record: 'b', scope: oldB.body.scope, version: 1, design: null })
          .expect(200);
        await http()
          .post(attach)
          .set(a)
          .send({ ...conversation, version: 3, plans: null })
          .expect(200);
        expect(await db.query('SELECT scope FROM ci.spatial_designs WHERE review_owner=$1', [owner])).toEqual(
          [],
        );
      });

      it.each(['revision', 'withdrawal'])('erases proposals and decisions on %s', async (reason) => {
        await attachPlans();
        const key = await openDesign();
        const {
          body: { scope },
        } = await http().post(fetchDesign).set(a).send(key).expect(200);
        await http()
          .post(saveDesign)
          .set(a)
          .send({ ...key, scope, version: 0, design })
          .expect(200);
        await http()
          .post(base + '/pair')
          .set(a)
          .send(pair)
          .expect(200);
        expect((await http().post(fetchDesign).set(a).send(key).expect(200)).body.design).toEqual(design);
        if (reason === 'revision') {
          await http()
            .post(base + '/visits')
            .set(a)
            .send({ ...before, revision: 2 })
            .expect(200);
        } else {
          await http()
            .delete(base + '/visits/' + after.visitId + '?revision=1')
            .set(a)
            .expect(200);
        }

        expect(await db.query('SELECT scope FROM ci.spatial_designs WHERE review_owner=$1', [owner])).toEqual(
          [],
        );
        await http().post(fetchDesign).set(a).send(key).expect(404);
      });
    });

    describe('private room geometry and placement', () => {
      const readRoom = base + '/dialogue/room-read';
      const saveRoom = base + '/dialogue/room-save';
      const mesh = {
        origin: 'headset',
        source: 'planes',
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
        position: [0.3, 0.3],
      };
      const requestRoom = async (auth = a, record = 'a', revision = 1) => {
        const { body } = await http()
          .post(review)
          .set(auth)
          .send({ ...selection, beforeRevision: revision, dialogue: true, room: true })
          .expect(200);

        return {
          grant: body.grant as string,
          before: before.visitId,
          after: after.visitId,
          beforeRevision: revision,
          afterRevision: 1,
          record,
        };
      };

      it('does not upgrade a conversation, history, capture or expired grant to room access', async () => {
        const key = await requestRoom();
        const regular = await start();
        for (const [path, body] of [
          [readRoom, key],
          [saveRoom, { ...key, version: 0, room }],
        ] as const) {
          await http().post(path).send(body).expect(401);
          for (const auth of [history, capture, { ...a, 'X-Spatial-Account': other }]) {
            await http().post(path).set(auth).send(body).expect(403);
          }

          for (const bad of [{ grant: regular.grant }, { beforeRevision: 2 }, { after: 'f'.repeat(32) }]) {
            await http()
              .post(path)
              .set(a)
              .send({ ...body, ...bad })
              .expect(404);
          }

          await http().post(path).set(b).send(body).expect(404);
          await http()
            .post(path)
            .set(a)
            .send({ ...body, scope: randomUUID() })
            .expect(400);
        }

        await http()
          .post(review + '/close')
          .set(a)
          .send({ grant: key.grant, viewer: 'oscar' })
          .expect(200);
        await http().post(readRoom).set(a).send(key).expect(404);
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...key, version: 0, room })
          .expect(404);
      });

      it('rejects incomplete geometry and unsupported placements without poisoning the saved room', async () => {
        const key = await requestRoom();
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...key, version: 0, room })
          .expect(200);
        for (const changed of [
          { mesh: { ...mesh, indices: [0, 1, 2] } },
          { position: [2, 2] },
          {
            marks: [
              [0, 0],
              [1, 0],
              [2, 2],
            ],
          },
        ]) {
          await http()
            .post(saveRoom)
            .set(a)
            .send({ ...key, version: 1, room: { ...room, ...changed } })
            .expect(400);
        }

        const { body } = await http().post(readRoom).set(a).send(key).expect(200);
        expect(body).toMatchObject({ version: 1, room });
      });

      it('resumes a placement on another device while isolating records, dialogue and owners', async () => {
        await http()
          .post(base + '/pair')
          .set(b)
          .send(pair)
          .expect(200);
        const key = await requestRoom();
        const desktop = await requestRoom();
        const second = await requestRoom(a, 'b');
        const neighbor = await requestRoom(b);
        const response = await http()
          .post(readRoom)
          .set(a)
          .send(key)
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        const scope = response.body.scope as string;
        expect(scope).toMatch(/^[a-f0-9-]{36}$/);
        expect(response.body).toEqual({ version: 0, room: null, scope });
        const submit = { ...key, version: 0, room };
        for (let retry = 0; retry < 2; retry++) {
          await http().post(saveRoom).set(a).send(submit).expect(200, { version: 1, scope, room });
        }

        await http().post(readRoom).set(a).send(desktop).expect(200, { version: 1, scope, room });
        await http()
          .post(read)
          .set(a)
          .send(await start())
          .expect(200, { version: 0, turns: [] });
        const scopes = new Set([scope]);
        for (const [auth, handle] of [
          [a, second],
          [b, neighbor],
        ] as const) {
          const { body } = await http().post(readRoom).set(auth).send(handle).expect(200);
          expect(body.room).toBeNull();
          scopes.add(body.scope);
        }

        expect(scopes.size).toBe(3);
        const contenders = await Promise.all(
          [key, desktop].map((handle, i) =>
            http()
              .post(saveRoom)
              .set(a)
              .send({ ...handle, version: 1, room: { ...room, position: [i, 1] } }),
          ),
        );
        expect(contenders.map((r) => r.status).sort()).toEqual([200, 409]);
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...desktop, version: 2, room: null })
          .expect(200, { version: 3, scope, room: null });
        await http().post(saveRoom).set(a).send(submit).expect(409);
        await http().post(readRoom).set(a).send(key).expect(200, { version: 3, scope, room: null });
      });

      it('invalidates stale plan placements on replacement without dropping an independent mesh', async () => {
        const key = await requestRoom();
        const second = { ...key, record: 'b' };
        const onPlan = { ...room, mesh: null };
        const dialogue = await start();
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...key, version: 0, room: onPlan })
          .expect(400);
        await http()
          .post(attach)
          .set(a)
          .send({ ...dialogue, plans, version: 0 })
          .expect(200);
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...key, version: 0, room: onPlan })
          .expect(200);
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...second, version: 0, room })
          .expect(200);
        await http()
          .post(append)
          .set(a)
          .send({ ...dialogue, turn, version: 1 })
          .expect(200);
        expect((await http().post(readRoom).set(a).send(key).expect(200)).body.room).toEqual(onPlan);
        await http()
          .post(attach)
          .set(a)
          .send({ ...dialogue, plans: null, version: 2 })
          .expect(200);
        expect((await http().post(readRoom).set(a).send(key).expect(200)).body).toMatchObject({
          version: 2,
          room: null,
        });
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...key, version: 1, room: onPlan })
          .expect(409);
        expect((await http().post(readRoom).set(a).send(second).expect(200)).body).toMatchObject({
          version: 1,
          room,
        });
      });

      it('erases both records and their device namespaces on withdrawal or revision', async () => {
        const key = await requestRoom();
        const original = await http()
          .post(saveRoom)
          .set(a)
          .send({ ...key, version: 0, room })
          .expect(200);
        await http()
          .post(saveRoom)
          .set(a)
          .send({ ...key, version: 0, room, record: 'b' })
          .expect(200);
        const persisted = () =>
          db.query('SELECT scope FROM ci.spatial_rooms WHERE review_owner = $1', [owner]);
        await http()
          .post(base + '/pair')
          .set(a)
          .send(pair)
          .expect(200);
        expect(await persisted()).toHaveLength(2);
        await http()
          .post(base + '/visits')
          .set(a)
          .send({ ...before, revision: 2 })
          .expect(200);
        expect(await persisted()).toEqual([]);
        await http().post(readRoom).set(a).send(key).expect(404);
        const updated = await requestRoom(a, 'a', 2);
        const changed = await http().post(readRoom).set(a).send(updated).expect(200);
        expect(changed.body.scope).not.toEqual(original.body.scope);
        expect(changed.body.room).toBeNull();
        await http()
          .delete(base + '/visits/' + after.visitId + '?revision=1')
          .set(a)
          .expect(200);
        expect(await persisted()).toEqual([]);
      });
    });

    it('preserves dialogue on identical uploads and erases it on revision or withdrawal', async () => {
      const handle = await start();
      await http()
        .post(append)
        .set(a)
        .send({ ...handle, version: 0, turn })
        .expect(200);
      await http()
        .post(base + '/pair')
        .set(a)
        .send(pair)
        .expect(200);
      await http()
        .post(read)
        .set(a)
        .send(handle)
        .expect(200, { version: 1, turns: [turn] });
      const persisted = () =>
        db.query('SELECT version FROM ci.spatial_dialogues WHERE review_owner = $1', [owner]);
      expect(await persisted()).toHaveLength(1);
      await http()
        .post(base + '/visits')
        .set(a)
        .send({ ...before, revision: 2 })
        .expect(200);
      await http().post(read).set(a).send(handle).expect(404);
      expect(await persisted()).toEqual([]);
      const revised = await start(a, 2);
      await http()
        .post(attach)
        .set(a)
        .send({ ...revised, version: 0, plans })
        .expect(200);
      await http()
        .post(append)
        .set(a)
        .send({ ...revised, version: 1, turn })
        .expect(200);
      await http()
        .delete(base + '/visits/' + after.visitId + '?revision=1')
        .set(a)
        .expect(200);
      await http().post(read).set(a).send(revised).expect(404);
      expect(await persisted()).toEqual([]);
    });
  });

  it('keeps a review on the pinned owner and never authorizes with the handle alone', async () => {
    for (const auth of [a, b]) {
      await http()
        .post(base + '/pair')
        .set(auth)
        .send(pair)
        .expect(200);
    }

    const { body } = await http().post(review).set(a).send(selection).expect(200);
    const handle = { viewer: selection.viewer, grant: body.grant };
    for (const [path, input] of [
      [review, selection],
      [review + '/check', handle],
      [review + '/close', handle],
    ] as const) {
      await http().post(path).send(input).expect(401);
      await http().post(path).set('Authorization', a.Authorization).send(input).expect(403);
      await http()
        .post(path)
        .set({ ...a, 'X-Spatial-Account': other })
        .send(input)
        .expect(403);
      await http().post(path).set(history).send(input).expect(403);
      await http().post(path).set(capture).send(input).expect(403);
      await http()
        .post(path)
        .set(a)
        .send({ ...input, owner })
        .expect(400);
    }

    await http().get(compare).set(headers(body.grant)).expect(401);
    await http()
      .post(review + '/check')
      .set(b)
      .send(handle)
      .expect(404);
    await http()
      .post(review + '/close')
      .set(b)
      .send(handle)
      .expect(200, { closed: true });
    await http()
      .post(review + '/check')
      .set(a)
      .send({ ...handle, viewer: 'atlas' })
      .expect(404);
    await http()
      .post(review + '/close')
      .set(a)
      .send({ ...handle, viewer: 'atlas' })
      .expect(200);
    await http()
      .post(review + '/check')
      .set(a)
      .send(handle)
      .expect('cache-control', 'private, no-store')
      .expect(200, { valid: true });
    for (let n = 0; n < 2; n++) {
      await http()
        .post(review + '/close')
        .set(a)
        .send(handle)
        .expect('cache-control', 'private, no-store')
        .expect(200, { closed: true });
    }

    await http()
      .post(review + '/check')
      .set(a)
      .send(handle)
      .expect(404);
  });

  it.each(['oscar', 'compass', 'atlas'])(
    'releases only the approved local observations to %s',
    async (viewer) => {
      const unconfirmed = { ...object, objectId: 'f'.repeat(32), label: 'Private', confirmed: false };
      const original = [before, after].map((visit) => ({
        ...visit,
        roomName: visit.roomName + ' · upload times',
        objects: [...visit.objects, unconfirmed],
      }));
      await http()
        .post(base + '/pair')
        .set(a)
        .send({ ...pair, visits: original })
        .expect(200);
      const start = Date.now();
      const { body } = await http()
        .post(review)
        .set(a)
        .send({ ...selection, viewer })
        .expect('cache-control', 'private, no-store')
        .expect(200);
      expect(body).toEqual({
        grant: expect.stringMatching(/^[a-f0-9]{64}$/),
        expiresAt: expect.any(Number),
        pair: {
          schema: pair.schema,
          visits: original.map((visit) => ({
            ...visit,
            objects: [{ ...visit.objects[0], earth: null, evidenceId: null }],
          })),
        },
      });
      expect(body.expiresAt).toBeGreaterThanOrEqual(start + 600000);
      expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 600000);
      await http().get(one).set(a).expect(200, original[0]);
      await http()
        .post(review + '/check')
        .set(a)
        .send({ viewer, grant: body.grant })
        .expect(200, { valid: true });
      await http()
        .delete(one + '?revision=1')
        .set(a)
        .expect(200);
      await http()
        .post(review + '/check')
        .set(a)
        .send({ viewer, grant: body.grant })
        .expect(404);
      await http()
        .post(review)
        .set(a)
        .send({ ...selection, viewer })
        .expect(404);
    },
  );

  it('refuses substitutions and invalidates an active review on revision change', async () => {
    await http()
      .post(base + '/pair')
      .set(a)
      .send(pair)
      .expect(200);
    await http().post(review).set(b).send(selection).expect(404);
    await http()
      .post(review)
      .set(a)
      .send({ ...selection, viewer: 'other' })
      .expect(400);
    await http()
      .post(review)
      .set(a)
      .send({ ...selection, includeEarth: true })
      .expect(400);
    await http()
      .post(review)
      .set(a)
      .send({ ...selection, beforeRevision: 2 })
      .expect(404);
    await http()
      .post(review)
      .set(a)
      .send({ ...selection, afterRevision: 2 })
      .expect(404);
    const { body } = await http().post(review).set(a).send(selection).expect(200);
    const handle = { grant: body.grant, viewer: selection.viewer };
    await http()
      .post(review + '/check')
      .set(a)
      .send({ ...handle, before: '7'.repeat(32) })
      .expect(400);
    await http()
      .post(base + '/visits')
      .set(a)
      .send({ ...after, revision: 2 })
      .expect(200);
    await http()
      .post(review + '/check')
      .set(a)
      .send(handle)
      .expect(404);
    await http().post(review).set(a).send(selection).expect(404);
    await http()
      .post(review)
      .set(a)
      .send({ ...selection, afterRevision: 2 })
      .expect(200);
  });

  it('isolates the same IDs across accounts and pages one owner at a time', async () => {
    await http()
      .post(base + '/pair')
      .set(a)
      .send(pair)
      .expect(200);
    await http().get(compare).set(b).expect(404);
    await http().get(one).set(b).expect(404);
    await http()
      .get(base + '/visits')
      .set(b)
      .expect(200, { visits: [], nextCursor: null });
    await http()
      .post(base + '/visits')
      .set(b)
      .send({ ...before, roomName: 'Cellar' })
      .expect(200);
    await http()
      .get(one)
      .set(b)
      .expect(200, { ...before, roomName: 'Cellar' });
    await http().get(one).set(a).expect(200, before);
    const first = await http()
      .get(base + '/visits?limit=1')
      .set(a)
      .expect(200);
    expect(first.body.visits).toEqual([after]);
    await http()
      .get(base + '/visits')
      .query({ cursor: first.body.nextCursor })
      .set(a)
      .expect(200, { visits: [before], nextCursor: null });
    await http()
      .get(base + '/visits?cursor=bad')
      .set(a)
      .expect(400);
    await http()
      .get(base + '/visits?limit=51')
      .set(a)
      .expect(400);
  });

  it('projects only approved picker metadata and keeps original visits and cursors compatible', async () => {
    const path = base + '/visits';
    await http()
      .get(base + '/session')
      .set(a)
      .expect(200, {
        version: 1,
        accountId: owner,
        canRead: true,
        canWrite: true,
        canSummarize: true,
        timedSummaries: true,
        canAsk: true,
        canDialogue: true,
        canActivities: true,
        canTwins: true,
      });
    await http()
      .post(base + '/pair')
      .set(a)
      .send(pair)
      .expect(200);
    const summary = (visit: typeof before) => ({
      visitId: visit.visitId,
      placeId: visit.placeId,
      placeName: visit.placeName,
      roomId: visit.roomId,
      roomName: visit.roomName,
      observedAt: visit.observedAt,
      revision: visit.revision,
      objectCount: visit.objects.length,
    });
    const full = await http()
      .get(path + '?limit=1')
      .set(a)
      .expect(200);
    expect(full.body.visits).toEqual([after]);
    const timed = await http()
      .get(path + '?summary=2&limit=1')
      .set(history)
      .expect(200);
    expect(timed.body).toEqual({
      visits: [
        {
          ...summary(after),
          timing: {
            basis: 'capture',
            capturedAt: after.observedAt,
            uploadedAt: null,
            receivedAt: expect.any(String),
          },
        },
      ],
      nextCursor: full.body.nextCursor,
    });
    await http()
      .get(path + '?summary=2')
      .set(capture)
      .expect(403);
    await http()
      .get(path + '?summary=2')
      .set(b)
      .expect(200, { visits: [], nextCursor: null });
    await http()
      .get(path)
      .set(history)
      .query({ summary: '1', placeId: after.placeId, roomId: after.roomId, limit: 1 })
      .expect('cache-control', 'private, no-store')
      .expect(200, { visits: [summary(after)], nextCursor: full.body.nextCursor });
    await http()
      .get(path)
      .set(a)
      .query({ summary: '1', cursor: full.body.nextCursor })
      .expect(200, { visits: [summary(before)], nextCursor: null });
    await http()
      .get(path)
      .set(a)
      .query({ summary: '1', roomId: 'c'.repeat(32) })
      .expect(200, { visits: [], nextCursor: null });
    await http()
      .get(path + '?summary=1')
      .set(b)
      .expect(200, { visits: [], nextCursor: null });
    await http()
      .get(path + '?summary=1')
      .set(capture)
      .expect(403);
    await http()
      .get(path + '?summary=1')
      .set({ ...a, 'X-Spatial-Account': other })
      .expect(403);
    await http()
      .get(path + '?summary=0')
      .set(a)
      .expect(400);
    await http()
      .get(path + '?summary=1&summary=1')
      .set(a)
      .expect(400);
    await http()
      .get(compare)
      .set(a)
      .expect(200)
      .expect(({ body }) => {
        expect(body.before).toEqual(before);
        expect(body.after).toEqual(after);
      });
    await http()
      .post(path)
      .set(a)
      .send({ ...after, revision: 2, roomName: after.roomName + ' · upload times' })
      .expect(409);
    await http()
      .post(path)
      .set(a)
      .send({ ...after, revision: 2, objects: [] })
      .expect(200);
    await http()
      .delete(one + '?revision=1')
      .set(a)
      .expect(200);
    await http()
      .get(path + '?summary=1')
      .set(a)
      .expect(200, { visits: [{ ...summary(after), revision: 2, objectCount: 0 }], nextCursor: null });
  });

  it('handles concurrent retries, source order, same-revision conflicts and atomic pair rollback', async () => {
    const publish = (visit: typeof before) =>
      http()
        .post(base + '/visits')
        .set(a)
        .send(visit);
    await Promise.all([publish(after).expect(200), publish(after).expect(200)]);
    await publish({ ...after, revision: 3 }).expect(200, { visitId: after.visitId, revision: 3 });
    await publish({ ...after, revision: 2 }).expect(409);
    await publish({ ...after, revision: 3, objects: [] }).expect(409);
    await publish({ ...after, revision: 4, roomId: 'f'.repeat(32) }).expect(409);
    await publish({ ...after, revision: 4, observedAt: before.observedAt }).expect(409);
    await http()
      .post(base + '/pair')
      .set(a)
      .send(pair)
      .expect(409);
    await http().get(one).set(a).expect(404);
    await http()
      .get(base + '/visits')
      .set(a)
      .expect(200, { visits: [{ ...after, revision: 3 }], nextCursor: null });
  });

  it('rejects raw evidence, unordered pairs and owner overrides', async () => {
    await http()
      .post(base + '/pair')
      .set(a)
      .send({ ...pair, visits: [after, before] })
      .expect(400);
    await http()
      .post(base + '/visits')
      .set(a)
      .send({ ...before, objects: [{ ...object, photo: 'bytes' }] })
      .expect(400);
    await http()
      .post(base + '/visits')
      .set(a)
      .send({ ...before, userId: other })
      .expect(400);
    await http()
      .get(base + '/visits')
      .set(a)
      .expect(200, { visits: [], nextCursor: null });
  });

  it('removes withdrawn data and prevents stale or newer retries from restoring it', async () => {
    await http()
      .post(base + '/pair')
      .set(a)
      .send(pair)
      .expect(200);
    await http()
      .delete(one + '?revision=2')
      .set(a)
      .expect(409);
    await http().get(one).set(a).expect(200);
    await http()
      .delete(one + '?revision=1')
      .set(a)
      .expect(200);
    await http()
      .delete(one + '?revision=1')
      .set(a)
      .expect(200);
    await http().get(compare).set(history).expect(404);
    await http().get(one).set(history).expect(404);
    await http()
      .post(base + '/visits')
      .set(a)
      .send({ ...before, revision: 2 })
      .expect(409);
    expect(
      await db.query(
        'SELECT snapshot, observed_at FROM ci.reviewed_spatial_visits WHERE user_id=$1 AND visit_id=$2',
        [owner, before.visitId],
      ),
    ).toEqual([{ snapshot: null, observed_at: null }]);
  });
});
