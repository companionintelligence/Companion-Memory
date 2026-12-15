import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serveSpaceMcp } from './SpaceMcp.ts';
import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const M = process.env.MEMORY_CHECKOUT;
const { answer, SpaceStore } = await import('./SpaceStore.ts');
const db = new PGlite();
const migration = (
  await readFile(M + '/backend/apps/api/db/postgres/migrations/20261215061000_scan_spaces.sql', 'utf8')
).split('-- migrate:down');
const [owner, user, stranger] = [randomUUID(), randomUUID(), randomUUID()];
await db.exec('CREATE SCHEMA ci;CREATE TABLE ci.users(id uuid PRIMARY KEY);' + migration[0]);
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
        observations: [{ scanId: 's', objectId: 'a', capturedAt: null, confidence: 0.8, source: 'manual' }],
      },
    ],
    sightings: [{ label: 'chair', scanId: 's', frame: 0, detection: 0, confidence: 0.88, capturedAt: null }],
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
const grant = await store.share(owner, space, base);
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
const agent = await store.share(owner, space, { label: 'Hermes', days: 1, scope: 'facts', purpose: 'agent' });
const compass = await store.share(owner, space, {
  label: 'Compass',
  days: 1,
  scope: 'spatial',
  purpose: 'compass',
});
assert.equal((await store.compass(compass.token)).features[0].id, 'a');
await no(() => store.compass(agent.token));
await no(() => store.read({ token: compass.token, purpose: 'agent' }));
assert.equal((await store.read({ token: agent.token, purpose: 'agent' })).scope, 'facts');
assert.ok(!JSON.stringify(await store.grants(owner, space)).includes(agent.token));
assert.ok(!JSON.stringify((await db.query('select * from ci.scan_space_grants')).rows).includes(agent.token));
input.snapshot.objects[0].label = 'garden border';
await assert.rejects(store.publish(owner, input), (e) => e.status === 409);
input.expected = 1;
assert.equal((await store.publish(owner, input)).revision, 2);
assert.equal((await ask(owner, { mode: 'changes' })).rows[0].change, 'renamed');
assert.equal((await ask(user, { mode: 'changes' })).baseline, false);
assert.equal((await store.compass(compass.token)).features[0].properties.name, 'garden border');
await store.revoke(owner, space, grant.id);
assert.ok((await store.grants(owner, space)).some((g) => g.id === grant.id && g.revokedAt && !g.active));
await no(() => ask(user, { mode: 'list' }));
await db.query("UPDATE ci.scan_space_grants SET expires_at=now()-interval '1 day' WHERE id=$1", [agent.id]);
await no(() => store.read({ token: agent.token, purpose: 'agent' }));
await no(() => store.remove(user, space, 2));
await no(() => store.remove(owner, space, 1));
await store.remove(owner, space, 2);
await no(() => store.compass(compass.token));
assert.equal((await db.query('SELECT * FROM ci.scan_space_grants')).rows.length, 0);
assert.equal((await db.query('SELECT * FROM ci.scan_space_versions')).rows.length, 0);
const mcpGrant = await store.publish(owner, { ...input, expected: 0 });
await exerciseMcp(mcpGrant.id, store, owner);
if (process.env.SCAN_SOURCE || process.env.SCAN_FIXTURES) await exerciseScan(store, owner, user);
await db.exec(migration[1]);
await db.close();
console.log(
  'PASS • PostgreSQL migration up/down, 3 identities, grants, access boundaries, revision conflicts, rename, scope, expiry, revocation and cascades',
);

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
      for await (const part of req) data += part;
      req.body = JSON.parse(data);
      await serveSpaceMcp(req, res, load, current);
    } catch (e) {
      if (!e.status) console.error(String(e).slice(0, 230));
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
      for await (const part of req) body += part;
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
  const verify = async ({ id, revision }, actual, env) => {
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
    assert.deepEqual(points.features, actual.features);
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
    const envs = JSON.parse(await readFile(S + '/public/simulation/environments.json', 'utf8'));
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
