/**
 * The root tests must not reach the developer's own Docker: some of them walk through starting and removing
 * containers. See stand-ins.ts for how that is prevented.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { NO_DOCKER, standInEnv, WINDOWS_BASH } from './stand-ins';

const realDocker = spawnSync('docker', ['--version']).status === 0;

test('a script finds the stand-in docker before the real one', (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'stand-ins-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho "stand-in $*"\n', { mode: 0o755 });

  const result = spawnSync(WINDOWS_BASH ?? '/bin/bash', ['-c', 'docker ps | cat'], {
    encoding: 'utf8',
    env: standInEnv(bin),
  });

  assert.equal(result.stdout, 'stand-in ps\n', result.stderr);
});

test('a docker that is not a stand-in reaches no engine', { skip: !realDocker }, (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'stand-ins-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));

  // As a test's own child, then with the environment that a script gets.
  for (const env of [process.env, { ...process.env, ...standInEnv(bin) }]) {
    const result = spawnSync('docker', ['ps'], { encoding: 'utf8', env });

    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /127\.0\.0\.1:0/);
  }
});

test('`yarn test` starts every root test without a Docker', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: { test: string } };

  assert.ok(scripts.test.startsWith(`DOCKER_HOST=${NO_DOCKER} node `), scripts.test);
});

test('no root test makes its own PATH for stand-ins, or takes any bash that Windows finds', () => {
  const tests = readdirSync('scripts', { recursive: true, encoding: 'utf8' }).filter((file) =>
    file.endsWith('.test.ts'),
  );
  assert.ok(tests.length > 50, `only ${tests.length} test files found`);

  const own = tests.filter((file) =>
    /\$\{process\.env\.PATH\}|\b(spawn|spawnSync|execFile|execFileSync)\(\s*['"](\/bin\/)?bash['"]/.test(
      readFileSync(join('scripts', file), 'utf8'),
    ),
  );

  assert.deepEqual(own, [], 'use standInEnv() and WINDOWS_BASH from scripts/stand-ins.ts');
});
