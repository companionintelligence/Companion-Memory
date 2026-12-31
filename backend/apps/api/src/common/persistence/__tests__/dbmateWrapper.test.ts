import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Every migration goes through bin/dbmate.js, which starts the program of the `dbmate` package. It used to
 * start a bare `dbmate` and leave finding it to the PATH. On Windows that is a `dbmate.cmd`, which cannot be
 * started without a shell, so `yarn migrate` ended in "spawnSync dbmate ENOENT".
 *
 * With an empty PATH the old way fails on every system. `new` only writes a file, so no database is needed.
 */
const WRAPPER = path.resolve(__dirname, '../../../../bin/dbmate.js');

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ci-dbmate-wrapper-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('starts the dbmate package without looking for it on the PATH', async () => {
  const result = spawnSync(process.execPath, [WRAPPER, 'new', 'written_by_the_wrapper'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: '',
      DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
      DOTENV_CONFIG_PATH: path.join(dir, '.env'),
    },
  });

  expect(result.stderr).not.toContain('Failed to run dbmate');
  expect(result.status).toBe(0);
  await expect(readdir(path.join(dir, 'db/postgres/migrations'))).resolves.toEqual([
    expect.stringMatching(/^\d+_written_by_the_wrapper\.sql$/),
  ]);
}, 60_000);
