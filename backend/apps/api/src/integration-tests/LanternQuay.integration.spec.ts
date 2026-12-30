import { createHash, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { RequestContextMiddleware } from '@ci/common/context';
import { configureLanternQuayCors, HOMES_ORIGIN, SYNC_PATH } from '@ci/common/http/lanternQuay';
import { BodyParserMiddleware } from '@ci/common/middleware';
import config from '@ci/configuration';
import { LanternQuayController } from '@ci/domains/auth/controllers/LanternQuayController';
import {
  LanternQuayCheckpointEntity,
  LanternQuayGrantEntity,
} from '@ci/domains/auth/entities/LanternQuayEntity';
import { SessionEntity } from '@ci/domains/auth/entities/SessionEntity';
import { AuthService } from '@ci/domains/auth/services/AuthService';
import { JwtStrategy } from '@ci/domains/auth/services/JwtStrategy';
import { LanternQuayService } from '@ci/domains/auth/services/LanternQuayService';
import { UserEntity } from '@ci/domains/user';

import { databaseAvailability, resolveConnection } from '../domains/__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../domains/__tests__/support/schemaLock';

const options = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(options);
const describeWithDb = availability.available ? describe : describe.skip;
if (!availability.available) {
  console.warn(`[LanternQuay.integration] SKIPPED — ${availability.reason}`);
}

const owner = randomUUID();
const guest = randomUUID();
const approve = '/lantern-quay/approve';
const checkpoint = {
  version: 1,
  life: 'A private note',
  encounters: null,
  festival: '[0,1]',
  bookmark: { district: 'village', view: 'workplace', resident: 'rose' },
  relationships: { rose: 1, nell: 2, felix: 3, hugo: 4, nadia: 5, liv: 6 },
};

jest.setTimeout(60000);
describeWithDb('Lantern Quay on the Memory API', () => {
  let db: DataSource;
  let lock: SchemaLock | null = null;
  let app: INestApplication;
  let auth: AuthService;
  const http = () => request(app.getHttpServer());
  const jwt = new JwtService({ secret: config.auth.jwt.authTokenSecret });

  async function signIn(userId = owner) {
    const { sessionId, sessionToken } = await auth.issueSessionToken(userId, {});

    return {
      sessionId,
      headers: {
        Authorization: 'Bearer ' + auth.issueAccessToken(userId, sessionId),
        'X-Spatial-Account': userId,
        Cookie: config.auth.cookies.sessionTokenName + '=' + sessionToken,
      },
    };
  }

  async function connect(userId = owner) {
    const { sessionId, headers } = await signIn(userId);
    const { body } = await http().post(approve).set(headers).expect(200);
    expect(body.token).toMatch(/^[\w-]{43}$/);
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 8 * 3600 * 1000 + 1000);

    return { sessionId, token: String(body.token) };
  }

  const sync = (token: string, input: object = { op: 'load' }) =>
    http()
      .post(SYNC_PATH)
      .set('Origin', HOMES_ORIGIN)
      .set('Authorization', 'Quay ' + token)
      .send(input);

  beforeAll(async () => {
    const connection = resolveConnection(options);
    if (!connection) {
      throw new Error('Missing test database');
    }

    db = new DataSource({
      type: 'postgres',
      ...connection,
      entities: [UserEntity, SessionEntity, LanternQuayCheckpointEntity, LanternQuayGrantEntity],
    });
    await db.initialize();
    lock = await acquireSchemaWriteLock(db, 'LanternQuay.integration');
    for (const userId of [owner, guest]) {
      await db.query('INSERT INTO ci.users (id,name,email) VALUES ($1,$2,$3)', [
        userId,
        'Quay test',
        userId + '@example.invalid',
      ]);
    }

    auth = new AuthService(jwt, db.getRepository(SessionEntity));
    const strategy = new JwtStrategy(
      {
        findById: (_ctx: unknown, id: string) =>
          db.getRepository(UserEntity).findOne({ where: { id }, select: { id: true } }),
      } as never,
      auth,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [LanternQuayController],
      providers: [
        { provide: DataSource, useValue: db },
        { provide: JwtService, useValue: jwt },
        { provide: AuthService, useValue: auth },
        { provide: JwtStrategy, useValue: strategy },
        LanternQuayService,
      ],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(cookieParser());
    configureLanternQuayCors(app, { origin: ['https://localhost'], credentials: true });
    app.use(new RequestContextMiddleware().use);
    const parser = new BodyParserMiddleware(new Reflector(), {} as never);
    app.use(parser.use.bind(parser));
    await app.init();
  });

  afterEach(async () => {
    await db.query('DELETE FROM ci.sessions WHERE user_id = ANY($1::uuid[])', [[owner, guest]]);
    await db.query('DELETE FROM ci.lantern_quay_checkpoints WHERE user_id = ANY($1::uuid[])', [
      [owner, guest],
    ]);
  });

  afterAll(async () => {
    await app?.close();
    if (db?.isInitialized) {
      await db.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [[owner, guest]]);
      await lock?.release();
      await db.destroy();
    }
  });

  it('requires a matching web session, denies account switches and never accepts a Quay token for approval', async () => {
    const { headers } = await signIn();
    const second = await signIn();
    await http().post(approve).expect(401);
    await http().post(approve).set(headers).set('X-Spatial-Account', guest).expect(403);
    await http().post(approve).set(headers).set('Cookie', second.headers.Cookie).expect(401);
    await http()
      .post(approve)
      .set(headers)
      .set('Authorization', 'Bearer ' + jwt.sign({ sub: owner }))
      .expect(401);
    const { token } = await connect();
    await http()
      .post(approve)
      .set(headers)
      .set('Authorization', 'Quay ' + token)
      .expect(401);
    await http()
      .post(SYNC_PATH)
      .set('Origin', HOMES_ORIGIN)
      .set('Authorization', headers.Authorization)
      .send({ op: 'load' })
      .expect(401);
    await sync(token).set('Cookie', headers.Cookie).expect(403);
  });

  it('confines cross-origin access to the single Homes route, without cookie credentials', async () => {
    const ask = (path: string, origin: string) =>
      http()
        .options(path)
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Authorization, Content-Type');
    // Hub forwards cookie-free app authentication to Memory on this prefix.
    expect(SYNC_PATH).toBe('/authenticate/lantern-quay/sync');
    const result = await ask(SYNC_PATH, HOMES_ORIGIN).expect(204);
    expect(result.headers['access-control-allow-origin']).toBe(HOMES_ORIGIN);
    expect(result.headers['access-control-allow-credentials']).toBeUndefined();
    expect(result.headers['access-control-allow-methods']).toBe('POST');
    expect(
      (await ask(SYNC_PATH, 'https://localhost')).headers['access-control-allow-origin'],
    ).toBeUndefined();
    expect(
      (await ask('/authenticate/refresh', 'https://localhost')).headers['access-control-allow-credentials'],
    ).toBe('true');
    for (const path of [approve, '/lantern-quay/revoke', '/lantern-quay/sync', '/authenticate/refresh']) {
      expect((await ask(path, HOMES_ORIGIN)).headers['access-control-allow-origin']).toBeUndefined();
    }

    const { token } = await connect();
    await sync(token).set('Origin', 'https://localhost').expect(403);
    await sync(token)
      .set('Origin', HOMES_ORIGIN + '.invalid')
      .expect(403);
    await sync(token)
      .expect('Cache-Control', /private, no-store/)
      .expect(200);
    await sync(token)
      .send({ op: 'bad' })
      .expect('Cache-Control', /private, no-store/)
      .expect(400);
  });

  it('restores from a second session, keeps other users separate and fences deletion and competing writes', async () => {
    const a = await connect();
    const b = await connect();
    const c = await connect(guest);
    const empty = { revision: 0, checkpoint: null };
    await sync(a.token).expect(200, empty);
    await sync(a.token, { op: 'save', revision: 7, checkpoint }).expect(409);
    const save = { op: 'save', revision: 0, checkpoint };
    const first = await Promise.all([a, b].map(({ token }) => sync(token, save)));
    expect(first.map((r) => r.status).sort()).toEqual([200, 409]);
    await sync(b.token).expect(200, { revision: 1, checkpoint });
    await sync(c.token).expect(200, empty);
    await sync(b.token, save).expect(409);
    const replies = await Promise.all(
      [a, b].map(({ token }, i) =>
        sync(token, {
          ...save,
          revision: 1,
          checkpoint: { ...checkpoint, life: 'other'.repeat(30000) + i },
        }),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    const who = replies.findIndex((r) => r.status === 200);
    await sync(b.token).expect(200, {
      revision: 2,
      checkpoint: { ...checkpoint, life: 'other'.repeat(30000) + who },
    });
    await sync(a.token, { op: 'erase', revision: 1 }).expect(409);
    await sync(b.token, { op: 'erase', revision: 2 }).expect(200, { revision: 3 });
    await sync(a.token).expect(200, { revision: 3, checkpoint: null });
    await sync(a.token, { ...save, revision: 2 }).expect(409);
    await sync(a.token, save).expect(409);
    await sync(a.token, { ...save, revision: 3 }).expect(200, { revision: 4 });
  });

  it('revokes only the selected grant on disconnect and invalidates grants on logout or expiry', async () => {
    const a = await connect();
    const b = await connect();
    const c = await connect();
    const d = await connect();
    await sync(a.token, { op: 'disconnect' }).expect(200, { disconnected: true });
    await sync(a.token).expect(401);
    await http()
      .post('/lantern-quay/revoke')
      .set('Authorization', 'Quay ' + b.token)
      .expect(200);
    await sync(b.token).expect(401);
    await db.query('DELETE FROM ci.sessions WHERE id = $1', [c.sessionId]);
    await sync(c.token).expect(401);
    await sync(d.token).expect(200);
    await db.query('UPDATE ci.lantern_quay_grants SET expires_at = now() WHERE session_id = $1', [
      d.sessionId,
    ]);
    await sync(d.token).expect(401);
  });

  it('saves only a digest, checks session expiry and ends access immediately on account deletion', async () => {
    const { token, sessionId } = await connect();
    const { token_hash } = await db
      .getRepository(LanternQuayGrantEntity)
      .findOneByOrFail({ session_id: sessionId });
    expect(token_hash).toEqual(createHash('sha256').update(token).digest());
    await db.query('UPDATE ci.sessions SET expires_at = now() WHERE id = $1', [sessionId]);
    await sync(token).expect(401);
    const second = await connect();
    try {
      await db.query('UPDATE ci.users SET deleted_at = now() WHERE id = $1', [owner]);
      await sync(second.token).expect(401);
      await sync(second.token, { op: 'save', revision: 0, checkpoint }).expect(401);
    } finally {
      await db.query('UPDATE ci.users SET deleted_at = NULL WHERE id = $1', [owner]);
    }
  });

  it('keeps an unfamiliar restored checkpoint private without clearing or rewriting it', async () => {
    const { token } = await connect();
    await db.query('INSERT INTO ci.lantern_quay_checkpoints (user_id,revision,checkpoint) VALUES ($1,1,$2)', [
      owner,
      { ...checkpoint, version: 2 },
    ]);
    const result = await sync(token).expect(503);
    expect(result.text).not.toContain('A private note');
    await sync(token, { op: 'save', revision: 0, checkpoint }).expect(409);
  });

  it('rejects extra account data, incomplete casts, unsafe sizes and malformed JSON without echoing notes', async () => {
    const { token } = await connect();
    for (const value of [
      { ...checkpoint, userId: guest },
      { ...checkpoint, relationships: { nell: 1 } },
      { ...checkpoint, relationships: { ...checkpoint.relationships, liv: 10000 } },
      { ...checkpoint, bookmark: { ...checkpoint.bookmark, resident: 'other' } },
      { ...checkpoint, life: 'ø'.repeat(300000) },
      { ...checkpoint, encounters: 'z'.repeat(16385) },
      { ...checkpoint, festival: '\u0000' },
      { ...checkpoint, life: '\ud800' },
    ]) {
      const r = await sync(token, { op: 'save', revision: 0, checkpoint: value }).expect(400);
      expect(r.text).not.toContain('A private note');
    }

    await sync(token, {
      op: 'save',
      revision: 0,
      checkpoint: { ...checkpoint, life: 'z'.repeat(1100000) },
    }).expect(413);
    const broken = await http()
      .post(SYNC_PATH)
      .set('Origin', HOMES_ORIGIN)
      .set('Authorization', 'Quay ' + token)
      .type('json')
      .send('{"private":"A private note"')
      .expect(400);
    expect(broken.text).not.toContain('A private note');
    await sync(token).expect(200, { revision: 0, checkpoint: null });
  });
});
