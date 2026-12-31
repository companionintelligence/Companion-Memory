/**
 * product-safety.yml is a required release gate, and both of its jobs find their tests by name.
 * Neither runner treats a name that stopped matching as an error: Jest ignores a path pattern
 * that matches nothing while another one matches, and `unittest discover` only imports files
 * named `test*.py`. A renamed suite would leave the gate and the run would stay green.
 *
 * ci.yml runs these with the other root tests, so the rename fails there instead.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import { tryRun } from './xtask/lib/exec';

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

/** The jest path patterns the workflow's `make test-db` step passes in `ARGS='…'`. */
function suitePatterns(): string[] {
  const workflow = parse(readFileSync(join(ROOT, '.github/workflows/product-safety.yml'), 'utf8'));
  const steps = workflow.jobs.database.steps as { run?: string }[];
  const command = steps.find((step) => step.run?.startsWith('make test-db'))?.run ?? '';

  return /\bARGS='([^']*)'/.exec(command)?.[1].split(/\s+/).filter(Boolean) ?? [];
}

/** Whether Jest finds a test file for this pattern on its own. Jest does the matching, not us. */
function matchesATestFile(pattern: string): boolean {
  const listed = tryRun('yarn', ['workspace', '@ci/be-api', 'jest', '--listTests', pattern], { cwd: ROOT });

  assert.equal(listed.status, 0, listed.stderr || listed.stdout);

  return listed.stdout.split(/\r?\n/).some((line) => /\.(spec|test)\.ts$/.test(line));
}

test('every suite product-safety.yml names still matches a be-api test file', () => {
  const patterns = suitePatterns();
  assert.ok(patterns.length > 0, "no ARGS='…' found on the `make test-db` step of product-safety.yml");

  const unmatched = patterns.filter((pattern) => !matchesATestFile(pattern));

  assert.deepEqual(
    unmatched,
    [],
    `product-safety.yml names suites that match no test file: ${unmatched.join(', ')}. Update its ARGS.`,
  );
});

test('unittest discover imports every recovery test file, the Docker restore drill included', () => {
  const dir = join(ROOT, 'scripts/backup/tests');
  const suites = readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.py'))
    .map((name) => ({ name, source: readFileSync(join(dir, name), 'utf8') }))
    .filter(({ source }) => /^class \w+\([\w.]*TestCase\)/m.test(source));

  const hidden = suites.filter(({ name }) => !/^test[^/]*\.py$/.test(name)).map(({ name }) => name);

  assert.deepEqual(hidden, [], `\`unittest discover\` will not import: ${hidden.join(', ')}`);
  assert.ok(
    suites.some(({ source }) => source.includes('RUN_DOCKER_RECOVERY_TESTS')),
    'no test case in scripts/backup/tests runs the Docker restore drill',
  );
});
