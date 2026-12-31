import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import config from '@ci/configuration';

import { itOnUnix } from '../../__tests__/support/unixOnly';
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

  itOnUnix('follows no link, at the run or at its owner', async () => {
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

describe('ImportScratchService.holdsFiles', () => {
  it('tells a folder with files in it from an empty one and from none', async () => {
    const service = new ImportScratchService(stubLogger());

    expect(await service.holdsFiles('user-a', 'run-1')).toBe(false);

    const dir = await service.ensureDir('user-a', 'run-1');
    expect(await service.holdsFiles('user-a', 'run-1')).toBe(false);

    await writeFile(path.join(dir, 'beach.jpg'), 'jpeg');
    expect(await service.holdsFiles('user-a', 'run-1')).toBe(true);
  });
});

describe('ImportScratchService.reclaim', () => {
  it('deletes the folder, or all of it but the archives that did not come out whole', async () => {
    const service = new ImportScratchService(stubLogger());
    const dir = await service.ensureDir('user-a', 'run-1');
    const files = [
      'Drive/Taxes/2024.ZIP',
      'Drive/Taxes/letter.txt',
      'Drive/plans.txt',
      'Drive/.rejected/half.zip',
      'Drive/.rejected/half.zip.txt',
      'Mail/all.mbox',
      'archive_browser.html',
    ];

    for (const file of files) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), file);
    }

    const archives = await service.archives('user-a', 'run-1');

    expect(archives.map((file) => path.basename(file)).sort()).toEqual(['2024.ZIP', 'half.zip']);
    expect(await service.reclaim('user-a', 'run-1', archives)).toBe(true);
    expect(
      (await readdir(dir, { recursive: true })).map((file) => file.replaceAll('\\', '/')).sort(),
    ).toEqual([
      'Drive',
      'Drive/.rejected',
      'Drive/.rejected/half.zip',
      'Drive/.rejected/half.zip.txt',
      'Drive/Taxes',
      'Drive/Taxes/2024.ZIP',
    ]);

    expect(await service.reclaim('user-a', 'run-1')).toBe(true);
    expect(await service.exists('user-a', 'run-1')).toBe(false);
    expect(await service.archives('user-a', 'run-1')).toEqual([]);
  });
});
