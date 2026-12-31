/**
 * `yarn lint:canon` is about this repository's own files. The Python environment that `uv sync` makes is in
 * the same folder, and the packages in it bring pages with colours of their own.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { tryRun } from './xtask/lib/exec';

test('the style check looks at our own files and not into the Python environment', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-canon-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync('lint-canon.config.json', join(dir, 'lint-canon.config.json'));
  mkdirSync(join(dir, '.venv'));
  for (const file of ['ours.html', '.venv/theirs.html']) {
    writeFileSync(join(dir, file), '<p style="color: #7799ee">Hello</p>\n');
  }

  const result = tryRun('yarn', ['ci-lint-canon', dir]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ours\.html/);
  assert.doesNotMatch(result.stdout, /theirs\.html/);
});
