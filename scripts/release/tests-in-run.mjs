#!/usr/bin/env node
/**
 * Whether a release.yml run ran a test workflow itself and it passed.
 *
 *   node scripts/release/tests-in-run.mjs list
 *   GH_REPO=owner/repo GITHUB_SHA=... node scripts/release/tests-in-run.mjs check <run id> <workflow file>...
 *
 * release.yml runs each test workflow that has no green run at the tagged commit as jobs of its own,
 * before anything is published (its "Tests: ..." jobs). publish.yml and desktop-release.yml can't find
 * those by commit, the way they find a dispatched run, so they ask the release run: every job of
 * that call has to have ended as success or skipped, with one at least as success.
 *
 * `list` prints the workflows release.yml can run, one a line.
 *
 * Exit status: 0 they passed; 1 one didn't, or the run isn't a release.yml run of this commit; 2 usage.
 */
import { pathToFileURL } from 'node:url';

import { ghJson, listJobs } from './run-jobs.mjs';

// Each workflow release.yml can run, with the name of the job that calls it. GitHub lists a called
// workflow's jobs as "<caller> / <job>", or the caller alone when it was skipped.
export const TESTS = {
  'ci.yml': 'Tests: CI',
  'migration-integrity-check.yml': 'Tests: Migrations',
  'product-safety.yml': 'Tests: Product safety',
  'desktop-build.yml': 'Tests: Desktop build',
};

/**
 * 'passed', or why not.
 * @param {Array<{ name: string, status: string, conclusion: string | null }>} jobs the latest attempt's
 */
export function testState(workflow, jobs) {
  const caller = TESTS[workflow];
  if (!caller) {
    return `release.yml doesn't run ${workflow}`;
  }

  const own = jobs.filter((job) => job.name === caller || job.name.startsWith(`${caller} / `));
  if (own.length === 0) {
    return `the run has no "${caller}" jobs`;
  }

  const open = own.find((job) => job.status !== 'completed');
  if (open) {
    return `"${open.name}" hasn't finished`;
  }

  const bad = own.find((job) => job.conclusion !== 'success' && job.conclusion !== 'skipped');
  if (bad) {
    return `"${bad.name}" ended as ${bad.conclusion}`;
  }

  return own.some((job) => job.conclusion === 'success') ? 'passed' : `every "${caller}" job was skipped`;
}

/** The workflows that didn't pass in the run, each with the reason. An empty list means all did. */
export async function failedTests(runId, workflows, { repo, sha, get = ghJson }) {
  if (!/^[0-9]+$/.test(runId)) {
    throw new Error(`The release run must be a run id, not ${JSON.stringify(runId)}.`);
  }

  const run = await get(`repos/${repo}/actions/runs/${runId}`);
  if (run.head_sha !== sha || !String(run.path).startsWith('.github/workflows/release.yml')) {
    throw new Error(`Run ${runId} isn't a release.yml run of ${sha}.`);
  }

  const jobs = await listJobs(runId, { repo, get });

  return workflows
    .map((workflow) => ({ workflow, state: testState(workflow, jobs) }))
    .filter(({ state }) => state !== 'passed');
}

export async function main(argv, { env = process.env, get = ghJson, out = console.log } = {}) {
  const [command, runId, ...workflows] = argv;
  if (command === 'list' && argv.length === 1) {
    out(Object.keys(TESTS).join('\n'));

    return 0;
  }

  if (command !== 'check' || !runId || workflows.length === 0) {
    out('usage: tests-in-run.mjs list | check <run id> <workflow file>...');

    return 2;
  }

  const { GH_REPO: repo, GITHUB_SHA: sha } = env;
  if (!repo || !sha) {
    out('::error::Set GH_REPO and GITHUB_SHA.');

    return 2;
  }

  try {
    const failed = await failedTests(runId, workflows, { repo, sha, get });
    for (const workflow of workflows) {
      const why = failed.find((f) => f.workflow === workflow)?.state;
      out(
        why
          ? `${workflow} didn't pass in release run ${runId}: ${why}.`
          : `${workflow} passed in release run ${runId}.`,
      );
    }

    return failed.length === 0 ? 0 : 1;
  } catch (err) {
    out(`::error::${err.message}`);

    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((status) => {
    process.exitCode = status;
  });
}
