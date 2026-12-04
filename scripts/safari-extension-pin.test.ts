/**
 * The iOS app bundles a Safari web extension built from another repository, and
 * frontend/apps/ios/safari-extension.env is the one place that says which version. It used to be
 * written in three places that could drift. These tests hold the file's shape, that nothing else
 * writes a version, and that both iOS lanes build the pinned commit of the public repository, with
 * no deploy key. The workflows' pin-reading step runs here under /bin/bash (3.2 on a Mac).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

const ROOT = join(import.meta.dirname, '..');
const PIN = 'frontend/apps/ios/safari-extension.env';
const EXTENSION = 'companionintelligence/CI-Browser-Extension';
const WORKFLOWS = join(ROOT, '.github', 'workflows');

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

function jobs(): { workflow: string; job: string; steps: Step[] }[] {
  return readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith('.yml'))
    .flatMap((workflow) => {
      const doc = parse(readFileSync(join(WORKFLOWS, workflow), 'utf8')) as {
        jobs?: Record<string, { steps?: Step[] }>;
      };

      return Object.entries(doc.jobs ?? {}).map(([job, { steps = [] }]) => ({ workflow, job, steps }));
    });
}

const extensionCheckouts = () =>
  jobs().flatMap(({ workflow, job, steps }) =>
    steps
      .map((step, index) => ({ workflow, job, steps, step, index }))
      .filter(({ step }) => step.with?.repository === EXTENSION),
  );

function pinReader() {
  const [first] = extensionCheckouts();
  assert.ok(first);
  const step = first.steps.find((s) => s.id === 'safari');
  assert.ok(step?.run);

  return step.run;
}

function runPinReader(t: TestContext, contents: string) {
  const dir = mkdtempSync(join(tmpdir(), 'safari-pin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'frontend/apps/ios'), { recursive: true });
  writeFileSync(join(dir, PIN), contents);
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('/bin/bash', ['-c', pinReader()], {
    cwd: dir,
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
    encoding: 'utf8',
  });

  return { status: result.status, stdout: result.stdout, outputs: readFileSync(output, 'utf8') };
}

test('the pin file names a release version and a full commit', () => {
  const lines = read(PIN)
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? '', /^CI_BROWSER_EXTENSION_VERSION=\d+\.\d+\.\d+$/);
  assert.match(lines[1] ?? '', /^CI_BROWSER_EXTENSION_REF=[0-9a-f]{40}$/);
});

test('nothing else writes the extension version or asks for a deploy key', () => {
  const script = read('frontend/apps/ios/scripts/sync-safari-extension.sh');
  assert.match(script, /safari-extension\.env/);
  assert.doesNotMatch(script, /CI_BROWSER_EXTENSION_VERSION:-\d/);
  for (const name of readdirSync(WORKFLOWS).filter((n) => n.endsWith('.yml'))) {
    const text = readFileSync(join(WORKFLOWS, name), 'utf8');
    assert.doesNotMatch(text, /CI_BROWSER_EXTENSION_VERSION:\s*['"]?\d/, name);
    assert.doesNotMatch(text, /CI_BROWSER_EXTENSION_DEPLOY_KEY/, name);
  }
});

test('both iOS lanes check out the pinned commit of the public extension, without a key', () => {
  const checkouts = extensionCheckouts();
  assert.deepEqual(checkouts.map(({ workflow }) => workflow).sort(), [
    'mobile-build.yml',
    'mobile-release.yml',
  ]);
  for (const { workflow, steps, step, index } of checkouts) {
    assert.equal(step.with?.ref, '${{ steps.safari.outputs.ref }}', workflow);
    assert.equal(step.with?.['ssh-key'], undefined, workflow);
    assert.equal(step.with?.['persist-credentials'], false, workflow);
    const reader = steps.findIndex((s) => s.id === 'safari');
    assert.ok(reader >= 0 && reader < index, `${workflow} reads the pin before it checks out`);
    assert.equal(steps[reader]?.run, pinReader(), `${workflow} reads the pin the same way`);
  }
});

test('the pin-reading step passes this repository’s pin on, and refuses a malformed one', (t) => {
  const good = runPinReader(t, read(PIN));
  assert.equal(good.status, 0, good.stdout);
  assert.match(good.outputs, /^version=\d+\.\d+\.\d+\nref=[0-9a-f]{40}\n$/);

  for (const bad of [
    'CI_BROWSER_EXTENSION_VERSION=1.6\nCI_BROWSER_EXTENSION_REF=' + 'a'.repeat(40) + '\n',
    'CI_BROWSER_EXTENSION_VERSION=1.6.3\nCI_BROWSER_EXTENSION_REF=v1.6.3\n',
    'CI_BROWSER_EXTENSION_VERSION=1.6.3\n',
  ]) {
    const result = runPinReader(t, bad);
    assert.equal(result.status, 1, bad);
    assert.match(result.stdout, /::error::/);
    assert.equal(result.outputs, '');
  }
});
