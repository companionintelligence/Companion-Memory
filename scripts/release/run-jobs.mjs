// The GitHub API calls the release scripts share. Each takes `get`, so the tests can answer for
// GitHub.
import { execFileSync } from 'node:child_process';

const PER_PAGE = 100;

export function ghJson(path) {
  return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', timeout: 60_000 }));
}

/**
 * Every job of a run's latest attempt. A release run that runs the test workflows too has more
 * jobs than one page holds.
 */
export async function listJobs(runId, { repo, get = ghJson }) {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const found =
      (await get(`repos/${repo}/actions/runs/${runId}/jobs?per_page=${PER_PAGE}&page=${page}`)).jobs ?? [];
    jobs.push(...found);
    if (found.length < PER_PAGE) {
      return jobs;
    }
  }
}
