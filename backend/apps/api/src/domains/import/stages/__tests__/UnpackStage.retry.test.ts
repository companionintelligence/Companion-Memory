import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import AdmZip from 'adm-zip';

import config from '@ci/configuration';

import { tempDirsRemovedAfterEach } from '../../__tests__/support/tempDirs';
import { itOnUnix } from '../../__tests__/support/unixOnly';
import type { StageRunContext } from '../../types';
import { UnpackStage } from '../UnpackStage';

/**
 * Try again on an Unpack that failed AFTER the upload was expanded.
 *
 * The first attempt moves the archive into the run's folder, expands it and
 * deletes it, then fails later in the stage (on Windows the permission check
 * over the expanded tree did this to every import). A retry found the claim
 * marked `moved` and no archive under its name, and failed every time with
 * "rename it to import it", about a file in the server's own working folder.
 * It now carries on from what the first attempt expanded.
 */

jest.mock('../../storage/databaseSpace', () => ({
  ...jest.requireActual('../../storage/databaseSpace'),
  readDatabaseSpace: jest.fn(async () => ({ databaseBytes: 0, freeBytes: null, dataDir: '' })),
}));

jest.mock('../../archive/unpack', () => {
  const actual = jest.requireActual('../../archive/unpack');

  return { ...actual, unpackArchives: jest.fn(actual.unpackArchives) };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const unpackModule = require('../../archive/unpack') as { unpackArchives: jest.Mock };

const { make: tempDir } = tempDirsRemovedAfterEach();

let previous: { inboxDir: string; uploadsDir: string };
let uploads: string;
let scratchDir: string;

beforeEach(async () => {
  const root = await realpath(await tempDir('ci-unpack-retry-'));

  uploads = path.join(root, 'uploads');
  scratchDir = path.join(root, 'scratch', 'account-a', 'run-1');

  for (const dir of [path.join(root, 'inbox'), uploads, scratchDir]) {
    await mkdir(dir, { recursive: true });
  }

  const settings = config.import as { inboxDir: string; uploadsDir: string };

  previous = { inboxDir: settings.inboxDir, uploadsDir: settings.uploadsDir };
  settings.inboxDir = path.join(root, 'inbox');
  settings.uploadsDir = uploads;
});

afterEach(() => {
  Object.assign(config.import, previous);
  unpackModule.unpackArchives.mockClear();
});

/** An uploaded export, staged as the upload controller stages it. */
async function stageUpload(name: string): Promise<string> {
  const zip = new AdmZip();

  zip.addFile('whatsapp-export/WhatsApp Chat with Alex.txt', Buffer.from('12/1/26, 09:00 - Alex: hi\n'));

  const drop = path.join(uploads, 'drop-1');

  await mkdir(drop, { recursive: true });

  const archive = path.join(drop, name);

  zip.writeZip(archive);

  return archive;
}

/** The stage, with a claim registry that remembers `markMoved` like the real one. */
function stageFor(sourcePath: string, status: 'claimed' | 'moved' = 'claimed') {
  const source = {
    id: 'source-1',
    sourcePath,
    origin: 'upload',
    status,
    sizeBytes: null,
    originalFilename: path.basename(sourcePath),
  };
  const stagedSources = {
    findByRunId: jest.fn(async () => ({ ...source })),
    markMoved: jest.fn(async () => {
      source.status = 'moved';
    }),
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

  return { run: () => stage.run(context), source };
}

const gone = { code: 'ENOENT' };

/** The chat as the parsers will find it, wherever the unpack laid it out. */
async function chatInScratch(): Promise<string> {
  const entries = await readdir(scratchDir, { recursive: true });
  const chat = entries.find((entry) => path.basename(entry) === 'WhatsApp Chat with Alex.txt');

  if (chat == null) {
    throw new Error(`no chat in the run's folder: ${JSON.stringify(entries)}`);
  }

  return readFile(path.join(scratchDir, chat), 'utf8');
}

describe('trying an Unpack again after the upload was expanded', () => {
  itOnUnix('carries on from what the first attempt expanded', async () => {
    const archive = await stageUpload('whatsapp-export.zip');
    const { run, source } = stageFor(archive);

    unpackModule.unpackArchives.mockRejectedValueOnce(new Error('the folder is not safe to read'));

    await expect(run()).rejects.toThrow('the folder is not safe to read');

    // The state the retry meets: the claim moved, the archive expanded and gone.
    expect(source.status).toBe('moved');
    await expect(lstat(path.join(scratchDir, 'whatsapp-export.zip'))).rejects.toMatchObject(gone);

    const outcome = await run();

    await expect(chatInScratch()).resolves.toContain('Alex: hi');
    expect(outcome.detail).toMatchObject({ resumedFromExpanded: true, filename: 'whatsapp-export.zip' });
    expect(unpackModule.unpackArchives).toHaveBeenCalledTimes(2);
  });

  it('says to import the export again when nothing it expanded is left', async () => {
    const { run } = stageFor(path.join(uploads, 'drop-1', 'whatsapp-export.zip'), 'moved');

    const failure = run();

    await expect(failure).rejects.toThrow(/Import the export again/);
    await expect(failure).rejects.not.toThrow(/rename/);
  });

  it('says the files are still on this computer when the move at start left them in the old folder', async () => {
    // The Windows desktop: the first attempt ran on an earlier version, whose
    // scratch was the import folder on C:, and the move had no room for it.
    const old = await realpath(await tempDir('ci-unpack-previous-'));
    const leftBehind = path.join(old, 'scratch', 'account-a', 'run-1', 'whatsapp-export');
    const saved = config.import.previousWorkDir;

    await mkdir(leftBehind, { recursive: true });
    (config.import as { previousWorkDir: string }).previousWorkDir = old;

    try {
      const { run } = stageFor(path.join(uploads, 'drop-1', 'whatsapp-export.zip'), 'moved');
      const failure = run();

      await expect(failure).rejects.toThrow(/still in the app's import folder on this computer/);
      await expect(failure).rejects.toThrow(/Free up disk space, restart the app and try again/);
      await expect(failure).rejects.not.toThrow(/Import the export again/);
    } finally {
      (config.import as { previousWorkDir: string }).previousWorkDir = saved;
    }

    expect((await lstat(leftBehind)).isDirectory()).toBe(true);
  });

  itOnUnix('still takes the archive on a first attempt', async () => {
    const archive = await stageUpload('whatsapp-export.zip');
    const { run } = stageFor(archive);

    const outcome = await run();

    await expect(chatInScratch()).resolves.toContain('Alex: hi');
    expect(outcome.detail).not.toHaveProperty('resumedFromExpanded');
  });
});
