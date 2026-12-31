import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ConflictException } from '@nestjs/common';

import config from '@ci/configuration';

import { ImportRetentionService } from '../ImportRetentionService';
import { ImportScratchService } from '../ImportScratchService';

/**
 * The folder a finished run keeps for files it could not store or unpack.
 *
 * It can hold the only copy of a photo, so nothing deletes it on its own, and
 * so its owner has to be able to. What is pinned here is the folder: reported
 * only while there is something in it, deleted only for its owner, and never
 * while a stage still needs it. The rows are asserted against real Postgres in
 * `__tests__/importRetention.integration.spec.ts`.
 */

const RUN = { id: 'run-1', userId: 'user-a' };

const logger = () => ({ setContext: jest.fn(), log: jest.fn(), warn: jest.fn() }) as never;

let root: string;
let saved: { scratchDir: string; previousWorkDir: string };

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ci-kept-')));
  saved = { scratchDir: config.import.scratchDir, previousWorkDir: config.import.previousWorkDir };
  Object.assign(config.import, { scratchDir: root, previousWorkDir: '' });
});

afterEach(async () => {
  Object.assign(config.import, saved);
  await rm(root, { recursive: true, force: true });
});

function makeService(
  database: { owned?: boolean; quiet?: boolean; parsed?: boolean; items?: number; archives?: number } = {},
): { service: ImportRetentionService; dir: string } {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('FOR UPDATE')) {
      return (database.owned ?? true) ? [{ id: RUN.id }] : [];
    }

    return sql.includes('AS quiet')
      ? [{ quiet: database.quiet ?? true, parsed: database.parsed ?? true }]
      : [{ items: database.items ?? 0, archives: database.archives ?? 0 }];
  });
  const dataSource = {
    query,
    transaction: async (work: (manager: { query: typeof query }) => Promise<unknown>) => work({ query }),
  };
  const scratch = new ImportScratchService(logger());

  return {
    service: new ImportRetentionService(dataSource as never, scratch, logger()),
    dir: scratch.dirFor(RUN.userId, RUN.id),
  };
}

async function keepPhoto(dir: string): Promise<void> {
  await mkdir(path.join(dir, 'Photos'), { recursive: true });
  await writeFile(path.join(dir, 'Photos', 'beach.jpg'), 'jpeg');
}

const exists = (target: string) =>
  stat(target).then(
    () => true,
    () => false,
  );

describe('ImportRetentionService.keptFiles', () => {
  it('counts the items that still have a file to store', async () => {
    const { service, dir } = makeService({ items: 2 });

    await keepPhoto(dir);

    expect(await service.keptFiles(RUN)).toEqual({ items: 2, archives: 0 });
  });

  it('counts the archives that did not come out whole', async () => {
    const { service, dir } = makeService({ archives: 1 });

    await keepPhoto(dir);

    expect(await service.keptFiles(RUN)).toEqual({ items: 0, archives: 1 });
  });

  it('is null once the folder is gone or empty, whatever the rows say', async () => {
    // What the released version left behind: rows marked as failed whose folder
    // it deleted. There is nothing to try again and nothing to delete.
    const { service, dir } = makeService({ items: 2 });

    expect(await service.keptFiles(RUN)).toBeNull();

    await mkdir(dir, { recursive: true });
    expect(await service.keptFiles(RUN)).toBeNull();
  });

  it('is null for a folder that was kept for another reason', async () => {
    const { service, dir } = makeService({ items: 0 });

    await keepPhoto(dir);

    expect(await service.keptFiles(RUN)).toBeNull();
  });
});

describe('ImportRetentionService.deleteKeptFiles', () => {
  it('deletes the folder of a finished run', async () => {
    const { service, dir } = makeService();

    await keepPhoto(dir);

    expect(await service.deleteKeptFiles({ userId: RUN.userId }, RUN.id)).toBe(true);
    expect(await exists(dir)).toBe(false);
    // Asked twice, it says that there was nothing left.
    expect(await service.deleteKeptFiles({ userId: RUN.userId }, RUN.id)).toBe(false);
  });

  it.each([
    ['a stage is working in it', { quiet: false }],
    ['the import did not finish reading it', { parsed: false }],
  ])('refuses while %s', async (_case, database) => {
    const { service, dir } = makeService(database);

    await keepPhoto(dir);

    await expect(service.deleteKeptFiles({ userId: RUN.userId }, RUN.id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(await exists(path.join(dir, 'Photos', 'beach.jpg'))).toBe(true);
  });

  it('touches nothing for a run that is not the caller’s', async () => {
    const { service, dir } = makeService({ owned: false });

    await keepPhoto(dir);

    expect(await service.deleteKeptFiles({ userId: RUN.userId }, RUN.id)).toBeNull();
    expect(await exists(dir)).toBe(true);
  });
});
