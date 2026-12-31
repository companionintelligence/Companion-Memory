/**
 * The tests inside a release: release.yml runs the test workflows that have no green run at the
 * tagged commit as jobs of its own before anything is published. publish.yml and desktop-release.yml
 * accept those jobs in place of a dispatched run (scripts/release/tests-in-run.mjs).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

import { listJobs } from './release/run-jobs.mjs';
import { failedTests, main, TESTS, testState } from './release/tests-in-run.mjs';
import { standInEnv, WINDOWS_BASH } from './stand-ins';

const ROOT = process.cwd();

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}

interface Job {
  name?: string;
  needs?: string | string[];
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
}

type Inputs = Record<string, { type?: string; default?: unknown }>;

interface Workflow {
  on: { workflow_dispatch?: { inputs?: Inputs } | null; workflow_call?: { inputs?: Inputs } | null };
  permissions?: Record<string, string>;
  concurrency?: { group?: string };
  jobs: Record<string, Job>;
}

const workflow = (name: string) =>
  parse(readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8')) as Workflow;

function step(file: string, jobName: string, stepName: string) {
  const found = workflow(file).jobs[jobName]?.steps?.find((s) => s.name === stepName);
  assert.ok(found, `${file} ${jobName} has no step "${stepName}"`);

  return found;
}

const job = (name: string, status: string, conclusion: string | null = null) => ({
  name,
  status,
  conclusion,
});
const done = (name: string, conclusion: string) => job(name, 'completed', conclusion);

// ── The script ──────────────────────────────────────────────────────────────────────────────

test('a test workflow passed in the run when every job of its call passed or was skipped', () => {
  const ci = TESTS['ci.yml'];
  assert.equal(
    testState('ci.yml', [done(`${ci} / Lint`, 'success'), done(`${ci} / Python`, 'skipped')]),
    'passed',
  );
  assert.equal(
    testState('ci.yml', [done(`${ci} / Lint`, 'success'), done(`${ci} / Test (1)`, 'failure')]),
    `"${ci} / Test (1)" ended as failure`,
  );
  assert.equal(testState('ci.yml', [done(`${ci} / Lint`, 'cancelled')]), `"${ci} / Lint" ended as cancelled`);
  assert.equal(testState('ci.yml', [job(`${ci} / Lint`, 'in_progress')]), `"${ci} / Lint" hasn't finished`);
  // A skipped call shows as one job under the caller's name.
  assert.equal(testState('ci.yml', [done(ci, 'skipped')]), `every "${ci}" job was skipped`);
  assert.equal(
    testState('ci.yml', [done('Tests: CI-ish / Lint', 'success')]),
    'the run has no "Tests: CI" jobs',
  );
  assert.equal(testState('e2e.yml', []), "release.yml doesn't run e2e.yml");
});

test('only a release.yml run of this commit can vouch for a test workflow', async () => {
  const jobs = [done(`${TESTS['desktop-build.yml']} / Linux`, 'success')];
  const answer =
    (run: Record<string, unknown>) =>
    async (path: string): Promise<unknown> =>
      path.includes('/jobs') ? { jobs } : run;
  const release = { head_sha: 'abc', path: '.github/workflows/release.yml' };

  assert.deepEqual(
    await failedTests('7', ['desktop-build.yml'], { repo: 'o/r', sha: 'abc', get: answer(release) }),
    [],
  );
  assert.deepEqual(await failedTests('7', ['ci.yml'], { repo: 'o/r', sha: 'abc', get: answer(release) }), [
    { workflow: 'ci.yml', state: 'the run has no "Tests: CI" jobs' },
  ]);
  await assert.rejects(
    failedTests('7', ['desktop-build.yml'], { repo: 'o/r', sha: 'other', get: answer(release) }),
    /isn't a release\.yml run of other/,
  );
  await assert.rejects(
    failedTests('7', ['desktop-build.yml'], {
      repo: 'o/r',
      sha: 'abc',
      get: answer({ ...release, path: '.github/workflows/desktop-build.yml' }),
    }),
    /isn't a release\.yml run/,
  );
  await assert.rejects(
    failedTests('7; echo', ['ci.yml'], { repo: 'o/r', sha: 'abc', get: answer(release) }),
    /run id/,
  );
});

test("every page of a run's jobs is read", async () => {
  const pages: string[] = [];
  const jobs = await listJobs('9', {
    repo: 'o/r',
    get: async (path: string) => {
      pages.push(path);
      const page = Number(/page=(\d+)$/.exec(path)?.[1]);

      return {
        jobs: Array.from({ length: page < 3 ? 100 : 7 }, (_, i) => done(`job ${page}.${i}`, 'success')),
      };
    },
  });
  assert.equal(jobs.length, 207);
  assert.deepEqual(
    pages,
    [1, 2, 3].map((page) => `repos/o/r/actions/runs/9/jobs?per_page=100&page=${page}`),
  );
});

test('the command lists what release.yml can run and checks a run', async () => {
  const lines: string[] = [];
  const out = (line: string) => void lines.push(line);
  assert.equal(await main(['list'], { out }), 0);
  assert.deepEqual(lines.pop()?.split('\n'), Object.keys(TESTS));

  const env = { GH_REPO: 'o/r', GITHUB_SHA: 'abc' };
  const get = async (path: string) =>
    path.includes('/jobs')
      ? {
          jobs: [
            done(`${TESTS['ci.yml']} / Lint`, 'success'),
            done(`${TESTS['product-safety.yml']} / Recovery`, 'failure'),
          ],
        }
      : { head_sha: 'abc', path: '.github/workflows/release.yml' };
  assert.equal(await main(['check', '5', 'ci.yml'], { env, get, out }), 0);
  assert.equal(lines.pop(), 'ci.yml passed in release run 5.');
  assert.equal(await main(['check', '5', 'ci.yml', 'product-safety.yml'], { env, get, out }), 1);
  assert.match(
    lines.pop() ?? '',
    /^product-safety\.yml didn't pass in release run 5: ".*Recovery" ended as failure\.$/,
  );
  assert.equal(await main(['check', '5', 'ci.yml'], { env: {}, get, out }), 2);
  for (const usage of [[], ['list', 'x'], ['check'], ['check', '5'], ['run', '5', 'ci.yml']]) {
    assert.equal(await main(usage, { env, get, out }), 2, usage.join(' '));
  }
});

// ── release.yml ─────────────────────────────────────────────────────────────────────────────

const release = workflow('release.yml');
const testJobs = Object.entries(release.jobs).filter(([id]) => id.startsWith('test-'));

test('release.yml has one Tests job for each workflow it can run, named as the script looks for it', () => {
  assert.deepEqual(
    Object.fromEntries(testJobs.map(([, j]) => [String(j.uses).replace('./.github/workflows/', ''), j.name])),
    TESTS,
  );
  for (const [id, j] of testJobs) {
    const file = String(j.uses).replace('./.github/workflows/', '');
    assert.equal(j.needs, 'plan', id);
    assert.equal(
      j.if,
      `needs.plan.outputs.live == 'true' && contains(fromJSON(needs.plan.outputs.tests || '[]'), '${file}')`,
      id,
    );
    // A called workflow's jobs get at most what the caller job grants.
    const called = workflow(file);
    const asked = [called.permissions ?? {}, ...Object.values(called.jobs).map((c) => c.permissions ?? {})];
    for (const permissions of asked) {
      for (const [scope, level] of Object.entries(permissions)) {
        assert.equal(level, 'read', `${file} asks for ${scope}: ${level}`);
        assert.equal(j.permissions?.[scope], 'read', `${id} doesn't grant ${scope}: read`);
      }
    }
  }
});

test('each test workflow can be called, takes what its dispatch takes and queues apart when called', () => {
  const groups = new Set<string>();
  for (const file of Object.keys(TESTS)) {
    const { on, concurrency } = workflow(file);
    assert.ok(on && 'workflow_dispatch' in on && 'workflow_call' in on, file);
    const dispatch = on.workflow_dispatch?.inputs ?? {};
    const call = on.workflow_call?.inputs ?? {};
    assert.deepEqual(Object.keys(call).sort(), Object.keys(dispatch).sort(), file);
    for (const [name, input] of Object.entries(dispatch)) {
      assert.equal(call[name]?.default, input.default, `${file} ${name}`);
      assert.equal(
        call[name]?.type,
        input.type === 'choice' || !input.type ? 'string' : input.type,
        `${file} ${name}`,
      );
    }

    // Called, github.workflow is "Release" in all of them, so only the literal prefix keeps them
    // from cancelling each other. github.workflow keeps a dispatched run on the tag from
    // cancelling the release's call.
    const group = String(concurrency?.group);
    assert.match(group, /^[a-z-]+-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}$/, file);
    groups.add(group.split('-$')[0] ?? '');
  }

  assert.equal(groups.size, Object.keys(TESTS).length);
  assert.ok(!groups.has('release'));
});

test('nothing is published or signed until the tests pass and every job after them says so in full', () => {
  const tests = release.jobs.tests;
  assert.deepEqual(tests?.needs, ['plan', ...testJobs.map(([id]) => id)]);
  assert.equal(tests?.if, "always() && needs.plan.result == 'success' && needs.plan.outputs.live == 'true'");

  for (const name of ['publish', 'desktop', 'phones-ios', 'phones-android']) {
    const j = release.jobs[name];
    assert.ok([j?.needs].flat().includes('tests'), name);
    assert.match(String(j?.if), /^!cancelled\(\) && /, name);
    assert.match(String(j?.if), / && needs\.tests\.result == 'success'( && |$)/, name);
    assert.match(String(j?.if), / && needs\.xcode\.result == 'success'( && |$)/, name);
  }

  // GitHub skips a job whose default condition finds a skipped job anywhere before it. A
  // Tests job is skipped whenever its workflow is green already. So every job downstream of the
  // tests names a status function.
  const before = (id: string, seen = new Set<string>()): Set<string> => {
    for (const dep of [release.jobs[id]?.needs ?? []].flat()) {
      if (!seen.has(dep)) {
        seen.add(dep);
        before(dep, seen);
      }
    }

    return seen;
  };

  for (const [id, j] of Object.entries(release.jobs)) {
    if (before(id).has('tests')) {
      assert.match(String(j.if), /^(!cancelled\(\)|always\(\)) && /, id);
    }
  }

  assert.equal(release.jobs.publish?.with?.tests_run, '${{ github.run_id }}');
  assert.match(release.jobs.desktop?.steps?.[0]?.run ?? '', / -f tests_run="\$\{GITHUB_RUN_ID\}" /);
});

function sandbox(t: TestContext, gh: string) {
  const dir = mkdtempSync(join(tmpdir(), 'release-tests-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/bash\n${gh}\n`);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);

  return dir;
}

function runStep(dir: string, script: string, env: Record<string, string>) {
  for (const name of ['output', 'summary']) {
    writeFileSync(join(dir, name), '');
  }

  const result = spawnSync(WINDOWS_BASH ?? '/bin/bash', ['-e', '-c', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...standInEnv(join(dir, 'bin')),
      GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      GITHUB_SHA: 'abc',
      GITHUB_REF: 'refs/tags/v2026.12.29',
      GITHUB_ACTOR: 'someone',
      GH_REPO: 'o/r',
      ...env,
    },
  });

  return {
    status: result.status,
    log: result.stdout + result.stderr,
    output: readFileSync(join(dir, 'output'), 'utf8'),
    summary: readFileSync(join(dir, 'summary'), 'utf8'),
  };
}

// `gh run list --workflow <file>` finds a green run of each file in GREEN. `gh api` answers as
// release run 42 of commit abc, whose jobs are JOBS.
const GH = `
if [[ "$1" == api ]]; then
  if [[ "$2" == */jobs* ]]; then echo "{\\"jobs\\": \${JOBS:-[]}}"; else echo '{"head_sha": "abc", "path": ".github/workflows/release.yml"}'; fi
  exit 0
fi
while [[ $# -gt 0 ]]; do if [[ "$1" == --workflow ]]; then w="$2"; fi; shift; done
if [[ " \${GREEN:-} " == *" $w "* ]]; then echo 1; else echo 0; fi`;

test('the plan runs in the release only the gates with no green run and stops on one it cannot run', (t) => {
  if (process.platform === 'win32' && spawnSync('jq', ['--version']).status !== 0) {
    t.skip('needs jq, which Git Bash does not bring');

    return;
  }

  const dir = sandbox(t, GH);
  const script = step('release.yml', 'plan', 'Find the test runs for this commit').run ?? '';

  let result = runStep(dir, script, { GREEN: 'ci.yml product-safety.yml', DESKTOP: 'true' });
  assert.equal(result.status, 0, result.log);
  assert.equal(result.output, 'run=["migration-integrity-check.yml","desktop-build.yml"]\n');
  assert.match(result.summary, /- ci\.yml: green at this commit already/);
  assert.match(result.summary, /- desktop-build\.yml: runs in this release/);

  result = runStep(dir, script, {
    GREEN: 'ci.yml migration-integrity-check.yml product-safety.yml',
    DESKTOP: 'false',
  });
  assert.equal(result.output, 'run=[]\n');

  // A required gate release.yml has no Tests job for.
  const extra = script.replace('.github/workflows/publish.yml', join(dir, 'publish.yml'));
  writeFileSync(
    join(dir, 'publish.yml'),
    readFileSync(join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf8').replace(
      'e2e.yml:advisory',
      'e2e.yml:required',
    ),
  );
  result = runStep(dir, extra, {
    GREEN: 'ci.yml migration-integrity-check.yml product-safety.yml',
    DESKTOP: 'false',
  });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /::error::No green e2e\.yml run at abc\. release\.yml has no Tests job for it\./);
});

test('the Tests job passes only when every test the plan picked passed and the rest were skipped', (t) => {
  if (process.platform === 'win32' && spawnSync('jq', ['--version']).status !== 0) {
    t.skip('needs jq, which Git Bash does not bring');

    return;
  }

  const dir = sandbox(t, 'exit 1');
  const script = step('release.yml', 'tests', 'Check the Tests jobs').run ?? '';
  const needs = (results: Record<string, string>) =>
    JSON.stringify({
      plan: { result: 'success', outputs: {} },
      ...Object.fromEntries(Object.entries(results).map(([id, result]) => [id, { result, outputs: {} }])),
    });
  const all = (result: string) => Object.fromEntries(testJobs.map(([id]) => [id, result]));

  assert.equal(runStep(dir, script, { NEEDS: needs(all('skipped')), PLANNED: '[]' }).status, 0);
  assert.equal(
    runStep(dir, script, { NEEDS: needs({ ...all('skipped'), 'test-ci': 'success' }), PLANNED: '["ci.yml"]' })
      .status,
    0,
  );
  for (const bad of ['failure', 'cancelled']) {
    const result = runStep(dir, script, {
      NEEDS: needs({ ...all('success'), 'test-ci': bad }),
      PLANNED: '["ci.yml"]',
    });
    assert.equal(result.status, 1, bad);
    assert.match(result.log, new RegExp(`::error::These tests didn't pass: test-ci\\.`));
  }

  // Picked but skipped.
  const result = runStep(dir, script, { NEEDS: needs(all('skipped')), PLANNED: '["ci.yml"]' });
  assert.equal(result.status, 1);
  assert.match(result.log, /picked 1 test workflows to run and 0 passed: ci\.yml/);
});

// ── The gates that publish ──────────────────────────────────────────────────────────────────

const GATED = step(
  'publish.yml',
  'verify-ci-passed',
  'Check for green release-gate runs at ${{ github.sha }}',
);

/** Which of publish.yml's jobs run for a stage, working out each `if` the way GitHub does. */
function publishJobs(stage: string, results: Record<string, string> = {}) {
  const ended: Record<string, string> = {};
  for (const [id, j] of Object.entries(workflow('publish.yml').jobs)) {
    const needs = [j.needs ?? []].flat();
    const condition = String(j.if ?? 'success()').replace(/^\$\{\{|\}\}$/g, '');
    // An expression without a status function gets success() in front of it.
    const full = /\b(success|cancelled|always|failure)\(\)/.test(condition)
      ? condition
      : `success() && (${condition})`;
    const js = full.replace(/needs\.([\w-]+)\.result/g, "ended['$1']").replaceAll('==', '===');
    const run = new Function('inputs', 'ended', 'success', 'cancelled', `return ${js};`) as (
      ...args: unknown[]
    ) => boolean;
    const ok = () => needs.every((dep) => ended[dep] === 'success');
    ended[id] = run({ stage }, ended, ok, () => false) ? (results[id] ?? 'success') : 'skipped';
  }

  return ended;
}

test('the build stage only builds, the publish stage pushes behind the gate and a plain run does both', () => {
  const [gate, build, push, merge] = ['verify-ci-passed', 'build', 'push', 'merge-manifests'] as const;
  const ran = (stage: string, results?: Record<string, string>) =>
    Object.entries(publishJobs(stage, results))
      .filter(([, result]) => result !== 'skipped')
      .map(([id]) => id);

  assert.deepEqual(ran(''), [gate, build, push, merge]);
  assert.deepEqual(ran('build'), [build]);
  assert.deepEqual(ran('publish'), [gate, push, merge]);

  // Nothing is pushed past a failed gate, a failed build or half a push.
  assert.deepEqual(ran('', { [gate]: 'failure' }), [gate]);
  assert.deepEqual(ran('publish', { [gate]: 'failure' }), [gate]);
  assert.deepEqual(ran('', { [build]: 'failure' }), [gate, build]);
  assert.deepEqual(ran('publish', { [push]: 'failure' }), [gate, push]);
});

test('the images build beside the tests in a job that cannot push', () => {
  const { 'build-images': build, publish } = release.jobs;
  assert.equal(build?.uses, './.github/workflows/publish.yml');
  assert.equal(build?.with?.stage, 'build');
  assert.ok(![build?.needs].flat().includes('tests'));
  assert.equal(publish?.uses, build?.uses);
  assert.equal(publish?.with?.stage, 'publish');
  assert.match(String(publish?.if), / && needs\.build-images\.result == 'success'$/);

  const called = workflow('publish.yml');
  assert.equal(called.on.workflow_call?.inputs?.stage?.default, '');
  assert.equal(called.on.workflow_dispatch?.inputs?.stage, undefined);
  assert.deepEqual(called.jobs.build?.permissions, { contents: 'read', packages: 'read' });
  // GitHub refuses the whole run when a call grants less than a called job asks for, even a
  // job that is skipped.
  for (const caller of [build, publish]) {
    for (const [id, j] of Object.entries(called.jobs)) {
      for (const [scope, level] of Object.entries(j.permissions ?? {})) {
        const granted = caller?.permissions?.[scope];
        assert.ok(
          granted === level || granted === 'write',
          `${caller?.name}: ${id} asks for ${scope}: ${level}`,
        );
      }
    }
  }
});

test('publish.yml takes the tests a release run ran itself, from a call only', (t) => {
  const publish = workflow('publish.yml');
  assert.equal(publish.on.workflow_call?.inputs?.tests_run?.default, '');
  assert.equal(publish.on.workflow_dispatch?.inputs?.tests_run, undefined);
  assert.equal(GATED.env?.TESTS_RUN, '${{ inputs.tests_run }}');

  if (process.platform === 'win32') {
    t.skip('Node cannot start the stand-in for gh, a shell script, on Windows');

    return;
  }

  const dir = sandbox(t, GH);
  const gate = (env: Record<string, string>) =>
    runStep(dir, GATED.run ?? '', {
      GATED_WORKFLOWS: GATED.env?.GATED_WORKFLOWS ?? '',
      SKIP_TEST_GATE: 'false',
      ...env,
    });
  const passed = (name: string) => JSON.stringify([done(`${name} / A job`, 'success')]);
  const jobs = (...names: string[]) => JSON.stringify(names.flatMap((name) => JSON.parse(passed(name))));

  // Dispatched: only runs found by commit count, as before.
  let result = gate({ GREEN: 'ci.yml', TESTS_RUN: '' });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /no green run at abc for: migration-integrity-check\.yml product-safety\.yml/);

  // Called by a release run that ran the other two.
  result = gate({
    GREEN: 'ci.yml',
    TESTS_RUN: '42',
    JOBS: jobs(TESTS['migration-integrity-check.yml'], TESTS['product-safety.yml']),
  });
  assert.equal(result.status, 0, result.log);
  assert.match(
    result.summary,
    /`product-safety\.yml` \| required \| :white_check_mark: green in release run 42/,
  );
  assert.match(result.log, /No successful e2e\.yml run for abc\. This gate is ADVISORY/);

  // The release run ran one of them and it failed.
  result = gate({
    GREEN: 'ci.yml migration-integrity-check.yml',
    TESTS_RUN: '42',
    JOBS: JSON.stringify([done(`${TESTS['product-safety.yml']} / Recovery`, 'failure')]),
  });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /no green run at abc for: product-safety\.yml/);
});

test('desktop-release.yml takes desktop-build.yml from the release run that ran it', (t) => {
  const desktop = workflow('desktop-release.yml');
  assert.equal(desktop.on.workflow_dispatch?.inputs?.tests_run?.type, 'string');
  const check = step(
    'desktop-release.yml',
    'verify-desktop-build-passed',
    'Check for a successful desktop-build.yml run at ${{ github.sha }}',
  );
  assert.equal(check.env?.TESTS_RUN, '${{ inputs.tests_run }}');
  for (const name of ['Checkout the release scripts', 'Node.js']) {
    assert.equal(
      step('desktop-release.yml', 'verify-desktop-build-passed', name).if,
      "steps.mode.outputs.live == 'true' && inputs.tests_run != ''",
    );
  }

  if (process.platform === 'win32') {
    t.skip('Node cannot start the stand-in for gh, a shell script, on Windows');

    return;
  }

  const dir = sandbox(t, GH);
  const gate = (env: Record<string, string>) =>
    runStep(dir, check.run ?? '', { SKIP_TEST_GATE: 'false', ...env });
  assert.equal(gate({ GREEN: 'desktop-build.yml', TESTS_RUN: '' }).status, 0);
  assert.equal(gate({ TESTS_RUN: '' }).status, 1);
  const ran = JSON.stringify([done(`${TESTS['desktop-build.yml']} / Linux`, 'success')]);
  let result = gate({ TESTS_RUN: '42', JOBS: ran });
  assert.equal(result.status, 0, result.log);
  assert.match(result.log, /desktop-build\.yml passed in release run 42/);
  result = gate({
    TESTS_RUN: '42',
    JOBS: JSON.stringify([done(`${TESTS['desktop-build.yml']} / Linux`, 'failure')]),
  });
  assert.equal(result.status, 1, result.log);
  assert.match(result.log, /::error::No successful desktop-build\.yml run for abc/);
});
