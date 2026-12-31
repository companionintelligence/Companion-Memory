import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { standInEnv, WINDOWS_BASH } from '../stand-ins';

const SCRIPT = join(process.cwd(), 'scripts', 'publish', 'free-disk.sh');

test('free-disk.sh clears the way at once and deletes in the background', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'free-disk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'tools', 'nested'), { recursive: true });
  // Deleting takes until the test says so (a minute at most), and the disk always looks full.
  writeFileSync(
    join(dir, 'bin', 'sudo'),
    '#!/bin/bash\nif [[ "$1" == rm ]]; then for _ in {1..600}; do [[ -e "$FREE_DISK_DIR/go" ]] && break; sleep 0.1; done; fi\nexec "$@"\n',
  );
  writeFileSync(join(dir, 'bin', 'df'), '#!/bin/bash\necho head\necho "/dev/x 100 99 1048576 99% /"\n');
  for (const name of ['sudo', 'df']) {
    chmodSync(join(dir, 'bin', name), 0o755);
  }

  const run = (...args: string[]) =>
    spawnSync(WINDOWS_BASH ?? '/bin/bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...standInEnv(join(dir, 'bin')),
        FREE_DISK_DIR: join(dir, 'state'),
        FREE_DISK_PATHS: `${join(dir, 'tools')}\n${join(dir, 'missing')}\n`,
      },
    });
  const doomed = join(dir, 'tools.deleting');

  const start = run('start');
  assert.equal(start.status, 0, start.stderr);
  assert.equal(existsSync(join(dir, 'tools')), false);
  assert.equal(existsSync(doomed), true, 'start must not wait for the deleting');

  // Enough free already: no wait.
  assert.equal(run('wait', '1').stdout, '1 GB free\n');
  assert.equal(existsSync(doomed), true);
  // Never enough: it returns when the deleting is over.
  writeFileSync(join(dir, 'state', 'go'), '');
  assert.equal(run('wait', '500').status, 0);
  assert.equal(existsSync(doomed), false);

  assert.equal(run('wait', 'lots').status, 2);
  assert.equal(run().status, 2);
});
