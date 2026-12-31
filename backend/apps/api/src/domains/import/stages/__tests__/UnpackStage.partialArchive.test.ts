import { mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import config from '@ci/configuration';

import { tempDirsRemovedAfterEach } from '../../__tests__/support/tempDirs';
import { buildZip } from '../../archive/__tests__/zipFixtures';
import { UnpackStage } from '../UnpackStage';

/**
 * The imported archive itself, when not all of it comes out. It was moved here from the inbox,
 * so it is the only copy of what stayed inside.
 *
 * Only an archive that streams through the system `unzip` can come out in part, which takes 1 GB.
 * The limit is lowered here, so that a small zip goes the same way.
 */
jest.mock('../../archive/extract', () => {
  const actual = jest.requireActual('../../archive/extract');

  return {
    ...actual,
    extractUploadedArchive: (file: string, limits: object) =>
      actual.extractUploadedArchive(file, { ...limits, largeArchiveThreshold: 1 }),
  };
});

jest.mock('../../storage/databaseSpace', () => ({
  ...jest.requireActual('../../storage/databaseSpace'),
  readDatabaseSpace: jest.fn(async () => ({ databaseBytes: 0, freeBytes: null, dataDir: '' })),
}));

jest.mock('../../sources/sealTree', () => ({
  ...jest.requireActual('../../sources/sealTree'),
  lockUnit: jest.fn(async () => async () => undefined),
  sealTree: jest.fn(async () => ({ links: 0 })),
}));

const { make: tempDir } = tempDirsRemovedAfterEach();

let previous: string;
let inbox: string;
let scratchDir: string;

beforeEach(async () => {
  const root = await realpath(await tempDir('ci-review-top-'));

  previous = config.import.inboxDir;
  (config.import as { inboxDir: string }).inboxDir = path.join(root, 'inbox');
  inbox = path.join(root, 'inbox', 'account-a');
  scratchDir = path.join(root, 'scratch', 'account-a', 'run-1');
  await mkdir(inbox, { recursive: true });
  await mkdir(scratchDir, { recursive: true });
});

afterEach(() => {
  (config.import as { inboxDir: string }).inboxDir = previous;
});

async function everyFile(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });

  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
}

it('keeps the imported archive when only part of it came out', async () => {
  const unit = path.join(inbox, 'export.zip');

  await writeFile(
    unit,
    buildZip([
      { name: 'open.txt', contents: 'open' },
      { name: 'locked.jpg', contents: 'the only copy of a photo', locked: true },
    ]),
  );

  const stagedSources = {
    findByRunId: jest.fn(async () => ({
      id: 'source-1',
      sourcePath: unit,
      origin: 'inbox',
      status: 'claimed',
      sizeBytes: null,
      originalFilename: 'export.zip',
    })),
    markMoved: jest.fn(async () => undefined),
    reclaimMovedUploadDir: jest.fn(async () => undefined),
  };
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const stage = new UnpackStage({ query: jest.fn() } as never, stagedSources as never, logger as never);

  const outcome = await stage.run({
    runId: 'run-1',
    userId: 'account-a',
    stageId: 'stage-1',
    scratchDir,
    progress: jest.fn(async () => undefined),
  });

  expect(outcome.partial).toBe(true);
  expect(outcome.detail?.rejected).toEqual([
    { archive: 'export.zip', reason: expect.stringContaining('may have a password') },
  ]);
  expect(await everyFile(scratchDir)).toEqual([
    '.rejected/export.zip',
    '.rejected/export.zip.txt',
    'export/open.txt',
  ]);
});
