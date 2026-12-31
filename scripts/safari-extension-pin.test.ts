/**
 * The iOS app bundles a Safari web extension built from another repository, and
 * frontend/apps/ios/safari-extension.env is the one place that says which version. It used to be
 * written in three places that could drift. These tests hold the file's shape, that nothing else
 * writes a version, that both iOS lanes build the pinned commit of the public repository, with no
 * deploy key and outside this checkout, and that the sync script installs it without running install scripts and drops the
 * package token before anything else. The workflows' pin-reading step and the script run here
 * under /bin/bash (3.2 on a Mac).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

import { standInEnv, WINDOWS_BASH } from './stand-ins';

const ROOT = process.cwd();
const PIN = 'frontend/apps/ios/safari-extension.env';
const EXTENSION = 'companionintelligence/CI-Browser-Extension';
const WORKFLOWS = join(ROOT, '.github', 'workflows');

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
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
  const result = spawnSync(WINDOWS_BASH ?? '/bin/bash', ['-c', pinReader()], {
    cwd: dir,
    env: { ...standInEnv(dir), GITHUB_OUTPUT: output },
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

// Yarn reads the .yarnrc.yml of every folder above it, and the extension pins its own Yarn. Built
// inside this checkout, it stopped at a setting that only this repository's newer Yarn knows.
test('both iOS lanes build the extension outside this checkout', () => {
  for (const { workflow, steps, step, index } of extensionCheckouts()) {
    assert.equal(
      steps[index + 1]?.run,
      `mv ${String(step.with?.path)} "$RUNNER_TEMP/CI-Browser-Extension"`,
      workflow,
    );
    const users = steps.filter((s) => s.env?.CI_BROWSER_EXTENSION_DIR !== undefined);
    assert.ok(
      users.some((s) => s.run?.includes('sync-safari-extension.sh')),
      workflow,
    );
    for (const { name, env } of users) {
      assert.equal(
        env?.CI_BROWSER_EXTENSION_DIR,
        '${{ runner.temp }}/CI-Browser-Extension',
        `${workflow}: ${name}`,
      );
    }
  }
});

/**
 * Runs a copy of sync-safari-extension.sh against a stand-in extension checkout, never the real
 * one: the script writes into the app beside itself. The yarn and npm stubs record each call, and
 * whether it was handed NODE_AUTH_TOKEN.
 */
function runSync(t: TestContext, { lockfile }: { lockfile: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'safari-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ios = join(dir, 'frontend/apps/ios');
  const extension = join(dir, 'extension');
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls');
  for (const path of [join(ios, 'scripts'), extension, bin]) {
    mkdirSync(path, { recursive: true });
  }

  for (const path of ['scripts/sync-safari-extension.sh', 'safari-extension.env']) {
    writeFileSync(join(ios, path), read(`frontend/apps/ios/${path}`));
  }

  writeFileSync(join(extension, 'package.json'), '{}\n');
  if (lockfile) {
    writeFileSync(join(extension, 'yarn.lock'), '');
  }

  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };

  for (const name of ['yarn', 'npm']) {
    stub(
      name,
      `echo "${name} $*\${NODE_AUTH_TOKEN+ (with the token)}" >> '${calls}'
case "$*" in
  *build:safari-mobile) mkdir -p .output/safari-mv3 && echo '{}' > .output/safari-mv3/manifest.json ;;
esac`,
    );
  }

  // Not every Linux image has rsync. This copies the first of the last two operands into the other.
  stub('rsync', 'for last; do from="$to"; to="$last"; done\ncp -R "$from". "$to"');
  const result = spawnSync(WINDOWS_BASH ?? '/bin/bash', [join(ios, 'scripts/sync-safari-extension.sh')], {
    env: {
      ...standInEnv(bin),
      ...(WINDOWS_BASH ? {} : { PATH: `${bin}:/usr/bin:/bin` }),
      HOME: dir,
      SAFARI_EXTENSION_KEEP_PATH: '1',
      CI_BROWSER_EXTENSION_DIR: extension,
      NODE_AUTH_TOKEN: 'stand-in',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(existsSync(join(ios, 'ios/App/SafariWebExtension/Resources/manifest.json')));

  return readFileSync(calls, 'utf8').trim().split('\n');
}

test('the sync script gives the token only to an install that runs no scripts', (t) => {
  assert.deepEqual(runSync(t, { lockfile: true }), [
    'yarn install --immutable --mode=skip-build (with the token)',
    'yarn wxt prepare',
    'yarn build:safari-mobile',
  ]);
  assert.deepEqual(runSync(t, { lockfile: false }), [
    'npm ci --ignore-scripts (with the token)',
    'npm exec --no -- wxt prepare',
    'npm run build:safari-mobile',
  ]);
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
