/**
 * The button that starts a release: start-release.yml picks the version, waits for the tests, tags
 * the commit they passed at and runs release.yml on the tag (scripts/release/start-release.mjs).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

import {
  checkNotes,
  dateVersion,
  pickVersion,
  requiredTests,
  runState,
  runTests,
  startRelease,
} from './release/start-release.mjs';
import { TESTS } from './release/tests-in-run.mjs';
import { WINDOWS_BASH } from './stand-ins';

const ROOT = process.cwd();
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

interface Run {
  id: number;
  status: string;
  conclusion: string | null;
  html_url: string;
}

const run = (id: number, conclusion: string | null): Run => ({
  id,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
  html_url: `https://example.test/runs/${id}`,
});

const tagged = (...entries: [string, string][]) => new Map(entries);

// ── The version ─────────────────────────────────────────────────────────────────────────────

test("an empty version is today's date in UTC, without leading zeros", () => {
  assert.equal(dateVersion(new Date('2027-01-05T23:59:00Z')), '2027.1.5');
  assert.equal(dateVersion(new Date('2026-12-29T17:00:00-08:00')), '2026.12.30');
  assert.equal(
    pickVersion({ today: '2026.12.30', sha: SHA, tags: tagged(['v2026.12.29', OTHER]) }),
    '2026.12.30',
  );
  assert.equal(pickVersion({ today: '2026.12.30', sha: SHA, tags: new Map() }), '2026.12.30');
});

test('a date that is taken gives its next re-cut, counted as a number', () => {
  const tags = tagged(['v2026.12.29', OTHER]);
  assert.equal(pickVersion({ today: '2026.12.29', sha: SHA, tags }), '2026.12.29.1');
  tags.set('v2026.12.29.9', OTHER).set('v2026.12.29.10', OTHER);
  assert.equal(pickVersion({ today: '2026.12.29', sha: SHA, tags }), '2026.12.29.11');
  // 2026.12.2 is another day.
  assert.equal(
    pickVersion({ today: '2026.12.20', sha: SHA, tags: tagged(['v2026.12.2.4', OTHER]) }),
    '2026.12.20',
  );
});

test('a run that stopped after tagging gets the same version again', () => {
  const tags = tagged(['v2026.12.29', OTHER], ['v2026.12.29.1', SHA]);
  assert.equal(pickVersion({ today: '2026.12.29', sha: SHA, tags }), '2026.12.29.1');
  assert.equal(
    pickVersion({ requested: 'v2026.12.29.1', today: '2026.12.30', sha: SHA, tags }),
    '2026.12.29.1',
  );
});

test('a typed version has to be well formed, free and newer than the newest release', () => {
  const pick = (requested: string) =>
    pickVersion({
      requested,
      today: '2026.12.30',
      sha: SHA,
      tags: tagged(['v2026.12.29', OTHER], ['v2026.12.18', OTHER]),
    });
  assert.equal(pick('2026.12.31'), '2026.12.31');
  assert.equal(pick(' v2026.12.29.1 '), '2026.12.29.1');
  for (const bad of ['2026.12', '2026.12.05', '2026.13.1', '2026.12.30.0', 'latest', '2026.12.30; echo hi']) {
    assert.throws(() => pick(bad), /must look like/, bad);
  }

  assert.throws(() => pick('2026.12.29'), /already the tag of b+/);
  assert.throws(() => pick('2026.12.28'), /isn't newer than 2026\.12\.29/);
  // Today's date can be behind a release too: someone released tomorrow's version.
  assert.throws(
    () => pickVersion({ today: '2026.12.30', sha: SHA, tags: tagged(['v2026.12.31', OTHER]) }),
    /isn't newer than 2026\.12\.31/,
  );
});

test('missing notes stop it, and notes merged for another version are named', (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'start-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'README.md'), 'How to write them');
  writeFileSync(join(dir, '2026.12.29.md'), '- Old news');
  const tags = tagged(['v2026.12.29', OTHER]);

  checkNotes('2026.12.29.1', tags, dir);
  assert.throws(
    () => checkNotes('2026.12.31', tags, dir),
    (error: Error) =>
      /Write docs\/release-notes\/2026\.12\.31\.md/.test(error.message) && !/merged/.test(error.message),
  );
  writeFileSync(join(dir, '2026.12.30.md'), '- News');
  assert.throws(
    () => checkNotes('2026.12.31', tags, dir),
    /Notes for 2026\.12\.30 are merged: to release that, set version to 2026\.12\.30\./,
  );
});

// ── The tests ───────────────────────────────────────────────────────────────────────────────

test('it runs exactly the workflows release.yml would otherwise run itself', () => {
  assert.deepEqual(requiredTests().sort(), Object.keys(TESTS).sort());
  assert.deepEqual(
    requiredTests(
      'GATED_WORKFLOWS: |\n  # x.yml:required\n  a.yml:required\n  b.yml:advisory\n        run: |',
    ),
    ['a.yml', 'desktop-build.yml'],
  );
  assert.throws(() => requiredTests('jobs: {}'), /Couldn't read the required gates/);
});

test('one green run is enough, and a run still going outranks a failed one', () => {
  assert.equal(runState([]), 'missing');
  assert.equal(runState([run(1, 'failure')]), 'failed');
  assert.equal(runState([run(1, 'cancelled')]), 'failed');
  assert.equal(runState([run(2, null), run(1, 'cancelled')]), 'running');
  assert.equal(runState([run(2, 'failure'), run(1, 'success')]), 'passed');
});

/**
 * GitHub with a script: `looks[workflow]` is what each look at its runs finds, the last one repeating.
 * An Error in it is thrown.
 */
function github(looks: Record<string, (Run[] | Error)[]>, { main = SHA } = {}) {
  const dispatched: string[] = [];
  const paths: string[] = [];

  return {
    dispatched,
    paths,
    options: {
      repo: 'o/r',
      sha: SHA,
      log: () => {},
      pause: async () => {},
      dispatch: async (workflow: string) => {
        dispatched.push(workflow);
      },
      get: async (path: string): Promise<unknown> => {
        paths.push(path);
        if (path === 'repos/o/r/git/ref/heads/main') {
          return { object: { sha: main } };
        }

        const queue = looks[/workflows\/([^/]+)\/runs/.exec(path)?.[1] ?? ''];
        const found = queue.length > 1 ? queue.shift() : queue[0];
        if (found instanceof Error) {
          throw found;
        }

        return { workflow_runs: found };
      },
    },
  };
}

test('green and running tests are used, the rest are started, and it waits for all of them', async () => {
  const gh = github({
    'green.yml': [[run(1, 'success')]],
    'going.yml': [[run(2, null)], [run(2, null)], [run(2, 'success')]],
    'none.yml': [[], [], [run(3, null)], new Error('502'), [run(3, 'success')]],
    // The old failure is still listed when the new run hasn't shown up yet.
    'red.yml': [[run(4, 'failure')], [run(4, 'failure')], [run(5, 'success'), run(4, 'failure')]],
  });
  await runTests(['green.yml', 'going.yml', 'none.yml', 'red.yml'], gh.options);
  assert.deepEqual(gh.dispatched, ['none.yml', 'red.yml']);
  assert.ok(gh.paths.includes(`repos/o/r/actions/workflows/none.yml/runs?head_sha=${SHA}&per_page=20`));
});

test('nothing is started when every test is green already, even if main has moved', async () => {
  const gh = github({ 'a.yml': [[run(1, 'success')]] }, { main: OTHER });
  await runTests(['a.yml'], gh.options);
  assert.deepEqual(gh.dispatched, []);
});

test('it stops before starting a test when main has moved', async () => {
  const gh = github({ 'a.yml': [[]] }, { main: OTHER });
  await assert.rejects(runTests(['a.yml'], gh.options), /main has moved/);
  assert.deepEqual(gh.dispatched, []);
});

test('every failed test is named, after the others have finished', async () => {
  const gh = github({
    'a.yml': [[], [run(1, 'failure')]],
    'b.yml': [[], [run(2, null)], [run(2, 'success')]],
    'c.yml': [[], [run(3, null)], [run(3, null)], [run(3, 'timed_out')]],
  });
  await assert.rejects(
    runTests(['a.yml', 'b.yml', 'c.yml'], gh.options),
    /didn't pass: a\.yml \(https:\/\/example\.test\/runs\/1\), c\.yml \(https:\/\/example\.test\/runs\/3\)\. Nothing is tagged/,
  );
});

test('it gives up on a run that never shows up and on a GitHub that never answers', async () => {
  await assert.rejects(runTests(['a.yml'], github({ 'a.yml': [[]] }).options), /no run of it showed up/);
  await assert.rejects(
    runTests(['a.yml'], github({ 'a.yml': [[], new Error('503')] }).options),
    /didn't answer 20 times in a row: 503/,
  );
});

// ── The release ─────────────────────────────────────────────────────────────────────────────

test('release.yml is started once and its run is linked', async () => {
  const gh = github({ 'release.yml': [[], [], [run(9, null)]] });
  let started = 0;
  const dispatch = async () => {
    started += 1;
  };

  assert.equal(await startRelease('v2026.12.30', { ...gh.options, dispatch }), 'https://example.test/runs/9');
  assert.equal(started, 1);
  assert.ok(gh.paths.every((path) => path.includes('release.yml/runs?branch=v2026.12.30&')));

  const again = github({ 'release.yml': [[run(9, 'failure')]] });
  await assert.rejects(
    startRelease('v2026.12.30', { ...again.options, dispatch }),
    /has a Release run already: https:\/\/example\.test\/runs\/9/,
  );
  assert.equal(started, 1);
});

// ── The workflow ────────────────────────────────────────────────────────────────────────────

interface Job {
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  steps: { name?: string; if?: string; run?: string; env?: Record<string, string> }[];
}

const workflow = (file: string) =>
  parse(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')) as {
    on: Record<string, { inputs: Record<string, { options?: string[]; default?: unknown }> }>;
    permissions: Record<string, string>;
    jobs: Record<string, Job>;
  };

test('the tag is made only after the tests, by the one job that may write', () => {
  const { on, permissions, jobs } = workflow('start-release.yml');
  assert.deepEqual(Object.keys(on), ['workflow_dispatch']);
  assert.deepEqual(permissions, { contents: 'read' });
  assert.equal(jobs.tests.needs, 'plan');
  assert.equal(jobs.tests.if, '${{ !inputs.dry_run }}');
  // No `if` of its own: a skipped or failed `tests` skips it.
  assert.deepEqual(jobs.release.needs, ['plan', 'tests']);
  assert.equal(jobs.release.if, undefined);
  assert.deepEqual(
    Object.entries(jobs)
      .filter(([, job]) => job.permissions?.contents === 'write')
      .map(([name]) => name),
    ['release'],
  );
  assert.deepEqual(
    on.workflow_dispatch.inputs.phones.options,
    workflow('release.yml').on.workflow_dispatch.inputs.phones.options,
  );
});

test('it is a dry run unless dispatched with dry_run=false, like release.yml', () => {
  const { inputs } = workflow('start-release.yml').on.workflow_dispatch;
  assert.equal(inputs.dry_run.default, true);
  assert.equal(workflow('release.yml').on.workflow_dispatch.inputs.dry_run.default, true);
});

test('a release runs on main only', () => {
  const guard = workflow('start-release.yml').jobs.plan.steps[0];
  assert.equal(guard.if, '${{ !inputs.dry_run }}');
  const status = (ref: string) =>
    spawnSync(WINDOWS_BASH ?? 'bash', ['-c', guard.run ?? ''], { env: { ...process.env, GITHUB_REF: ref } })
      .status;
  assert.equal(status('refs/heads/main'), 0);
  assert.equal(status('refs/heads/feat/x'), 1);
  assert.equal(status('refs/tags/v2026.12.30'), 1);
});
