import { mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import config from '@ci/configuration';

import { tempDirsRemovedAfterEach } from '../../__tests__/support/tempDirs';
import { buildZip } from '../../archive/__tests__/zipFixtures';
import { UnpackStage } from '../UnpackStage';

/**
 * A zip inside an export that does not come out whole, a password for one.
 *
 * It was deleted like the others and named only in the debug log, so the import
 * said it had worked. The export was moved here from the inbox, which made that
 * zip the only copy.
 */

jest.mock('../../storage/databaseSpace', () => ({
  ...jest.requireActual('../../storage/databaseSpace'),
  readDatabaseSpace: jest.fn(async () => ({ databaseBytes: 0, freeBytes: null, dataDir: '' })),
}));

// Who may write in a unit is `UnpackStage.links.test.ts`'s subject.
jest.mock('../../sources/sealTree', () => ({
  ...jest.requireActual('../../sources/sealTree'),
  lockUnit: jest.fn(async () => async () => undefined),
  sealTree: jest.fn(async () => ({ links: 0 })),
}));

const { make: tempDir } = tempDirsRemovedAfterEach();

let previous: string;
let unit: string;
let scratchDir: string;

beforeEach(async () => {
  const root = await realpath(await tempDir('ci-unpack-nested-'));

  previous = config.import.inboxDir;
  (config.import as { inboxDir: string }).inboxDir = path.join(root, 'inbox');
  unit = path.join(root, 'inbox', 'account-a', 'Documents');
  scratchDir = path.join(root, 'scratch', 'account-a', 'run-1');
  await mkdir(unit, { recursive: true });
  await mkdir(scratchDir, { recursive: true });
});

afterEach(() => {
  (config.import as { inboxDir: string }).inboxDir = previous;
});

it('keeps a zip that needs a password, and says the import is partial and why', async () => {
  await writeFile(path.join(unit, 'notes.txt'), 'notes');
  await writeFile(
    path.join(unit, 'taxes.zip'),
    buildZip([{ name: '2024.pdf', contents: 'a tax return', locked: true }]),
  );

  const stagedSources = {
    findByRunId: jest.fn(async () => ({
      id: 'source-1',
      sourcePath: unit,
      origin: 'inbox',
      status: 'claimed',
      sizeBytes: null,
      originalFilename: 'Documents',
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
  expect(outcome.detail).toMatchObject({
    rejected: [{ archive: 'taxes.zip', reason: expect.stringContaining('It may have a password') }],
  });
  expect((await readdir(path.join(scratchDir, 'Documents'))).sort()).toEqual(['notes.txt', 'taxes.zip']);
});
