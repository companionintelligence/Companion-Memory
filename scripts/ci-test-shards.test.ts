/**
 * ci.yml splits the API and web suites over several jobs, and names the number of parts in more
 * than one place. A part nobody runs would drop its tests without failing anything.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const API = join(ROOT, 'backend/apps/api');

/** One job's text, from its key to the next job's. */
function job(name: string): string {
  const yml = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const body = yml.split(`\n  ${name}:\n`)[1];

  assert.ok(body, `ci.yml has a ${name} job`);

  return body.split(/\n {2}[a-z][a-z-]*:\n/)[0];
}

function shardCount(name: string): number {
  const text = job(name);
  const shards = JSON.parse(/shard: (\[[^\]]+\])/.exec(text)?.[1] ?? '[]') as number[];

  assert.deepEqual(
    shards,
    shards.map((_, i) => i + 1),
    `${name} runs parts 1 to ${shards.length}`,
  );
  assert.deepEqual(
    [...text.matchAll(/matrix\.shard \}\}\/(\d+)/g)].map((m) => Number(m[1])),
    [shards.length, shards.length],
    `${name}'s title and its --shard both say ${shards.length}`,
  );

  return shards.length;
}

test('every part of the API and web suites is run, and the floor waits for all of them', () => {
  const api = shardCount('test');

  assert.ok(shardCount('test-frontend') > 1);
  assert.match(
    job('test-coverage-floor'),
    new RegExp(`check-coverage-floor\\.js "\\$PWD/be-coverage" ${api}\\n`),
  );
});

const planningFile = (name: string, hits: number[]) => {
  const path = join(API, 'src/domains/planning', name);
  const at = (line: number) => ({ start: { line, column: 0 }, end: { line, column: 9 } });

  return {
    [path]: {
      path,
      statementMap: Object.fromEntries(hits.map((_, i) => [i, at(i + 1)])),
      fnMap: { 0: { name: 'f', decl: at(1), loc: at(1), line: 1 } },
      branchMap: { 0: { type: 'if', loc: at(1), locations: [at(1)], line: 1 } },
      s: Object.fromEntries(hits.map((hit, i) => [i, hit])),
      f: { 0: hits[0] },
      b: { 0: [hits[0]] },
    },
  };
};

function checkFloor(runs: object[], expected: number) {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-floor-'));

  try {
    runs.forEach((run, i) => {
      mkdirSync(join(dir, `be-coverage-${i + 1}`));
      writeFileSync(join(dir, `be-coverage-${i + 1}`, 'coverage-final.json'), JSON.stringify(run));
    });

    return spawnSync('yarn', ['node', 'scripts/check-coverage-floor.js', dir, String(expected)], {
      cwd: API,
      encoding: 'utf8',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the coverage floor is checked on the parts added together', () => {
  const first = planningFile('a.ts', [1, 1, 0, 0]);
  const second = planningFile('a.ts', [0, 0, 1, 1]);

  const both = checkFloor([first, second], 2);
  assert.equal(both.status, 0, both.stderr);

  const under = checkFloor([first, planningFile('a.ts', [0, 0, 0, 1])], 2);
  assert.equal(under.status, 1);
  assert.match(under.stderr, /statements 75% is under the floor of 88%/);

  const missing = checkFloor([first], 2);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /expected coverage from 2 runs, found 1/);

  const elsewhere = checkFloor([{}, {}], 2);
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /no coverage was collected/);
});
