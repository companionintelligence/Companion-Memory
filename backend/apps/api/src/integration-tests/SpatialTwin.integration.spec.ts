import { randomUUID } from 'node:crypto';

import { type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { RequestContextMiddleware } from '@ci/common/context';
import { IdFormatGuard } from '@ci/common/guards';
import { PORTAL_TOKEN_VERIFIER } from '@ci/common/guards/PortalTokenVerifier';
import config from '@ci/configuration';
import { JwtStrategy } from '@ci/domains/auth/services/JwtStrategy';
import { SpatialTwinController } from '@ci/domains/memory/controllers/SpatialTwinController';
import { SpatialTwinService } from '@ci/domains/memory/services/SpatialTwinService';

import { databaseAvailability, resolveConnection } from '../domains/__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../domains/__tests__/support/schemaLock';

const options = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(options);
const describeWithDb = availability.available ? describe : describe.skip;
if (!availability.available) {
  console.warn(`[SpatialTwin.integration] SKIPPED — ${availability.reason}`);
}

const owner = randomUUID();
const other = randomUUID();
const base = '/v1/spatial';

jest.setTimeout(60000);
describeWithDb('owner-only room twins through the release API', () => {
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
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const connection = resolveConnection(options);
    if (!connection) {
      throw new Error('Missing test database');
    }

    db = new DataSource({ type: 'postgres', ...connection });
    await db.initialize();
    lock = await acquireSchemaWriteLock(db, 'SpatialTwin.integration');
    for (const account of [owner, other]) {
      await db.query('INSERT INTO ci.users (id,name,email) VALUES ($1,$2,$3)', [
        account,
        'Spatial test',
        account + '@example.invalid',
      ]);
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [SpatialTwinController],
      providers: [
        { provide: DataSource, useValue: db },
        SpatialTwinService,
        { provide: APP_GUARD, useClass: IdFormatGuard },
        { provide: PORTAL_TOKEN_VERIFIER, useValue: { enabled: false } },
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

    it('uses a real session and refuses absent or switched credentials', async () => {
      const session = base + '/twin-session';
      await http().get(session).expect(401);
      const response = await http().get(session).set('Authorization', a.Authorization).expect(200);
      expect(response.body).toMatchObject({ version: 1, accountId: owner, canTwins: true });
      await http()
        .get(session)
        .set({ ...a, 'X-Spatial-Account': other })
        .expect(403);
      await http().get(path).set('Authorization', a.Authorization).expect(403);
      await http().get(path).set('X-Spatial-Account', owner).expect(401);
    });

    it('requires a pinned owner, scopes the same capture to each account and publishes no history or task', async () => {
      await http().get(path).expect(401);
      const created = await save(0).expect(200);
      const { id } = created.body;
      expect(created.body).toEqual({ id: expect.any(String), version: 1, twin });
      expect(created.headers['cache-control']).toBe('private, no-store');
      const auth = { ...a, 'X-Spatial-Account': other };
      await get(auth).expect(403);
      await save(0, twin, auth).expect(403);
      await remove(id, 1, auth).expect(403);

      await get(b).expect(200, { items: [] });
      await remove(id, 1, b).expect(404);
      await save(1, twin, b).expect(409);
      const otherTwin = await save(0, { ...twin, observed: { ...observed, simulated: true } }, b).expect(200);
      expect(otherTwin.body.id).not.toBe(id);
      await get().expect(200, { items: [created.body] });
      await http()
        .get(base + '/visits')
        .set(a)
        .expect(404);
      await http()
        .get(base + '/activities')
        .set(a)
        .expect(404);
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
        { ...twin, source: observed },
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
            objects: { ...observed.objects, book: { ...point('1', 1), earth: { lat: 1, lng: 2 } } },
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
});
