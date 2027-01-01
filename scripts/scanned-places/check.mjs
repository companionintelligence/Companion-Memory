import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serveSpaceMcp } from './SpaceMcp.ts';
import { scratch, restoreCheck } from './scratch.mjs';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const M = process.env.MEMORY_CHECKOUT;
const { answer, SpaceStore } = await import('./SpaceStore.ts');
const db = await scratch();
try {
  await run();
} finally {
  await db.close();
}

async function run() {
  const migration = (
    await readFile(M + '/backend/apps/api/db/postgres/migrations/20261215061000_scan_spaces.sql', 'utf8')
  ).split('-- migrate:down');
  const [owner, user, stranger] = [randomUUID(), randomUUID(), randomUUID()];
  await db.exec(
    `CREATE SCHEMA ci;CREATE TABLE ci.users(id uuid PRIMARY KEY,deleted_at timestamptz);
CREATE TABLE ci.peer_links(id uuid PRIMARY KEY,owner_user_id uuid REFERENCES ci.users(id),peer_issuer text,
 peer_subject text,status text,revoked_at timestamptz);` + migration[0],
  );
  await db.query('INSERT INTO ci.users VALUES ($1),($2),($3)', [owner, user, stranger]);
  const adapt = (d) => ({ query: async (sql, params) => (await d.query(sql, params)).rows });
  const store = new SpaceStore({
    ...adapt(db),
    transaction: (work) => db.transaction((tx) => work(adapt(tx))),
  });
  const input = {
    source: randomUUID(),
    expected: 0,
    snapshot: {
      name: 'Garden',
      version: 'v1',
      simulated: true,
      frame: 'a',
      objects: [
        {
          id: 'a',
          label: 'flower bed',
          position: [1, 2, 3],
          geo: { lon: 25, lat: 36, height: null, accuracyM: 2, approximate: true },
          observations: [
            {
              scanId: 's',
              objectId: 'a',
              capturedAt: '2026-12-01T12:00:00Z',
              confidence: 0.8,
              source: 'manual',
              observedLabel: 'Raised planter',
              room: 'Patio',
            },
          ],
        },
      ],
      sightings: [
        { label: 'chair', scanId: 's', frame: 0, detection: 0, confidence: 0.88, capturedAt: null },
      ],
    },
  };
  const receipt = await store.publish(owner, input);
  assert.deepEqual(await store.publish(owner, input), receipt);
  const space = receipt.id;
  const ask = async (userId, q) => answer(await store.read({ userId, space }), q);
  const no = (fn) => assert.rejects(fn, (e) => e.status === 404);
  await no(() => ask(user, { mode: 'list' }));
  assert.equal((await store.list(user)).spaces.length, 0);
  const base = { label: 'Visitor', days: 3, scope: 'facts', purpose: 'person', recipientId: user };
  await no(() => store.share(stranger, space, base));
  const peerId = randomUUID();
  const subject = 'ck1:' + randomBytes(32).toString('base64url');
  await db.query("INSERT INTO ci.peer_links VALUES ($1,$2,'ck1',$3,'active',null)", [peerId, owner, subject]);
  const remote = { action: 'ask', id: space, question: { mode: 'list' } };
  const peerAccess = { purpose: 'peer', scope: 'facts', label: 'Other Memory', days: 1, peerId };
  await no(() => store.peerQuery(subject, remote));
  await no(() => store.share(stranger, space, peerAccess));
  const peerGrant = await store.share(owner, space, peerAccess);
  assert.equal(peerGrant.token, null);
  assert.equal((await store.peerQuery(subject, { action: 'list' })).spaces.length, 1);
  assert.equal((await store.peerQuery(subject, remote)).rows[0].geo, undefined);
  await no(() => store.peerQuery(subject, { ...remote, question: { mode: 'changes' } }));
  await no(() => store.peerQuery(subject + 'b', remote));
  await db.query('UPDATE ci.peer_links SET peer_subject=$2 WHERE id=$1', [peerId, subject + 'b']);
  await no(() => store.peerQuery(subject + 'b', remote));
  await no(() => store.peerQuery(subject, remote));
  await db.query('UPDATE ci.peer_links SET peer_subject=$2,revoked_at=now() WHERE id=$1', [peerId, subject]);
  await no(() => store.peerQuery(subject, remote));
  await store.revoke(owner, space, peerGrant.id);
  await db.query('UPDATE ci.peer_links SET revoked_at=null WHERE id=$1', [peerId]);
  await no(() => store.peerQuery(subject, remote));
  const audience = { purpose: 'person', scope: 'facts', recipientId: user, revision: 1 };
  await no(() => store.preview(stranger, space, audience));
  await no(() => store.preview(owner, space, { ...audience, recipientId: randomUUID() }));
  await no(() =>
    store.preview(owner, space, { purpose: 'peer', scope: 'spatial', peerId: randomUUID(), revision: 1 }),
  );
  const factsPreview = await store.preview(owner, space, audience);
  assert.ok(!JSON.stringify(factsPreview).includes('Patio'));
  assert.equal((await store.grants(owner, space)).filter((g) => g.active).length, 0);
  await no(() => store.share(owner, space, { ...base, revision: 2 }));
  const grant = await store.share(owner, space, { ...base, revision: 1 });
  assert.deepEqual(factsPreview.projection, await ask(user, { mode: 'list' }));
  await no(() => store.viewer(user, space));
  const mapGrant = await store.share(owner, space, { ...base, scope: 'spatial', revision: 1 });
  const effective = await store.preview(owner, space, audience);
  assert.equal(effective.scope, 'spatial');
  assert.deepEqual(effective.projection, await ask(user, { mode: 'list' }));
  assert.equal(
    (await ask(user, { mode: 'find', label: ' raised  planter ' })).rows[0].lastSeenRoom.room,
    'Patio',
  );
  const mapPreview = await store.preview(owner, space, { purpose: 'compass', scope: 'spatial', revision: 1 });
  assert.deepEqual(effective.viewer, await store.viewer(user, space));
  assert.ok(
    !/position|geometry|coordinates|frameHash|objectId|scanId/.test(JSON.stringify(effective.viewer)),
  );
  await no(() => store.viewer(stranger, space));
  await store.revoke(owner, space, mapGrant.id);
  await no(() => store.viewer(user, space));
  assert.deepEqual(factsPreview.projection, await ask(user, { mode: 'list' }));
  assert.equal((await store.list(user)).spaces[0].owner, false);
  assert.equal((await ask(user, { mode: 'count', label: 'bed' })).reviewedObjects, 0);
  const counted = await ask(user, { mode: 'count' });
  assert.equal(counted.reviewedObjects, 1);
  assert.equal(counted.unlinkedSightings, 1);
  assert.equal(counted.rows[0].id, 'a');
  assert.equal(counted.rows[0].observations[0].scanId, 's');
  assert.equal(counted.rows[0].geo, undefined);
  assert.equal((await ask(user, { mode: 'find', label: 'flower bed' })).rows[0].geo, undefined);
  assert.equal((await ask(user, { mode: 'sightings' })).uniqueObjects, null);
  await no(() => ask(stranger, { mode: 'count' }));
  await no(() => store.revoke(user, space, grant.id));
  const agent = await store.share(owner, space, {
    label: 'Hermes',
    days: 1,
    scope: 'facts',
    purpose: 'agent',
  });
  const compass = await store.share(owner, space, {
    label: 'Compass',
    days: 1,
    scope: 'spatial',
    purpose: 'compass',
  });
  assert.deepEqual(mapPreview.projection, await store.compass(compass.token));
  assert.equal((await store.compass(compass.token)).features[0].id, 'a');
  await no(() => store.compass(agent.token));
  await no(() => store.read({ token: compass.token, purpose: 'agent' }));
  assert.equal((await store.read({ token: agent.token, purpose: 'agent' })).scope, 'facts');
  assert.ok(!JSON.stringify(await store.grants(owner, space)).includes(agent.token));
  assert.ok(
    !JSON.stringify((await db.query('select * from ci.scan_space_grants')).rows).includes(agent.token),
  );
  const oldFocus = (await ask(owner, { mode: 'list' })).rows[0].focusRef;
  assert.match(oldFocus, /^[a-f0-9]{64}$/);
  assert.equal((await ask(user, { mode: 'list' })).rows[0].focusRef, undefined);
  // A changed set after a lost reply: refused, with the revision to name once the owner agrees.
  input.snapshot.objects[0].label = 'garden border';
  await assert.rejects(store.publish(owner, input), (e) => e.status === 409 && e.currentRevision === 1);
  input.expected = 1;
  assert.equal((await store.publish(owner, input)).revision, 2);
  assert.equal((await ask(owner, { mode: 'changes' })).rows[0].change, 'renamed');
  assert.equal((await ask(user, { mode: 'changes' })).baseline, false);
  assert.equal((await store.compass(compass.token)).features[0].properties.name, 'garden border');
  assert.notEqual((await store.compass(compass.token)).features[0].properties.focusRef, oldFocus);
  await store.revoke(owner, space, grant.id);
  assert.ok((await store.grants(owner, space)).some((g) => g.id === grant.id && g.revokedAt && !g.active));
  await no(() => ask(user, { mode: 'list' }));
  await db.query("UPDATE ci.scan_space_grants SET expires_at=now()-interval '1 day' WHERE id=$1", [agent.id]);
  await no(() => store.read({ token: agent.token, purpose: 'agent' }));
  await no(() => store.remove(user, space, 2));
  await no(() => store.remove(owner, space, 1));
  const oldObjects = input.snapshot.objects;
  input.snapshot.objects = [];
  input.expected = 2;
  assert.equal((await store.publish(owner, input)).revision, 3);
  const compare = { since: 1, revision: 3, mode: 'changes' };
  const changes = await store.compare(owner, space, compare);
  assert.equal(changes.rows[0].change, 'no longer in reviewed set');
  assert.equal(changes.rows[0].label, 'flower bed');
  assert.equal(changes.currentCount, 0);
  assert.equal(changes.priorCount, 1);
  await no(() => store.compare(stranger, space, compare));
  await store.share(owner, space, { ...base, scope: 'spatial' });
  await no(() => store.compare(user, space, compare));
  await assert.rejects(store.compare(owner, space, { ...compare, revision: 2 }), (e) => e.status === 409);
  await store.remove(owner, space, 3);
  input.snapshot.objects = oldObjects;
  await no(() => store.compass(compass.token));
  assert.equal((await db.query('SELECT * FROM ci.scan_space_grants')).rows.length, 0);
  assert.equal((await db.query('SELECT * FROM ci.scan_space_versions')).rows.length, 0);
  // Deleted in Memory: refused under the old number, and published as a new Place under the one it names.
  await assert.rejects(
    store.publish(owner, { ...input, expected: 3 }),
    (e) => e.status === 409 && e.currentRevision === 0,
  );
  assert.equal((await db.query('SELECT * FROM ci.scan_spaces')).rows.length, 0);
  const refused = (change, reason) =>
    assert.rejects(
      store.publish(owner, { ...input, expected: 0, snapshot: { ...input.snapshot, ...change } }),
      (e) => e.status === 400 && reason.test(e.message),
    );
  await refused({ name: 'Home <3' }, /^The Place name/);
  await refused({ sightings: Array(10001).fill(input.snapshot.sightings[0]) }, /10,000 camera detections/);
  const mcpGrant = await store.publish(owner, { ...input, expected: 0 });
  assert.notEqual(mcpGrant.id, space);
  assert.equal(mcpGrant.revision, 1);
  await exerciseMcp(mcpGrant.id, store, owner);
  if (process.env.SCAN_SOURCE || process.env.SCAN_FIXTURES) {
    await exerciseScan(store, owner, user);
  }

  await store.share(owner, mcpGrant.id, base);
  const before = await store.list(user);
  await restoreCheck(db, migration);
  assert.deepEqual(await store.list(user), before);
  assert.equal((await store.list(stranger)).spaces.length, 0);
  await exerciseEndedOwner(db, store, { owner, user, space: mcpGrant.id, subject, peerAccess });
  await db.exec(migration[1]);
}

console.log(
  'PASS • PostgreSQL migration up/down, 3 identities, grants, access boundaries, revision conflicts, rename, scope, expiry, revocation, ended owner and cascades',
);

// Deleting an account revokes its shares in the same transaction (UserService.closeSharedAccess).
// The store refuses on its own too: an account that ended before that was added still has open ones.
async function exerciseEndedOwner(db, store, { owner, user, space, subject, peerAccess }) {
  const days = 1;
  const agent = await store.share(owner, space, { label: 'Agent', days, scope: 'facts', purpose: 'agent' });
  const compass = await store.share(owner, space, {
    label: 'Compass',
    days,
    scope: 'spatial',
    purpose: 'compass',
  });
  await store.share(owner, space, peerAccess);
  const readers = {
    person: () => store.read({ userId: user, space }),
    agentKey: () => store.read({ token: agent.token, purpose: 'agent' }),
    compassKey: () => store.compass(compass.token),
    linkedMemory: () => store.peerQuery(subject, { action: 'ask', id: space, question: { mode: 'list' } }),
  };
  const listed = async () => [
    (await store.list(user)).spaces.length,
    (await store.peerQuery(subject, { action: 'list' })).spaces.length,
  ];
  const reached = async () => {
    const names = [];
    for (const [name, read] of Object.entries(readers)) {
      const refusal = await read().then(
        () => null,
        (e) => e,
      );
      if (!refusal) {
        names.push(name);
      } else {
        assert.equal(refusal.status, 404, name + ': ' + refusal);
      }
    }

    return names;
  };

  assert.deepEqual(await reached(), ['person', 'agentKey', 'compassKey', 'linkedMemory']);
  assert.deepEqual(await listed(), [1, 1]);
  await db.query('UPDATE ci.users SET deleted_at=now() WHERE id=$1', [owner]);
  assert.deepEqual(await reached(), [], 'still read after the owner deleted the account');
  assert.deepEqual(await listed(), [0, 0], 'still listed after the owner deleted the account');
  await db.query('UPDATE ci.users SET deleted_at=NULL WHERE id=$1', [owner]);
}

async function exerciseMcp(space, store, owner) {
  const agent = await store.share(owner, space, {
    label: 'Hermes',
    days: 1,
    scope: 'facts',
    purpose: 'agent',
  });
  const server = createServer(async (req, res) => {
    try {
      const token = req.headers.authorization?.replace(/^Bearer /, '');
      const load = () => store.read({ token, purpose: 'agent' });
      const current = await load();
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();

        return;
      }

      let data = '';
      for await (const part of req) {
        data += part;
      }

      req.body = JSON.parse(data);
      await serveSpaceMcp(req, res, load, current);
    } catch (e) {
      if (!e.status) {
        console.error(String(e).slice(0, 230));
      }

      res.writeHead(e.status === 404 ? 401 : 500);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = new URL('http://127.0.0.1:' + server.address().port + '/api/spaces/mcp');
    const client = new Client({ name: 'test', version: '1.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: 'Bearer ' + agent.token } },
      }),
    );
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'count_objects',
      'find_object',
      'list_objects',
      'list_places',
      'search_sightings',
    ]);
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, name + ' ' + JSON.stringify(result.content).slice(0, 160));

      return result.structuredContent;
    };

    assert.equal((await call('list_places')).place, space);
    assert.equal((await call('count_objects', { label: 'bed' })).reviewedObjects, 0);
    assert.equal((await call('count_objects', {})).rows[0].observations[0].objectId, 'a');
    assert.equal((await call('find_object', { label: 'garden border' })).rows[0].geo, undefined);
    assert.equal((await call('search_sightings')).uniqueObjects, null);
    assert.equal((await call('list_objects')).rows[0].id, 'a');
    await store.revoke(owner, space, agent.id);
    await assert.rejects(client.listTools());
    await client.close();
    console.log('PASS • live MCP SDK Streamable HTTP, 5 tools and revoked transport');
  } finally {
    server.close();
  }
}

async function exerciseScan(store, owner, user) {
  const { SCAN_SOURCE: S, SCAN_FIXTURES: W } = process.env;
  assert.ok(S && W, 'Provide both SCAN_SOURCE and SCAN_FIXTURES as absolute paths');

  process.chdir(S);
  const { withServer } = await import(S + '/scripts/simulation-server.mjs');
  let matched = 0;
  const bridge = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/api/spaces/publish');
      assert.equal(req.headers['x-api-key'], 'fixture-only');
      let body = '';
      for await (const part of req) {
        body += part;
      }

      const receipt = await store.publish(owner, JSON.parse(body));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(receipt));
    } catch (e) {
      console.error(String(e).slice(0, 420));
      res.writeHead(e.status ?? 400);
      res.end();
    }
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  const verify = async ({ id, revision }, actual, env, thingIds) => {
    assert.equal(revision, 1);
    const link = await store.share(owner, id, {
      label: 'Compass',
      purpose: 'compass',
      scope: 'spatial',
      days: 1,
    });
    const permission = await store.share(owner, id, {
      label: 'Account',
      purpose: 'person',
      recipientId: user,
      scope: 'facts',
      days: 1,
    });
    const view = await store.read({ userId: user, space: id });
    const list = answer(view, { mode: 'list', limit: 50 });
    const points = await store.compass(link.token);
    const ownerAnswer = answer(await store.read({ userId: owner, space: id }), { mode: 'list', limit: 50 });
    const exported = points.features.map((feature) => {
      const { focusRef, ...properties } = feature.properties;
      assert.match(focusRef, /^[a-f0-9]{64}$/);
      assert.equal(ownerAnswer.rows.find((row) => row.id === feature.id).focusRef, focusRef);

      return { ...feature, properties };
    });
    assert.deepEqual(exported, actual.features);
    // Replay only simulated points. Never write the share token or a working focus reference.
    if (process.env.SCAN_COMPASS_FEEDS) {
      assert.equal(points.simulated, true);
      assert.match(env.name, /^[a-z0-9_-]+$/i);
      assert.deepEqual(Object.values(thingIds).sort(), exported.map((f) => f.id).sort());
      await writeFile(
        join(process.env.SCAN_COMPASS_FEEDS, env.name + '.json'),
        JSON.stringify({ thingIds, projection: { ...points, features: exported } }),
        { mode: 0o600, flag: 'wx' },
      );
    }

    assert.deepEqual(
      list.rows.map((x) => x.id),
      actual.features.map((x) => x.id),
    );
    assert.equal(list.simulated, true);
    assert.ok(list.rows.every((x) => !('geo' in x) && !('positionM' in x)));
    await store.revoke(owner, id, permission.id);
    await assert.rejects(store.read({ userId: user, space: id }));
    await store.revoke(owner, id, link.id);
    await assert.rejects(store.compass(link.token));
    matched += list.rows.length;
    console.log('Verified', env.name, list.matched);
  };

  try {
    const catalog = JSON.parse(await readFile(S + '/public/simulation/environments.json', 'utf8'));
    const envs = process.env.SCAN_RECOGNITION_SCENES
      ? JSON.parse(await readFile(process.env.SCAN_RECOGNITION_SCENES, 'utf8'))
      : catalog;
    assert.deepEqual(
      envs.map((e) => e.name),
      catalog.map((e) => e.name),
    );
    await withServer(
      async (check) => {
        for (const env of envs) {
          const dir = W + '/' + env.name;
          await check({
            env,
            glb: await readFile(dir + '/scan.glb'),
            metadata: JSON.parse(await readFile(dir + '/metadata.json')),
          });
        }
      },
      15,
      { port: bridge.address().port, verify },
    );
    console.log('PASS', matched, 'objects in', envs.length, 'Places');
  } finally {
    bridge.close();
  }
}
