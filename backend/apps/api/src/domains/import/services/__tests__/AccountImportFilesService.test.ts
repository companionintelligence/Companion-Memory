import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import config from '@ci/configuration';
import { ACCOUNT_GRANT_REVOKER, AccountPurgeService, PURGE_IMPORT_FILES } from '@ci/domains/user';

import { AccountImportFilesService } from '../AccountImportFilesService';

/**
 * Deleting an account removes its rows and its stored files, and used to leave
 * what its imports had unpacked and what lay in its inbox: folders on disk that
 * are in no table and in no bucket. These run on real folders.
 */

const GONE = '11111111-1111-4111-8111-111111111111';
const KEPT = '22222222-2222-4222-8222-222222222222';
const UNKNOWN = '33333333-3333-4333-8333-333333333333';

const quiet = () => ({ setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() });

let root: string;
let saved: { scratchDir: string; inboxDir: string; previousWorkDir: string };

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ci-account-files-')));
  const { scratchDir, inboxDir, previousWorkDir } = config.import;
  saved = { scratchDir, inboxDir, previousWorkDir };
  Object.assign(config.import, {
    scratchDir: path.join(root, 'scratch'),
    inboxDir: path.join(root, 'inbox'),
    previousWorkDir: '',
  });
});

afterEach(async () => {
  Object.assign(config.import, saved);
  await rm(root, { recursive: true, force: true });
});

/** Give an account a run that failed after it had unpacked, and an archive in its inbox. */
async function fill(userId: string, scratch = 'scratch'): Promise<void> {
  const mail = path.join(root, scratch, userId, 'run-1', 'Takeout', 'Mail');
  const drop = path.join(root, 'inbox', userId, 'google-takeout');

  await mkdir(mail, { recursive: true });
  await writeFile(path.join(mail, 'All mail.mbox'), 'mail');
  await mkdir(drop, { recursive: true });
  await writeFile(path.join(drop, 'takeout-002.zip'), 'archive');
}

/** The accounts that still have a folder, by where it is. */
async function accountsIn(...folders: string[]): Promise<Record<string, string[]>> {
  const entries = await Promise.all(
    folders.map(async (folder) => [folder, (await readdir(path.join(root, folder))).sort()] as const),
  );

  return Object.fromEntries(entries);
}

/** The service over a database whose purge record names `purged`. */
function service(purged: string[] = []) {
  const query = jest.fn(async (_sql: string, [ids]: [string[]]) =>
    purged.filter((id) => ids.includes(id)).map((id) => ({ id })),
  );
  const logger = quiet();

  return { files: new AccountImportFilesService({ query } as never, logger as never), query, logger };
}

describe('purging an account', () => {
  /** What the purge deletes of the account, in order: rows by table, and folders. */
  let deleted: string[];

  beforeEach(() => {
    deleted = [];
  });

  /** The real purge, in a database where the account has notes and its own row. */
  function purgeWith(files: AccountImportFilesService): AccountPurgeService {
    const query = jest.fn(async (sql: string) => {
      const table = /DELETE FROM "ci"\."(\w+)"/.exec(sql)?.[1];

      if (table) {
        deleted.push(table);

        return [{ count: 1 }];
      }

      if (sql.includes('pg_try_advisory_lock')) {
        return [{ locked: true }];
      }

      // The catalog: one table has a foreign key to the account.
      if (/confrelid = \$1::regclass\s+AND cardinality/.test(sql)) {
        return [
          {
            constraint_name: 'notes_user',
            schema: 'ci',
            table: 'notes',
            column: 'user_id',
            delete_action: 'a',
          },
        ];
      }

      if (sql.includes('IS NOT NULL) AS present')) {
        return [{ present: false }];
      }

      return sql.includes('FROM completed') ? [{ count: 1 }] : [];
    });
    const nothing = async () => undefined;
    const runner = {
      connect: nothing,
      release: nothing,
      startTransaction: nothing,
      commitTransaction: nothing,
      query,
    };
    const deleteFilesOf = files.deleteFilesOf.bind(files);
    jest.spyOn(files, 'deleteFilesOf').mockImplementation(async (userId) => {
      await deleteFilesOf(userId);
      deleted.push('folders');
    });
    const tokens: Record<string, unknown> = {
      [ACCOUNT_GRANT_REVOKER]: { revokePendingGrants: async () => [] },
      [PURGE_IMPORT_FILES]: files,
    };

    return new AccountPurgeService(
      { createQueryRunner: () => runner, query } as never,
      quiet() as never,
      undefined,
      { get: (token: string) => tokens[token] } as never,
    );
  }

  it('deletes its unpacked imports and its inbox, and no other account’s', async () => {
    await fill(GONE);
    await fill(KEPT);

    const outcome = await purgeWith(service().files).purgeAccount(GONE, new Date(), new Date());

    expect(outcome).toMatchObject({ status: 'purged' });
    expect(await accountsIn('scratch', 'inbox')).toEqual({ scratch: [KEPT], inbox: [KEPT] });
    expect(deleted).toEqual(['notes', 'folders', 'users']);
  });

  it('keeps the account, and tries again, when a folder cannot be deleted', async () => {
    const { files } = service();
    const purge = purgeWith(files);
    jest.mocked(files.deleteFilesOf).mockRejectedValueOnce(new Error('EACCES: permission denied'));
    await fill(GONE);

    const first = await purge.purgeAccount(GONE, new Date(), new Date());

    expect(first).toMatchObject({ status: 'failed', error: 'EACCES: permission denied' });
    expect(deleted).toEqual(['notes']);

    const second = await purge.purgeAccount(GONE, new Date(), new Date());

    expect(second).toMatchObject({ status: 'purged' });
    expect(await accountsIn('scratch', 'inbox')).toEqual({ scratch: [], inbox: [] });
    expect(deleted).toEqual(['notes', 'notes', 'folders', 'users']);
  });
});

describe('deleteFilesOf', () => {
  it('reaches the folder an earlier version of the Windows desktop left', async () => {
    Object.assign(config.import, { previousWorkDir: path.join(root, 'import-work') });
    await fill(GONE, 'import-work/scratch');
    await fill(KEPT, 'import-work/scratch');

    await service().files.deleteFilesOf(GONE);

    expect(await accountsIn('import-work/scratch')).toEqual({ 'import-work/scratch': [KEPT] });
  });

  it('has nothing to do for an account that never imported', async () => {
    await expect(service().files.deleteFilesOf(GONE)).resolves.toBeUndefined();
  });

  it('removes a link in the inbox and not what it points to', async () => {
    const elsewhere = path.join(root, 'my archives');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, 'takeout.zip'), 'archive');
    await fill(GONE);
    await symlink(elsewhere, path.join(root, 'inbox', GONE, 'linked'), 'junction');

    await service().files.deleteFilesOf(GONE);

    expect(await accountsIn('inbox', 'my archives')).toEqual({ inbox: [], 'my archives': ['takeout.zip'] });
  });

  it.each(['', '.', '..', '../inbox', 'someone'])('refuses %j, which is not an account id', async (id) => {
    await fill(KEPT);

    await expect(service().files.deleteFilesOf(id)).rejects.toThrow('Not an account id');

    expect(await accountsIn('scratch', 'inbox')).toEqual({ scratch: [KEPT], inbox: [KEPT] });
  });
});

describe('sweepPurgedAccounts', () => {
  it('deletes what an earlier purge left, and keeps the folders of live and of unknown accounts', async () => {
    await Promise.all([GONE, KEPT, UNKNOWN].map((id) => fill(id)));
    await mkdir(path.join(root, 'inbox', 'notes'));

    // Only GONE has a purge on record, with its account row gone.
    expect(await service([GONE]).files.sweepPurgedAccounts()).toBe(1);

    expect(await accountsIn('scratch', 'inbox')).toEqual({
      scratch: [KEPT, UNKNOWN],
      inbox: [KEPT, UNKNOWN, 'notes'],
    });
  });

  it('asks the database nothing when there is no folder', async () => {
    const { files, query } = service([GONE]);

    expect(await files.sweepPurgedAccounts()).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('goes on to the next account when one folder cannot be deleted', async () => {
    await Promise.all([GONE, UNKNOWN].map((id) => fill(id)));
    const { files, logger } = service([GONE, UNKNOWN]);
    const deleteFilesOf = files.deleteFilesOf.bind(files);
    jest
      .spyOn(files, 'deleteFilesOf')
      .mockImplementation(async (id) =>
        id === GONE ? Promise.reject(new Error('EACCES: permission denied')) : deleteFilesOf(id),
      );

    expect(await files.sweepPurgedAccounts()).toBe(1);

    expect(await accountsIn('scratch')).toEqual({ scratch: [GONE] });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('will retry next sweep'),
      expect.objectContaining({ userId: GONE }),
    );
  });
});
