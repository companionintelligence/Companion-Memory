import assert from 'node:assert/strict';
import { test } from 'node:test';

import { tryRun } from './exec';

test('tryRun says why a program could not start', () => {
  const res = tryRun('no-such-program');

  assert.equal(res.status, null);
  assert.match(res.stderr, /no-such-program.*ENOENT/);
});

test('tryRun hands over what a program that fails has written, and nothing else', () => {
  const res = tryRun(process.execPath, ['-e', 'process.stderr.write("because"); process.exitCode = 3']);

  assert.deepEqual(res, { status: 3, stdout: '', stderr: 'because' });
});
