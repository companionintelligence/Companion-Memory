/**
 * The wait in front of every app upload of a release. Two things are checked: what it makes of the
 * release run's jobs, and that the job names it looks for are the ones the workflows have. Renaming
 * a job would otherwise leave each app waiting until it times out.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import { CALLER, imagesState, LAST_JOB, waitForImages } from './release/wait-for-server-images.mjs';

const workflow = (name: string) =>
  parse(readFileSync(join(process.cwd(), '.github', 'workflows', name), 'utf8')) as {
    jobs: Record<string, { name: string; needs?: string | string[]; if?: string; uses?: string }>;
  };

const running = { status: 'in_progress' };
const job = (name: string, conclusion: string | null) => ({
  name,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
});
const build = `${CALLER} / Build & smoke-test (arm64)`;

test('the names are the workflows’ own, and the last job needs every other one', () => {
  const release = workflow('release.yml').jobs.publish;
  assert.equal(release?.name, CALLER);
  assert.equal(release?.uses, './.github/workflows/publish.yml');

  const { jobs } = workflow('publish.yml');
  const last = Object.entries(jobs).find(([, j]) => `${CALLER} / ${j.name}` === LAST_JOB);
  assert.ok(last, `publish.yml has no job "${LAST_JOB}"`);
  const needed = new Set<string>();
  const visit = (id: string) => {
    for (const dep of [jobs[id]?.needs ?? []].flat()) {
      needed.add(dep);
      visit(dep);
    }
  };

  visit(last[0]);
  assert.deepEqual([...needed, last[0]].sort(), Object.keys(jobs).sort());
  // A job with its own condition could be skipped in a good run, which reads as a failure here.
  assert.ok(Object.values(jobs).every((j) => j.if === undefined));
});

test('the images are ready only when the last job has succeeded', () => {
  assert.equal(imagesState(running, []), 'waiting');
  assert.equal(imagesState(running, [job(build, 'success'), job(LAST_JOB, null)]), 'waiting');
  assert.equal(imagesState(running, [job(build, 'success'), job(LAST_JOB, 'success')]), 'ready');
  // The rest of the release may have finished or failed meanwhile.
  assert.equal(imagesState(running, [job(LAST_JOB, 'success'), job('Desktop app', 'failure')]), 'ready');
});

test('a failed, cancelled or skipped image job ends the wait, and so does the end of the run', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped']) {
    assert.match(imagesState(running, [job(build, conclusion)]), new RegExp(`ended as ${conclusion}`));
  }

  assert.match(imagesState(running, [job(CALLER, 'skipped')]), /ended as skipped/);
  assert.match(imagesState({ status: 'completed' }, [job(build, 'success')]), /ended without publishing/);
});

test('the wait polls, rides out API errors, and refuses another run', async () => {
  const run = {
    status: 'in_progress',
    head_sha: 'abc',
    path: '.github/workflows/release.yml',
    html_url: 'u',
  };
  const wait = async (answers: Array<unknown[] | Error>, sha = 'abc') => {
    let pauses = 0;
    await waitForImages('12', {
      repo: 'o/r',
      sha,
      log: () => {},
      pause: async () => {
        pauses += 1;
      },
      get: async (path: string) => {
        const answer = answers[Math.min(pauses, answers.length - 1)];
        if (answer instanceof Error) {
          throw answer;
        }

        return path.includes('/jobs') ? { jobs: answer } : run;
      },
    });

    return pauses;
  };

  assert.equal(await wait([[], new Error('502'), [job(LAST_JOB, 'success')]]), 2);
  await assert.rejects(wait([[job(build, 'failure')]]), /won't be published: .*ended as failure/);
  await assert.rejects(wait([new Error('502')]), /10 times in a row: 502/);
  await assert.rejects(wait([[job(LAST_JOB, 'success')]], 'other'), /isn't a release\.yml run of other/);
  await assert.rejects(waitForImages('1; echo', { repo: 'o/r', sha: 'abc' }), /must be a run id/);
});
