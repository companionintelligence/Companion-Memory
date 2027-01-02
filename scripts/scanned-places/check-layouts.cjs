// Launched by Companion-Scan/scripts/recognition/check-layouts.sh from private scratch.
// PGlite is resolved before enabling Memory's PnP loader. Use the API's installed
// compiler and decorators in this process only. Never connect to the user's DB.
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict'),
  fs = require('fs'),
  Module = require('node:module');
const { PGlite } = require('@electric-sql/pglite');
const { randomUUID } = require('node:crypto');
const [, , cwd, scan] = process.argv;
const source = cwd + '/backend/apps/api/src/domains/memory/';
const req = Module.createRequire(cwd + '/backend/apps/api/package.json');
require(cwd + '/.pnp.cjs').setup();
const ts = req('typescript');
require.extensions['.ts'] = function (mod, path) {
  const txt = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: {
      experimentalDecorators: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  mod._compile(txt, path);
};
const { SpatialVisitService } = req(source + 'services/SpatialVisitService.ts');
const { SpatialReviews } = req(source + 'spatialReview.ts');
const { designSave } = req(source + 'spatialDesign.ts');
const { dialoguePlans } = req(source + 'spatialDialogue.ts');
async function run() {
  const { savedPlans } = await import(pathToFileURL(scan + '/src/viewer/guide/plan-attach-file.ts'));
  const { readDialogue } = await import(pathToFileURL(scan + '/src/viewer/guide/guideChannel.ts'));
  const db = new PGlite();
  try {
    const migrations = cwd + '/backend/apps/api/db/postgres/migrations/';
    await db.exec('create schema ci;create table ci.users(id uuid primary key);');
    const files = fs
      .readdirSync(migrations)
      .filter((s) =>
        /_(reviewed_spatial_visits|spatial_dialogues|private_spatial_rooms|private_spatial_designs)\.sql$/.test(
          s,
        ),
      )
      .sort();
    assert.equal(files.length, 4);
    for (const f of files) await db.exec(fs.readFileSync(migrations + f, 'utf8').split('-- migrate:down')[0]);
    const manager = (target) => ({ query: async (sql, args) => (await target.query(sql, args)).rows });
    const connection = {
      manager: manager(db),
      query: manager(db).query,
      transaction: (...args) => db.transaction((tx) => args.at(-1)(manager(tx))),
    };
    const visits = new SpatialVisitService(connection),
      reviews = new SpatialReviews(visits);
    const ctx = { userId: randomUUID() },
      other = { userId: randomUUID() };
    await db.query('INSERT INTO ci.users (id) VALUES ($1), ($2)', [ctx.userId, other.userId]);
    const output = [];
    for (const { scene, pair, plan, design } of JSON.parse(fs.readFileSync('inputs.json'))) {
      await visits.publishPair(ctx, pair);
      const key = { before: pair[0].visitId, after: pair[1].visitId, beforeRevision: 1, afterRevision: 1 };
      const { grant: edit } = await reviews.open(ctx, {
        ...key,
        viewer: 'oscar',
        dialogue: true,
        design: true,
      });
      // B deliberately stays unregistered, even with identical outlines and aligned visits.
      const independent = { ...plan };
      delete independent.frameId;
      const plans = [plan, independent];
      const attach = dialoguePlans.parse({ ...key, grant: edit, version: 0, plans });
      const mismatch = dialoguePlans.parse({
        ...attach,
        plans: [plan, { ...plan, frameId: randomUUID().replaceAll('-', '') }],
      });
      await assert.rejects(
        visits.dialogue(ctx, mismatch, reviews.dialogueAccess(ctx, mismatch)),
        (e) => e.status === 400,
      );
      const stored = await visits.dialogue(ctx, attach, reviews.dialogueAccess(ctx, attach));
      assert.deepEqual(stored.plans, plans);
      const accepted = readDialogue(stored, { before: pair[0], after: pair[1], changes: [] });
      assert(savedPlans(accepted, 0, plans));
      await assert.rejects(reviews.check(ctx, { viewer: 'oscar', grant: edit }), (e) => e.status === 404);
      const { grant } = await reviews.open(ctx, { ...key, viewer: 'oscar', dialogue: true, design: true });
      const access = { ...key, grant, record: 'a' };
      const save = (input) => visits.design(ctx, input, reviews.dialogueAccess(ctx, input, 'design'));
      const { scope } = await save(access);
      const write = designSave.parse({ ...access, version: 0, scope, design });
      const b = { ...access, record: 'b' };
      const standalone = { ...structuredClone(write), ...b, scope: (await save(b)).scope };
      const item = standalone.design.layouts[0].items[0];
      item.observedId = pair[1].objects[0].objectId;
      await assert.rejects(save(standalone), (e) => e.status === 400);
      delete item.observedId;
      assert.equal((await save(standalone)).version, 1);
      await assert.rejects(
        reviews.open(ctx, { ...key, viewer: 'compass', preview: 'b' }),
        (e) => e.status === 404,
      );
      const recorded = await save(write);
      assert.equal(recorded.version, 1);
      assert.deepEqual(await save(write), recorded);
      const selection = { ...key, viewer: 'compass', preview: 'a' };
      await assert.rejects(reviews.open(other, selection), (e) => e.status === 404);
      const receipt = await reviews.open(ctx, selection);
      const received = receipt.preview;
      assert.equal(received.plan.frameId, pair[0].frameId);
      assert(!('scope' in received || 'note' in received || 'registration' in received));
      assert.equal(received.items[0].observedId, design.layouts[0].items[0].observedId);
      assert.deepEqual(received.doors, design.layouts[0].doors);
      assert.deepEqual(received.plan, plan);
      for (const raw of [design.layouts[0].items[0].id, scope])
        assert(!JSON.stringify(receipt).includes(raw));
      const h = { viewer: 'compass', grant: receipt.grant };
      assert.deepEqual(await reviews.check(ctx, h), { valid: true });
      output.push({
        type: 'companion.review.open.v1',
        pair: receipt.pair,
        selection: { record: 'a', objectId: pair[0].objects[0].objectId },
        preview: received,
      });
      await save({ ...write, version: 1, design: { ...design, note: 'Changed' } });
      await assert.rejects(reviews.check(ctx, h), (e) => e.status === 404);
      for (const g of [grant, edit])
        assert.deepEqual(reviews.close(ctx, { grant: g, viewer: 'oscar' }), { closed: true });

      assert.deepEqual((await visits.compare(ctx, key.before, key.after)).before, pair[0]);
      await visits.withdraw(ctx, key.before, 1);
      assert.deepEqual(await connection.query('select * from ci.spatial_designs'), []);
      console.error('Memory verified', scene, pair[0].objects.length);
    }
    assert.equal(output.length, 15);
    fs.writeFileSync('output.json', JSON.stringify(output));
  } finally {
    await db.close();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
