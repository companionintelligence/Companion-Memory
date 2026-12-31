import { spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import config from '@ci/configuration';

import { tempDirsRemovedAfterEach } from '../../__tests__/support/tempDirs';
import { itOnUnix } from '../../__tests__/support/unixOnly';
import { sealTree } from '../../sources/sealTree';
import type { StageRunContext } from '../../types';
import { UnpackStage } from '../UnpackStage';

/**
 * What the parsers are handed. They open files in a run's tree by name, so
 * nothing in it may lead out of it, and nothing outside the claim may be taken
 * into it. The inbox is writable on the host, by more people than the account
 * whose import this is.
 */

jest.mock('../../storage/databaseSpace', () => ({
  ...jest.requireActual('../../storage/databaseSpace'),
  readDatabaseSpace: jest.fn(async () => ({ databaseBytes: 0, freeBytes: null, dataDir: '' })),
}));

// Declared before the temp cleanup so that it runs first: the cleanup has to reach inside
// whatever a test or the stage locked.
afterEach(() => {
  spawnSync('chmod', ['-R', 'u+rwx', path.dirname(inbox)]);
});

const { make: tempDir } = tempDirsRemovedAfterEach();
const runningAsRoot = process.getuid?.() === 0;

let previous: { inboxDir: string; uploadsDir: string };
let inbox: string;
let mine: string;
let theirs: string;
let outside: string;
let scratchDir: string;

beforeEach(async () => {
  const root = await realpath(await tempDir('ci-unpack-links-'));

  inbox = path.join(root, 'inbox');
  mine = path.join(inbox, 'account-a');
  theirs = path.join(inbox, 'account-b');
  outside = path.join(root, 'outside');
  scratchDir = path.join(root, 'scratch', 'account-a', 'run-1');

  for (const dir of [mine, theirs, outside, path.join(root, 'uploads'), scratchDir]) {
    await mkdir(dir, { recursive: true });
  }

  const settings = config.import as { inboxDir: string; uploadsDir: string };

  previous = { inboxDir: settings.inboxDir, uploadsDir: settings.uploadsDir };
  settings.inboxDir = inbox;
  settings.uploadsDir = path.join(root, 'uploads');
});

afterEach(async () => {
  Object.assign(config.import, previous);
  jest.restoreAllMocks();
});

/** Run the stage for a claim on `sourcePath`. */
async function unpack(sourcePath: string) {
  const source = {
    id: 'source-1',
    sourcePath,
    origin: 'inbox',
    status: 'claimed',
    sizeBytes: null,
    originalFilename: null,
  };
  const stagedSources = {
    findByRunId: jest.fn(async () => source),
    markMoved: jest.fn(async () => undefined),
    reclaimMovedUploadDir: jest.fn(async () => undefined),
  };
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const stage = new UnpackStage({ query: jest.fn() } as never, stagedSources as never, logger as never);
  const context: StageRunContext = {
    runId: 'run-1',
    userId: 'account-a',
    stageId: 'stage-1',
    scratchDir,
    progress: jest.fn(async () => undefined),
  };

  return stage.run(context);
}

/** A file in a unit, with the folders above it. Returns the unit's path. */
async function put(account: string, relative: string, content = 'x'): Promise<string> {
  const file = path.join(account, relative);

  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);

  return path.join(account, relative.split('/')[0]);
}

const gone = { code: 'ENOENT' };

describe('what an unpacked tree may hold', () => {
  itOnUnix('unpacks an ordinary folder untouched', async () => {
    const unit = await put(mine, 'takeout/Mail/a.mbox', 'mail');

    const outcome = await unpack(unit);

    await expect(readFile(path.join(scratchDir, 'takeout/Mail/a.mbox'), 'utf8')).resolves.toBe('mail');
    expect(outcome.detail).toMatchObject({ symlinksRemoved: 0 });
  });

  itOnUnix('leaves no link for the parsers, even in a folder that cannot be written to', async () => {
    if (runningAsRoot) {
      return;
    }

    await writeFile(path.join(outside, 'records.json'), '{"locations":[]}');
    const unit = await put(mine, 'takeout/Location History/readme.txt');
    const folder = path.join(unit, 'Location History');

    await symlink(path.join(outside, 'records.json'), path.join(folder, 'Records.json'));
    await chmod(folder, 0o555);

    const outcome = await unpack(unit);

    await expect(lstat(path.join(scratchDir, 'takeout/Location History/Records.json'))).rejects.toMatchObject(
      gone,
    );
    expect(outcome.detail).toMatchObject({ symlinksRemoved: 1 });
  });

  itOnUnix('removes a pipe, which would hold a parser for ever', async () => {
    const unit = await put(mine, 'takeout/a.txt');

    expect(spawnSync('mkfifo', [path.join(unit, 'feed.json')]).status).toBe(0);

    await unpack(unit);

    await expect(lstat(path.join(scratchDir, 'takeout/feed.json'))).rejects.toMatchObject(gone);
  });

  itOnUnix('takes group and world write off every folder it keeps', async () => {
    const unit = await put(mine, 'takeout/open/a.txt');

    await chmod(unit, 0o1777);
    await chmod(path.join(unit, 'open'), 0o777);

    await unpack(unit);

    for (const folder of ['takeout', 'takeout/open']) {
      expect((await lstat(path.join(scratchDir, folder))).mode & 0o022).toBe(0);
    }
  });

  itOnUnix('refuses a folder the server does not control, and leaves the unit where it was', async () => {
    const unit = await put(mine, 'takeout/shared/a.txt');

    await chmod(unit, 0o1777);

    // Another user's folder: only its owner may change its mode.
    const fsPromises = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
    const realChmod = fsPromises.chmod;

    jest.spyOn(fsPromises, 'chmod').mockImplementation(async (target, mode) => {
      if (String(target).endsWith(`${path.sep}shared`)) {
        throw Object.assign(new Error('not yours'), { code: 'EPERM' });
      }

      return realChmod(target, mode);
    });

    await expect(unpack(unit)).rejects.toThrow(/"shared" belongs to another user.*\.zip/s);

    await expect(readFile(path.join(unit, 'shared/a.txt'), 'utf8')).resolves.toBe('x');
    await expect(lstat(path.join(scratchDir, 'takeout'))).rejects.toMatchObject(gone);
    // The lock taken on the way in is given back.
    expect((await lstat(unit)).mode & 0o7777).toBe(0o1777);
  });

  itOnUnix('refuses a folder that can be searched but not listed', async () => {
    if (runningAsRoot) {
      return;
    }

    const unit = await put(mine, 'takeout/blind/a.txt');

    await chmod(path.join(unit, 'blind'), 0o100);

    await expect(unpack(unit)).rejects.toThrow(/"blind" cannot be listed/);
    await expect(lstat(path.join(scratchDir, 'takeout'))).rejects.toMatchObject(gone);
  });

  itOnUnix('refuses a unit that became a link on its way in', async () => {
    const other = await put(theirs, 'takeout/b.txt', 'theirs');

    await symlink(other, path.join(scratchDir, 'takeout'));

    await expect(sealTree(path.join(scratchDir, 'takeout'))).rejects.toThrow(/not a file or a folder/);
    await expect(readFile(path.join(other, 'b.txt'), 'utf8')).resolves.toBe('theirs');
  });

  itOnUnix('puts the permissions back when the unit cannot be taken', async () => {
    const unit = await put(mine, 'takeout/open/a.txt');

    await chmod(path.join(unit, 'open'), 0o777);
    // The run's folder cannot be made, so nothing can be moved into it.
    await writeFile(`${scratchDir}-file`, '');
    scratchDir = path.join(`${scratchDir}-file`, 'run');

    await expect(unpack(unit)).rejects.toThrow();

    expect((await lstat(path.join(unit, 'open'))).mode & 0o7777).toBe(0o777);
  });
});

describe('what may be taken into a run', () => {
  itOnUnix('does not take what a unit was swapped for after it was claimed', async () => {
    const claimed = await put(mine, 'takeout/a.txt', 'mine');
    const other = await put(theirs, 'takeout/b.txt', 'theirs');

    await rename(claimed, `${claimed}.away`);
    await symlink(other, claimed);

    await expect(unpack(claimed)).rejects.toThrow(/no longer what was claimed/);

    await expect(readFile(path.join(other, 'b.txt'), 'utf8')).resolves.toBe('theirs');
    await expect(lstat(path.join(scratchDir, 'takeout'))).rejects.toMatchObject(gone);
  });

  it('does not take a unit from under a folder the server does not control', async () => {
    await put(mine, 'folder/takeout/a.txt', 'mine');

    const fsPromises = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
    const realChmod = fsPromises.chmod;

    jest.spyOn(fsPromises, 'chmod').mockImplementation(async (target, mode) => {
      if (String(target).endsWith(`${path.sep}folder`)) {
        throw Object.assign(new Error('not yours'), { code: 'EPERM' });
      }

      return realChmod(target, mode);
    });

    await expect(unpack(path.join(mine, 'folder', 'takeout'))).rejects.toThrow(
      /"folder" belongs to another user/,
    );
    await expect(readFile(path.join(mine, 'folder/takeout/a.txt'), 'utf8')).resolves.toBe('mine');
  });

  itOnUnix('does not follow a folder above the unit that was swapped for a link', async () => {
    await put(mine, 'folder/takeout/a.txt', 'mine');
    const other = await put(theirs, 'takeout/b.txt', 'theirs');

    await rename(path.join(mine, 'folder'), path.join(mine, 'folder.away'));
    await symlink(theirs, path.join(mine, 'folder'));

    await expect(unpack(path.join(mine, 'folder', 'takeout'))).rejects.toThrow(/no longer what was claimed/);

    await expect(readFile(path.join(other, 'b.txt'), 'utf8')).resolves.toBe('theirs');
  });
});
