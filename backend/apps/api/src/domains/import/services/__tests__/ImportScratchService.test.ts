import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import config from '@ci/configuration';

import { ImportScratchService, leftBehindRunDir } from '../ImportScratchService';

/**
 * A run's folder an earlier version left where scratch used to be. The Windows
 * desktop moved scratch from the import folder on C: onto a Docker volume, and
 * the step at start that moves each run's folder across leaves one it has no
 * room for. For an inbox import that folder can be the only copy of the export,
 * so the run that owns it must be kept and told apart from one whose files are
 * gone. Only the folder's presence is read here, never its files.
 */

const stubLogger = () => ({ setContext: jest.fn(), warn: jest.fn() }) as never;

let root: string;
let saved: { scratchDir: string; previousWorkDir: string };

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ci-scratch-')));
  saved = { scratchDir: config.import.scratchDir, previousWorkDir: config.import.previousWorkDir };
  Object.assign(config.import, {
    scratchDir: path.join(root, 'volume'),
    previousWorkDir: path.join(root, 'import-work'),
  });
});

afterEach(async () => {
  Object.assign(config.import, saved);
  await rm(root, { recursive: true, force: true });
});

const oldRunDir = (user: string, run: string) => path.join(root, 'import-work', 'scratch', user, run);

describe('leftBehindRunDir', () => {
  it('finds the run folder in the old scratch while the run has none of its own', async () => {
    const service = new ImportScratchService(stubLogger());

    await mkdir(oldRunDir('user-a', 'run-1'), { recursive: true });

    expect(await service.leftBehindDir('user-a', 'run-1')).toBe(oldRunDir('user-a', 'run-1'));
    expect(await service.exists('user-a', 'run-1')).toBe(true);

    // An empty folder of its own, as a retry makes before it looks, changes nothing.
    await mkdir(service.dirFor('user-a', 'run-1'), { recursive: true });
    expect(await service.leftBehindDir('user-a', 'run-1')).toBe(oldRunDir('user-a', 'run-1'));
  });

  it('defers to the run folder on the volume once that holds anything', async () => {
    const service = new ImportScratchService(stubLogger());
    const own = service.dirFor('user-a', 'run-1');

    await mkdir(oldRunDir('user-a', 'run-1'), { recursive: true });
    await mkdir(own, { recursive: true });
    await writeFile(path.join(own, 'all.mbox'), 'mail');

    expect(await service.leftBehindDir('user-a', 'run-1')).toBeNull();
  });

  it('is null for another run, and everywhere import.previousWorkDir is unset', async () => {
    const service = new ImportScratchService(stubLogger());

    await mkdir(oldRunDir('user-a', 'run-1'), { recursive: true });

    expect(await service.leftBehindDir('user-a', 'run-2')).toBeNull();
    expect(await service.leftBehindDir('user-b', 'run-1')).toBeNull();
    expect(await service.exists('user-a', 'run-2')).toBe(false);

    (config.import as { previousWorkDir: string }).previousWorkDir = '';
    expect(await leftBehindRunDir('user-a', 'run-1', service.dirFor('user-a', 'run-1'))).toBeNull();
  });

  it('follows no link, at the run or at its owner', async () => {
    const service = new ImportScratchService(stubLogger());
    const elsewhere = path.join(root, 'elsewhere', 'run-1');

    await mkdir(elsewhere, { recursive: true });
    await mkdir(path.dirname(oldRunDir('user-a', 'run-1')), { recursive: true });
    await symlink(elsewhere, oldRunDir('user-a', 'run-1'), 'dir');
    await symlink(path.join(root, 'elsewhere'), path.dirname(oldRunDir('user-b', 'run-1')), 'dir');

    expect(await service.leftBehindDir('user-a', 'run-1')).toBeNull();
    expect(await service.leftBehindDir('user-b', 'run-1')).toBeNull();
  });
});
