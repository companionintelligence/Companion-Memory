#!/usr/bin/env node
/**
 * The steps of start-release.yml, which takes main from "merged" to a running release.
 *
 *   node scripts/release/start-release.mjs version [version]     # which version this release gets
 *   node scripts/release/start-release.mjs tests                 # run the test workflows and wait for them
 *   node scripts/release/start-release.mjs release <tag> <phones>  # run release.yml on the tag
 *
 * `version` prints key=value lines for $GITHUB_OUTPUT and needs a checkout with tags. The others
 * need GH_TOKEN and GH_REPO. All need GITHUB_SHA.
 *
 * The tests run as ordinary dispatched runs on main. release.yml, publish.yml and
 * desktop-release.yml find those by commit, so nothing runs twice.
 *
 * scripts/start-release.test.ts covers the rules.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { NOTES_DIR, readNotes } from './release-notes.mjs';
import { compareVersions, isNumericVersion, stripPrefix } from './release-plan.mjs';
import { ghJson } from './run-jobs.mjs';

const VERSION = /^\d{4}\.([1-9]|1[0-2])\.([1-9]|[12]\d|3[01])(\.[1-9]\d*)?$/;
const PUBLISH = new URL('../../.github/workflows/publish.yml', import.meta.url);

// Up to four requests each time, against 1,000 an hour for the repository.
const INTERVAL_MS = 30_000;
// GitHub's API fails now and then. Ten minutes of nothing else is an outage.
const MAX_ERRORS = 20;
// How many looks a dispatched run gets to show up: five minutes.
const MAX_MISSING = 10;

// ── The version ─────────────────────────────────────────────────────────────────────────────

/** Today's date in UTC as a version, without leading zeros. */
export function dateVersion(now = new Date()) {
  return [now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate()].join('.');
}

/**
 * The version to release `sha` as.
 *
 * Left empty it is today's date, or that date's next re-cut when the date is taken. A tag that is
 * already at this commit is used again, so a run that stopped after tagging can be started over.
 *
 * @param {{ requested?: string, today: string, sha: string, tags: Map<string, string> }} args tags maps
 *   each release tag to its commit
 */
export function pickVersion({ requested = '', today, sha, tags }) {
  const released = [...tags.keys()].map(stripPrefix).filter((v) => VERSION.test(v));
  const here = (v) => tags.get(`v${v}`) === sha;
  const newest = released.reduce((best, v) => (best && compareVersions(best, v) > 0 ? best : v), '');

  let version = stripPrefix(requested);
  if (version) {
    if (!VERSION.test(version)) {
      throw new Error(`The version must look like 2026.11.17 or 2026.11.17.1, not ${version}.`);
    }

    if (tags.has(`v${version}`) && !here(version)) {
      throw new Error(
        `v${version} is already the tag of ${tags.get(`v${version}`)}. Choose another version.`,
      );
    }
  } else {
    const sameDay = released
      .filter((v) => v === today || v.startsWith(`${today}.`))
      .sort((a, b) => compareVersions(b, a));
    version =
      sameDay.find(here) ??
      (sameDay.length === 0 ? today : `${today}.${Number(sameDay[0].split('.')[3] ?? 0) + 1}`);
  }

  if (!here(version) && newest && compareVersions(version, newest) <= 0) {
    throw new Error(`${version} isn't newer than ${newest}, the newest release. Choose a newer version.`);
  }

  return version;
}

/** Throws when the version has no release notes, naming notes that were written but not released. */
export function checkNotes(version, tags, dir = NOTES_DIR) {
  try {
    readNotes(version, dir);
  } catch (error) {
    const waiting = readdirSync(dir)
      .map((file) => file.replace(/\.md$/, ''))
      .filter((v) => isNumericVersion(v) && !tags.has(`v${v}`));
    const newest = [...tags.keys()].reduce(
      (best, t) => (best && compareVersions(best, t) > 0 ? best : t),
      '',
    );
    const next = waiting.find((v) => !newest || compareVersions(v, newest) > 0);
    if (!next) {
      throw error;
    }

    throw new Error(
      `${error.message} Notes for ${next} are merged: to release that, set version to ${next}.`,
      {
        cause: error,
      },
    );
  }
}

function releaseTags() {
  const lines = execFileSync(
    'git',
    ['for-each-ref', 'refs/tags/v*', '--format=%(refname:short) %(objectname) %(*objectname)'],
    { encoding: 'utf8' },
  );

  // An annotated tag points at a tag object; the commit is the second one.
  return new Map(
    lines
      .split('\n')
      .map((line) => line.trim().split(' '))
      .filter(([tag]) => VERSION.test(stripPrefix(tag)))
      .map(([tag, object, commit]) => [tag, commit ?? object]),
  );
}

// ── The tests ───────────────────────────────────────────────────────────────────────────────

/** The workflows a release needs: publish.yml's required gates, and the desktop app's. */
export function requiredTests(publish = readFileSync(PUBLISH, 'utf8')) {
  const list = /GATED_WORKFLOWS: \|\n([\s\S]*?)\n +run:/.exec(publish)?.[1] ?? '';
  const required = [...list.replace(/#.*/g, '').matchAll(/([\w.-]+\.yml):required\b/g)].map((m) => m[1]);
  if (required.length === 0) {
    throw new Error("Couldn't read the required gates from GATED_WORKFLOWS in publish.yml.");
  }

  return [...new Set([...required, 'desktop-build.yml'])];
}

/**
 * 'passed', 'running', 'missing', or 'failed', for one workflow's runs at the commit.
 * One green run is enough, as it is for the gates. A run still going outranks a failed one, which
 * someone may have cancelled by starting the other.
 */
export function runState(runs) {
  if (runs.some((run) => run.conclusion === 'success')) {
    return 'passed';
  }

  if (runs.some((run) => run.status !== 'completed')) {
    return 'running';
  }

  return runs.length === 0 ? 'missing' : 'failed';
}

/** Resolves when every workflow has a green run at the commit and throws when one won't. */
export async function runTests(
  workflows,
  { repo, sha, get = ghJson, dispatch, pause = () => sleep(INTERVAL_MS), log = console.log },
) {
  const runsOf = async (workflow) =>
    (await get(`repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=20`)).workflow_runs;

  // A run that is green or going already is used. One that failed gets a new run.
  const pending = new Map();
  const start = [];
  for (const workflow of workflows) {
    const runs = await runsOf(workflow);
    const state = runState(runs);
    log(`${workflow}: ${state === 'passed' ? 'green at this commit already' : state}`);
    if (state !== 'passed') {
      const again = state !== 'running';
      pending.set(workflow, { old: new Set(again ? runs.map((run) => run.id) : []), missing: 0 });
      if (again) {
        start.push(workflow);
      }
    }
  }

  if (start.length > 0) {
    // A dispatch runs main as it is now, which has to be the commit this run is releasing.
    const head = (await get(`repos/${repo}/git/ref/heads/main`)).object.sha;
    if (head !== sha) {
      throw new Error(`main has moved from ${sha} to ${head}. Start the release again from the new main.`);
    }

    for (const workflow of start) {
      await dispatch(workflow);
      log(`${workflow}: started`);
    }
  }

  // Every one is waited for, so one run names everything that has to be fixed.
  const failed = [];
  let errors = 0;
  while (pending.size > 0) {
    await pause();
    for (const [workflow, seen] of pending) {
      let runs;
      try {
        runs = (await runsOf(workflow)).filter((run) => !seen.old.has(run.id));
        errors = 0;
      } catch (err) {
        errors += 1;
        if (errors >= MAX_ERRORS) {
          throw new Error(`GitHub didn't answer ${errors} times in a row: ${err.message}`, { cause: err });
        }

        log(`GitHub didn't answer, trying again: ${err.message}`);
        continue;
      }

      const state = runState(runs);
      if (state === 'missing') {
        seen.missing += 1;
        if (seen.missing >= MAX_MISSING) {
          throw new Error(
            `${workflow} was started but no run of it showed up at ${sha}. If main moved just now, start the release again.`,
          );
        }
      } else if (state !== 'running') {
        pending.delete(workflow);
        const { html_url: url } = runs.find((run) => run.conclusion === 'success') ?? runs[0];
        log(`${workflow}: ${state} ${url}`);
        if (state === 'failed') {
          failed.push(`${workflow} (${url})`);
        }
      }
    }
  }

  if (failed.length > 0) {
    throw new Error(
      `These tests didn't pass: ${failed.join(', ')}. Nothing is tagged or released. If one was a flake, re-run its failed jobs, then re-run this job.`,
    );
  }
}

// ── The release ─────────────────────────────────────────────────────────────────────────────

/** Runs release.yml on the tag and returns the run's address. Refuses a tag that has a run already. */
export async function startRelease(
  tag,
  { repo, get = ghJson, dispatch, pause = () => sleep(INTERVAL_MS / 3) },
) {
  const runs = async () =>
    (await get(`repos/${repo}/actions/workflows/release.yml/runs?branch=${tag}&per_page=5`)).workflow_runs;

  const [before] = await runs();
  if (before) {
    throw new Error(
      `${tag} has a Release run already: ${before.html_url}. Re-run its failed jobs there, or run release.yml on ${tag} by hand.`,
    );
  }

  await dispatch();
  for (let look = 0; look < 30; look += 1) {
    const [run] = await runs();
    if (run) {
      return run.html_url;
    }

    await pause();
  }

  throw new Error(`release.yml was started on ${tag} but no run showed up within 5 minutes.`);
}

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000 });

async function main([command, ...args]) {
  const { GH_REPO: repo, GITHUB_SHA: sha } = process.env;
  if (!sha || (command !== 'version' && !repo)) {
    throw new Error('Set GITHUB_SHA and GH_REPO.');
  }

  if (command === 'version' && args.length <= 1) {
    const tags = releaseTags();
    const version = pickVersion({ requested: args[0], today: dateVersion(), sha, tags });
    checkNotes(version, tags);
    console.log(`version=${version}\ntag=v${version}`);
  } else if (command === 'tests' && args.length === 0) {
    await runTests(requiredTests(), {
      repo,
      sha,
      dispatch: (workflow) => gh('workflow', 'run', workflow, '--ref', 'main'),
    });
  } else if (command === 'release' && args.length === 2) {
    const [tag, phones] = args;
    const url = await startRelease(tag, {
      repo,
      dispatch: () =>
        gh('workflow', 'run', 'release.yml', '--ref', tag, '-f', 'dry_run=false', '-f', `phones=${phones}`),
    });
    console.log(url);
  } else {
    throw new Error('usage: start-release.mjs version [version] | tests | release <tag> <phones>');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  });
}
