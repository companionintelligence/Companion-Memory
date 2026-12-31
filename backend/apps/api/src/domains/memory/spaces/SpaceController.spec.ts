import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { RequestContextMiddleware } from '@ci/common/context';
import { PORTAL_TOKEN_VERIFIER } from '@ci/common/guards/PortalTokenVerifier';

import { SpaceController } from './SpaceController';
import { answer, SpaceStore } from './SpaceStore';

describe('Scanned Places', () => {
  let app: INestApplication;
  const userId = randomUUID();
  const db = {
    query: jest.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
    transaction: async (work: (session: unknown) => Promise<unknown>) => work(db),
  };
  const publication = (snapshot = {}) => ({
    source: 'place',
    expected: 2,
    snapshot: {
      name: 'Home',
      version: 'v',
      frame: 'f',
      simulated: true,
      objects: [],
      sightings: [],
      ...snapshot,
    },
  });
  beforeAll(async () => {
    const fixture = await Test.createTestingModule({
      controllers: [SpaceController],
      providers: [
        { provide: DataSource, useValue: db },
        {
          provide: PORTAL_TOKEN_VERIFIER,
          useValue: {
            enabled: true,
            verifyAndProvision: async (token: string) => ({
              user: { id: userId },
              credentialRoutes: token === 'owner',
              admin: false,
              limits: token === 'limited' ? { scopes: [], capability: 'read' } : null,
            }),
          },
        },
      ],
    }).compile();
    app = fixture.createNestApplication();
    app.use(new RequestContextMiddleware().use);
    await app.init();
  }, 60000);
  afterAll(async () => {
    await app?.close();
  });
  it('binds the server-provisioned account, never an ID supplied by a client', async () => {
    const response = await request(app.getHttpServer())
      .get('/spaces?userId=' + randomUUID())
      .set('Authorization', 'Bearer owner')
      .expect(200);
    expect(response.body).toEqual({ recipientId: userId, spaces: [] });
    expect(db.query).toHaveBeenCalledWith(expect.any(String), [userId]);
  });
  it('does not let a restricted Portal token issue a grant or read Places', async () => {
    for (const token of ['limited', 'unaddressed']) {
      const client = request(app.getHttpServer());
      await client
        .get('/spaces')
        .set('Authorization', 'Bearer ' + token)
        .expect(403);
      await client
        .post('/spaces/' + randomUUID() + '/share')
        .set('Authorization', 'Bearer ' + token)
        .send({})
        .expect(403);
    }
  });
  it('does not send a Portal credential to the dedicated MCP or Compass readers', async () => {
    const client = request(app.getHttpServer());
    await client.get('/spaces/compass').set('Authorization', 'Bearer owner').expect(401);
    await client.post('/spaces/mcp').set('Authorization', 'Bearer owner').send({}).expect(401);
    await client
      .post('/spaces/mcp')
      .set('Authorization', 'Bearer space_' + 'z'.repeat(43))
      .send({})
      .expect(401);
  });
  it('rejects malformed publication, recipient and owner fields', async () => {
    const client = request(app.getHttpServer());
    await client.post('/spaces/publish').set('Authorization', 'Bearer owner').send({ userId }).expect(400);
    await client
      .post('/spaces/' + randomUUID() + '/share')
      .set('Authorization', 'Bearer owner')
      .send({
        purpose: 'agent',
        label: 'test',
        scope: 'facts',
        recipientId: userId,
        days: 1,
      })
      .expect(400);
  });
  it.each([
    ['another revision', 5, 'Memory has revision 5 of this Place.'],
    ['no such Place', 0, 'This Memory account has no such Place.'],
  ])(
    'tells the publisher the current revision when Memory has %s',
    async (_name, currentRevision, message) => {
      db.query.mockImplementation(async (sql) =>
        sql.startsWith('SELECT id,revision') ? [{ id: randomUUID(), revision: currentRevision }] : [],
      );

      try {
        const response = await request(app.getHttpServer())
          .post('/spaces/publish')
          .set('Authorization', 'Bearer owner')
          .send(publication())
          .expect(409);
        expect(response.body).toEqual({ statusCode: 409, message, currentRevision });
      } finally {
        db.query.mockImplementation(async () => []);
      }
    },
  );
  it('tells the publisher which limit a Place breaks', async () => {
    const sighting = {
      scanId: 's',
      frame: 0,
      detection: 0,
      label: 'chair',
      confidence: 0.5,
      capturedAt: null,
    };
    const reasons: [Record<string, unknown>, RegExp][] = [
      [{ name: 'Home <3' }, /^The Place name must have 1 to 140 characters/],
      [{ name: 'x'.repeat(141) }, /^The Place name must have 1 to 140 characters/],
      [{ sightings: Array(10001).fill(sighting) }, /up to 10,000 camera detections/],
      [{ objects: 'none' }, /^Invalid space request\.$/],
    ];

    for (const [change, reason] of reasons) {
      await expect(new SpaceStore(db as never).publish(userId, publication(change))).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(reason),
      });
    }

    const response = await request(app.getHttpServer())
      .post('/spaces/publish')
      .set('Authorization', 'Bearer owner')
      .send(publication({ name: 'Home <3' }))
      .expect(400);
    expect(response.body.message).toMatch(/^The Place name/);
  });
  it('separates exact counts and sightings and binds pagination to the revision', () => {
    const v: Parameters<typeof answer>[0] = {
      id: randomUUID(),
      scope: 'facts',
      previous: null,
      revision: 2,
      published_at: new Date(),
      snapshot: {
        name: 'Garden',
        version: 'v',
        frame: 'f',
        simulated: true,
        objects: [
          {
            id: 'x',
            label: 'flower bed',
            position: [1, 2, 3],
            geo: null,
            observations: [
              {
                source: 'test',
                scanId: 's',
                objectId: 'x',
                capturedAt: null,
                confidence: null,
                frameHash: 'a'.repeat(64),
              },
            ],
          },
        ],
        sightings: [{ scanId: 's', frame: 1, detection: 0, label: 'bed', confidence: 0.5, capturedAt: null }],
      },
    };
    expect(answer(v, { mode: 'count', label: 'bed' })).toMatchObject({
      reviewedObjects: 0,
      unlinkedSightings: 1,
    });
    expect(JSON.stringify(answer(v, { mode: 'list' }))).not.toMatch(/positionM|frameHash|geo/);
    expect(() => answer(v, { mode: 'list', offset: 1 })).toThrow();
    expect(() => answer(v, { mode: 'list', offset: 1, revision: 1 })).toThrow();
  });
});
