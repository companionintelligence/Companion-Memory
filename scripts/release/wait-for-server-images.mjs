#!/usr/bin/env node
/**
 * Waits until a release.yml run has published its server images.
 *
 *   GH_TOKEN=... GH_REPO=owner/repo GITHUB_SHA=... node scripts/release/wait-for-server-images.mjs <run id>
 *
 * release.yml builds the desktop and phone apps while the images build or are pushed. Nothing of an app may go
 * out before the images it runs exist, so the job in front of each app's publishing step runs this.
 *
 * It follows the run's "Build server images" and "Server images" jobs and not the registry: a repeated release pushes the
 * same version again, so finding images there doesn't mean this run's are out.
 *
 * Exit status: 0 the images are out; 1 they won't be, or the run isn't this commit's release.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { ghJson, listJobs } from './run-jobs.mjs';

// release.yml's names for the two jobs that call publish.yml, the build and the push, and
// publish.yml's name for its last job. GitHub lists a called workflow's jobs as "<caller> / <job>".
export const BUILDER = 'Build server images';
export const CALLER = 'Server images';
export const LAST_JOB = `${CALLER} / Merge manifests`;

// Two requests a minute from each of three waiting jobs, against 1,000 an hour for the repository.
const INTERVAL_MS = 60_000;
// GitHub's API fails now and then. Ten minutes of nothing else is an outage.
const MAX_ERRORS = 10;

/**
 * 'ready', 'waiting', or why the images won't come.
 * @param {{ status: string }} run
 * @param {Array<{ name: string, status: string, conclusion: string | null }>} jobs the latest attempt's
 */
export function imagesState(run, jobs) {
  const own = jobs.filter((job) =>
    [BUILDER, CALLER].some((caller) => job.name === caller || job.name.startsWith(`${caller} / `)),
  );
  // Each call skips the jobs of the other's stage, so a skipped job says nothing by itself. A call
  // skipped as a whole, or a skipped last job, means one before it failed.
  const stopped = own.find(
    (job) =>
      job.status === 'completed' &&
      job.conclusion !== 'success' &&
      (job.conclusion !== 'skipped' || [BUILDER, CALLER, LAST_JOB].includes(job.name)),
  );
  if (stopped) {
    return `"${stopped.name}" ended as ${stopped.conclusion}`;
  }

  if (own.some((job) => job.name === LAST_JOB && job.status === 'completed')) {
    return 'ready';
  }

  // A job that hasn't started may not be listed yet, so a missing one means nothing until the run ends.
  return run.status === 'completed' ? 'the release run ended without publishing them' : 'waiting';
}

/** Resolves when the images are out and throws when they won't be. */
export async function waitForImages(
  runId,
  { repo, sha, get = ghJson, pause = () => sleep(INTERVAL_MS), log = console.log },
) {
  if (!/^[0-9]+$/.test(runId)) {
    throw new Error(`The release run must be a run id, not ${JSON.stringify(runId)}.`);
  }

  let errors = 0;
  for (;;) {
    let run;
    let jobs;
    try {
      run = await get(`repos/${repo}/actions/runs/${runId}`);
      jobs = await listJobs(runId, { repo, get });
      errors = 0;
    } catch (err) {
      errors += 1;
      if (errors >= MAX_ERRORS) {
        throw new Error(`GitHub didn't answer ${errors} times in a row: ${err.message}`, { cause: err });
      }

      log(`GitHub didn't answer, trying again: ${err.message}`);
      await pause();
      continue;
    }

    if (run.head_sha !== sha || !String(run.path).startsWith('.github/workflows/release.yml')) {
      throw new Error(`Run ${runId} isn't a release.yml run of ${sha}.`);
    }

    const state = imagesState(run, jobs);
    if (state === 'ready') {
      log('The server images are published.');

      return;
    }

    if (state !== 'waiting') {
      throw new Error(`The server images won't be published: ${state}. See ${run.html_url}`);
    }

    log(`${new Date().toISOString()} waiting for the server images`);
    await pause();
  }
}

async function main(runId = '') {
  const { GH_REPO: repo, GITHUB_SHA: sha } = process.env;
  if (!repo || !sha) {
    throw new Error('Set GH_REPO and GITHUB_SHA.');
  }

  await waitForImages(runId, { repo, sha });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch((err) => {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  });
}
