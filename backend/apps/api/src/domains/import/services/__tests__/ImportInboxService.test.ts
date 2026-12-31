import { chmod, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import config from '@ci/configuration';

import { tempDirsRemovedAfterEach } from '../../__tests__/support/tempDirs';
import { itOnUnix } from '../../__tests__/support/unixOnly';
import { acquireLocalUnit } from '../../sources/localAcquire';
import { ImportInboxService, MAX_INBOX_BATCH_UNITS, SCAN_RECOGNITION_TIMING } from '../ImportInboxService';

/**
 * The inbox walk and the batch starter.
 *
 * Recognition is mocked: which importer claims which tree is the parsers'
 * business (covered where the parsers are tested); what is under test here is
 * the UNIT algebra — a recognized directory is ONE unit, an unrecognized one
 * is organization to recurse into, symlinks are never followed, and caps
 * truncate rather than error.
 */

jest.mock('../../datasources/registry', () => ({
  dataSourcesRecognize: jest.fn(async () => []),
  allDataSources: jest.fn(() => [{ name: 'reddit', title: 'Reddit' }]),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { dataSourcesRecognize } = require('../../datasources/registry') as {
  dataSourcesRecognize: jest.Mock;
};

/** Answer `confidence` for any path whose basename is in `names`. */
function recognizeByName(names: Record<string, number>): void {
  dataSourcesRecognize.mockImplementation(async (_ctx: unknown, entry: { filename: string }) => {
    const confidence = names[entry.filename];

    if (confidence == null) {
      return [];
    }

    return [
      {
        data_source: { name: 'mock_source', title: 'Mock Source' },
        recognition: { confidence },
      },
    ];
  });
}

const stubLogger = () =>
  ({ setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), debug: jest.fn() }) as never;

const ctx = { userId: '00000000-0000-0000-0000-000000000001' };

/** The one account these tests act as. Its inbox folder is keyed on the id. */
const USER_EMAIL = 'tester@example.com';
const USER_FOLDER = ctx.userId;

/** Keep the large-directory fixture from spending its timeout on serial I/O. */
async function writeFilesInBatches(files: readonly string[], batchSize = 128): Promise<void> {
  for (let offset = 0; offset < files.length; offset += batchSize) {
    await Promise.all(files.slice(offset, offset + batchSize).map((file) => writeFile(file, 'x')));
  }
}

function build(overrides?: {
  startRun?: jest.Mock;
  findActiveByPaths?: jest.Mock;
  rebaseInboxClaims?: jest.Mock;
  accounts?: Array<{ id: string; email: string }>;
}) {
  const startRun = overrides?.startRun ?? jest.fn(async () => ({ run: { id: 'run-1', label: 'x' } }));
  const findActiveByPaths = overrides?.findActiveByPaths ?? jest.fn(async () => []);
  const rebaseInboxClaims = overrides?.rebaseInboxClaims ?? jest.fn(async () => 0);
  const accounts = overrides?.accounts ?? [{ id: ctx.userId, email: USER_EMAIL }];
  const users = {
    findById: jest.fn(async () => accounts.find((a) => a.id === ctx.userId) ?? accounts[0]),
    findAll: jest.fn(async () => accounts),
  };
  const logger = stubLogger();
  const service = new ImportInboxService(
    { startRun } as never,
    { findActiveByPaths, rebaseInboxClaims } as never,
    users as never,
    logger,
  );

  return { service, startRun, findActiveByPaths, rebaseInboxClaims, users, logger };
}

/**
 * Tests address the CALLER's subtree — the directory the service scopes every
 * scan and batch to — so `withInbox` takes that subtree and points the config
 * at its PARENT, the shared root the service derives the subtree from.
 */
async function withInbox<T>(userDir: string, run: () => Promise<T>): Promise<T> {
  const previous = config.import.inboxDir;

  (config.import as { inboxDir: string }).inboxDir = path.dirname(userDir);

  try {
    return await run();
  } finally {
    (config.import as { inboxDir: string }).inboxDir = previous;
  }
}

// Two minutes for the cleanup, not jest's 5-second default: the large-directory case writes 25,000
// files. On a slow or busy disk removing them can take longer than that.
const { make: tempDir, removeAfterTest } = tempDirsRemovedAfterEach(120_000);

/** A fresh shared root with the caller's subtree already in it. */
async function freshInbox(): Promise<string> {
  const root = await tempDir('ci-inbox-scan-');
  const dir = path.join(root, USER_FOLDER);

  await mkdir(dir);

  return dir;
}

/**
 * Where a run's claim on an inbox unit is RECORDED — the RESOLVED path, since
 * every inbox surface reaches the bytes through a resolver that realpaths
 * before it checks containment. A fixture that spells the claim any other way
 * describes a row the importer never writes.
 */
async function claimedPath(inbox: string, unit: string): Promise<string> {
  return path.join(await realpath(inbox), unit);
}

beforeEach(() => {
  dataSourcesRecognize.mockReset();
  dataSourcesRecognize.mockImplementation(async () => []);
});

describe('ImportInboxService.scan', () => {
  it('reports unavailable when the inbox cannot be read, empty when it merely is', async () => {
    const inbox = await freshInbox();
    const { service } = build();

    await withInbox(path.join(inbox, 'not-creatable-\0', USER_FOLDER), async () => {
      const scan = await service.scan(ctx);

      expect(scan.available).toBe(false);
      expect(scan.units).toEqual([]);
    });

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan).toMatchObject({ available: true, units: [], truncated: false });
    });
  });

  it('names the folder as the host sees it when the operator says where the mount is', async () => {
    // The API runs in a container; the person dropping files does not. The
    // scan keeps `inboxDir` (what the resolvers use) and adds the host-side
    // spelling for the UI/CLI to show — the same per-user folder, re-rooted.
    const inbox = await freshInbox();
    const { service } = build();
    const previous = config.import.inboxHostDir;

    (config.import as { inboxHostDir: string }).inboxHostDir = '/srv/companion/import-work/inbox';

    try {
      await withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.inboxDir).toBe(inbox);
        expect(scan.displayDir).toBe(`/srv/companion/import-work/inbox/${USER_FOLDER}`);
      });

      // Reported on the unavailable branch too: "not readable" is exactly when
      // someone will go looking for the folder.
      await withInbox(path.join(inbox, 'not-creatable-\0', USER_FOLDER), async () => {
        const scan = await service.scan(ctx);

        expect(scan.available).toBe(false);
        expect(scan.displayDir).toBe(`/srv/companion/import-work/inbox/${USER_FOLDER}`);
      });
    } finally {
      (config.import as { inboxHostDir: string }).inboxHostDir = previous;
    }

    // Without one, the display IS the server path — bare metal has no mount to translate.
    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.displayDir).toBe(scan.inboxDir);
    });
  });

  itOnUnix('creates a missing user subtree world-writable with the sticky bit, like /tmp', async () => {
    // The api container runs as root: without the chmod the folder lands on
    // the host root-owned 755 and the desktop user cannot move archives in —
    // which is the entire point of the folder.
    const parent = await tempDir('ci-inbox-scan-');
    const inbox = path.join(parent, USER_FOLDER);
    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.available).toBe(true);
    });

    expect((await stat(inbox)).mode & 0o7777).toBe(0o1777);
  });

  itOnUnix('leaves an existing inbox mode alone — a tightened operator mode stays tightened', async () => {
    const inbox = await freshInbox();

    await chmod(inbox, 0o750);

    const { service } = build();

    await withInbox(inbox, async () => {
      await service.scan(ctx);
    });

    expect((await stat(inbox)).mode & 0o7777).toBe(0o750);
  });

  it('lists top-level entries as the units: root files individually, folders whole', async () => {
    const inbox = await freshInbox();

    await writeFile(path.join(inbox, 'contacts.vcf'), 'BEGIN:VCARD');
    await mkdir(path.join(inbox, 'phone', 'old'), { recursive: true });
    await writeFile(path.join(inbox, 'phone', 'old', 'sms.xml'), '<smses/>');
    await writeFile(path.join(inbox, '.DS_Store'), 'junk');
    await writeFile(path.join(inbox, '.hidden'), 'junk');

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      // The folder the user dropped is the unit — never a bare inner file.
      expect(scan.units.map((unit) => unit.path)).toEqual(['contacts.vcf', 'phone']);
      expect(scan.units[0]).toMatchObject({ kind: 'file', fileCount: 1 });
      expect(scan.units[1]).toMatchObject({ kind: 'directory', fileCount: 1 });
    });
  });

  it('reports a content-bearing folder as ONE unit, whole subtree, with its chips', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'takeout', 'Mail'), { recursive: true });
    await writeFile(path.join(inbox, 'takeout', 'Mail', 'a.mbox'), 'aaaa');
    await writeFile(path.join(inbox, 'takeout', 'Mail', 'b.mbox'), 'bb');

    recognizeByName({ takeout: 0.9 });

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units).toHaveLength(1);
      expect(scan.units[0]).toMatchObject({
        path: 'takeout',
        kind: 'directory',
        fileCount: 2,
        sizeBytes: 6,
      });
      expect(scan.units[0].recognized[0]).toMatchObject({ dataSource: 'mock_source' });
    });
  });

  it('reports a folder nothing recognizes as a unit all the same — location decides', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'stuff'), { recursive: true });
    await writeFile(path.join(inbox, 'stuff', 'export.zip'), 'zip');

    recognizeByName({ stuff: 0.2 });

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      // What sits at the top level is what the user meant to import;
      // recognition only paints chips, it no longer decides unit boundaries.
      expect(scan.units.map((unit) => unit.path)).toEqual(['stuff']);
      expect(scan.units[0].kind).toBe('directory');
    });
  });

  it('lists an Apple Photos library kept under apple/photos, where its originals sit deep', async () => {
    const inbox = await freshInbox();
    // The wizard's own layout: the originals are five folders below `apple`.
    const bucket = path.join(inbox, 'apple', 'photos', 'Photos Library.photoslibrary', 'originals', '0');

    await mkdir(bucket, { recursive: true });
    await writeFile(path.join(bucket, 'IMG_0001.heic'), 'x');

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units.map((unit) => unit.path)).toEqual(['apple']);
      expect(scan.units[0]).toMatchObject({ kind: 'directory', fileCount: 1 });
    });
  });

  it('lists a folder however deep its files sit, and still hides a deep tree with none', async () => {
    const inbox = await freshInbox();
    const levels = Array.from({ length: 12 }, (_, index) => `level-${index}`);

    await mkdir(path.join(inbox, 'deep', ...levels), { recursive: true });
    await writeFile(path.join(inbox, 'deep', ...levels, 'file.txt'), 'x');
    await mkdir(path.join(inbox, 'scaffold', ...levels), { recursive: true });

    const { service } = build();

    await withInbox(inbox, async () => {
      expect((await service.scan(ctx)).units.map((unit) => unit.path)).toEqual(['deep']);
    });
  });

  it('offers a folder too big to finish probing, rather than walking all of it', async () => {
    const inbox = await freshInbox();
    // More folders than the probe's entry budget, below where a depth limit
    // would have stopped, and no file anywhere: a probe that walked the whole
    // tree would answer "empty" and hide it.
    const wide = path.join(inbox, 'wide', 'a', 'b', 'c', 'd', 'e');

    await mkdir(wide, { recursive: true });
    for (let offset = 0; offset < 5_100; offset += 128) {
      await Promise.all(
        Array.from({ length: Math.min(128, 5_100 - offset) }, (_, index) =>
          mkdir(path.join(wide, `d${offset + index}`)),
        ),
      );
    }

    const { service } = build();

    await withInbox(inbox, async () => {
      expect((await service.scan(ctx)).units.map((unit) => unit.path)).toEqual(['wide']);
    });
  }, 120_000);

  itOnUnix('never follows symlinks, and counts what it skipped', async () => {
    const inbox = await freshInbox();
    const outside = await tempDir('ci-outside-');

    await writeFile(path.join(outside, 'secret.zip'), 'secret');
    await symlink(path.join(outside, 'secret.zip'), path.join(inbox, 'link.zip'));
    await symlink(outside, path.join(inbox, 'linkdir'));
    await writeFile(path.join(inbox, 'real.zip'), 'real');

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units.map((unit) => unit.path)).toEqual(['real.zip']);
      expect(scan.skippedSymlinks).toBe(2);
    });
  });

  it('marks units an unfinished run already claims', async () => {
    const inbox = await freshInbox();
    const file = await claimedPath(inbox, 'export.zip');

    await writeFile(file, 'bytes');

    const { service } = build({
      findActiveByPaths: jest.fn(async () => [{ sourcePath: file, runId: 'run-9', userId: ctx.userId }]),
    });

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units[0]).toMatchObject({ activeRunId: 'run-9', claimed: true });
    });
  });

  itOnUnix('matches those claims through a SYMLINKED inbox path, where the two disagree', async () => {
    // The claim half of the same namespace split the declaration test pins:
    // a run records the path the resolver produced — a realpath — so a lookup
    // spelled the configured way matches nothing once the inbox crosses a
    // symlink, and a unit another run is already importing reads as free.
    const real = await tempDir('ci-inbox-real-');
    const linkRoot = `${real}-link`;

    await symlink(real, linkRoot);
    removeAfterTest(linkRoot);
    await mkdir(path.join(real, USER_FOLDER), { recursive: true });
    await writeFile(path.join(real, USER_FOLDER, 'export.zip'), 'bytes');

    const claimed = path.join(await realpath(real), USER_FOLDER, 'export.zip');
    const { service, findActiveByPaths } = build({
      findActiveByPaths: jest.fn(async () => [{ sourcePath: claimed, runId: 'run-9', userId: ctx.userId }]),
    });

    // Point config at the LINK, so inboxDir and the recorded claim differ.
    await withInbox(path.join(linkRoot, USER_FOLDER), async () => {
      const scan = await service.scan(ctx);

      expect(scan.units[0]).toMatchObject({ activeRunId: 'run-9', claimed: true });
    });

    expect(findActiveByPaths).toHaveBeenCalledWith([claimed]);
  });

  /**
   * The inbox is ONE folder shared by every account on the appliance. Reporting
   * only the caller's own claims let two users start runs over the same
   * archive, and `UnpackStage` acquires BY RENAME — so the first run to reach
   * the move took the bytes into its own scratch tree and imported another
   * person's export into its own account, while the second found nothing where
   * its claim said there was something.
   */
  it('marks a unit another account is importing as claimed, without exposing their run', async () => {
    const inbox = await freshInbox();
    const file = await claimedPath(inbox, 'export.zip');

    await writeFile(file, 'bytes');

    const { service, findActiveByPaths } = build({
      findActiveByPaths: jest.fn(async () => [
        { sourcePath: file, runId: 'run-of-somebody-else', userId: 'ffffffff-0000-0000-0000-000000000009' },
      ]),
    });

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units[0].claimed).toBe(true);
      // Their run id is not this caller's to see: it would 404 on the run
      // route and disclose that the run exists on the way.
      expect(scan.units[0].activeRunId).toBeNull();
    });

    // The lookup itself must not be user-scoped, or the claim is invisible.
    expect(findActiveByPaths).toHaveBeenCalledWith([file]);
  });

  it('does not offer a unit another account is importing', async () => {
    const inbox = await freshInbox();
    const claimed = await claimedPath(inbox, 'claimed.zip');

    await writeFile(claimed, 'bytes');

    const { service, startRun } = build({
      findActiveByPaths: jest.fn(async () => [
        { sourcePath: claimed, runId: 'run-live', userId: 'ffffffff-0000-0000-0000-000000000009' },
      ]),
    });

    await withInbox(inbox, async () => {
      expect((await service.startBatch(ctx, { source: 'api' })).results).toEqual([]);
      expect(startRun).not.toHaveBeenCalled();
    });
  });

  it('truncates at the unit cap rather than erroring', async () => {
    const inbox = await freshInbox();

    // 501 files with a fixed-width suffix so lexicographic order is total.
    await writeFilesInBatches(
      Array.from({ length: 501 }, (_, index) => path.join(inbox, `f${String(index).padStart(4, '0')}.csv`)),
    );

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units).toHaveLength(500);
      expect(scan.truncated).toBe(true);
    });
  });

  it('sizing a huge unit does not strand the sources that sort after it', async () => {
    // The regression: `aggregate` used to spend the WALK's entry budget while
    // measuring a recognized directory, so one large export consumed discovery
    // for everything alphabetically after it. On the real corpus a 79,623-file
    // `google-takeout` meant instagram, linkedin, reddit, spotify, twitter,
    // uber and whatsapp never became units at all — the scan just reported
    // `truncated: true` and a caller could not tell what it had lost.
    const inbox = await freshInbox();

    // `big` sorts before `zzz` and holds more entries than the walk's budget.
    const big = path.join(inbox, 'big');
    await mkdir(big);
    await writeFilesInBatches(
      Array.from({ length: 25_000 }, (_, index) => path.join(big, `f${String(index).padStart(6, '0')}.txt`)),
    );

    await mkdir(path.join(inbox, 'zzz'));
    await writeFile(path.join(inbox, 'zzz', 'export.csv'), 'x');

    recognizeByName({ big: 1, zzz: 1 });

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);
      const names = scan.units.map((unit) => unit.path).sort();

      expect(names).toEqual(['big', 'zzz']);
      // `big` is fully measured (25,000 < MAX_UNIT_SIZING_ENTRIES), so nothing
      // here is approximate — the point is that measuring it cost `zzz` nothing.
      expect(scan.units.find((unit) => unit.path === 'big')?.fileCount).toBe(25_000);
      expect(scan.units.every((unit) => unit.sizeApproximate === false)).toBe(true);
    });
  }, 120_000);
});

/**
 * Run `body` with `target` stripped to `mode`, and give the permissions back
 * whatever happens, so the temp-folder cleanup can still reach inside. Callers
 * skip under root, which reads everything and so has nothing to observe.
 */
async function withMode<T>(target: string, mode: number, body: () => Promise<T>): Promise<T> {
  await chmod(target, mode);

  try {
    return await body();
  } finally {
    await chmod(target, 0o755);
  }
}

const runningAsRoot = process.getuid?.() === 0;

/** The reason a permission failure is reported with. */
const NO_PERMISSION = 'the server does not have permission to read it';

describe('what the server cannot read', () => {
  itOnUnix('reports a folder it cannot read instead of treating it as empty', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'locked'));
    await writeFile(path.join(inbox, 'locked', 'export.zip'), 'x');
    await writeFile(path.join(inbox, 'open.zip'), 'x');

    const { service } = build();

    await withMode(path.join(inbox, 'locked'), 0o000, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.units.map((unit) => unit.path)).toEqual(['open.zip']);
        expect(scan.unreadable).toEqual([{ path: 'locked', reason: NO_PERMISSION }]);
        expect(scan.unreadableTruncated).toBe(false);
        expect(scan.unmovable).toEqual([]);
      }),
    );
  });

  itOnUnix('names a folder deep inside one that holds nothing else', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();
    const library = path.join(inbox, 'apple', 'photos', 'Library.photoslibrary');

    await mkdir(path.join(library, 'originals'), { recursive: true });

    const { service } = build();

    await withMode(library, 0o000, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.units).toEqual([]);
        expect(scan.unreadable).toEqual([
          { path: 'apple/photos/Library.photoslibrary', reason: NO_PERMISSION },
        ]);
      }),
    );
  });

  itOnUnix('lists a folder it can only partly read, and says so on the unit', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'mix', 'open'), { recursive: true });
    await mkdir(path.join(inbox, 'mix', 'private'));
    await writeFile(path.join(inbox, 'mix', 'open', 'a.txt'), 'aa');
    await writeFile(path.join(inbox, 'mix', 'private', 'b.txt'), 'bbbb');
    await mkdir(path.join(inbox, 'whole'));
    await writeFile(path.join(inbox, 'whole', 'c.txt'), 'c');

    const { service } = build();

    await withMode(path.join(inbox, 'mix', 'private'), 0o000, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.units).toMatchObject([
          { path: 'mix', fileCount: 1, sizeBytes: 2, partlyUnreadable: true },
          { path: 'whole', fileCount: 1, partlyUnreadable: false },
        ]);
        expect(scan.unreadable).toEqual([{ path: 'mix/private', reason: NO_PERMISSION }]);
      }),
    );
  });

  itOnUnix('reports a folder it can list but not open, and does not offer it', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'half'));
    await writeFile(path.join(inbox, 'half', 'a.txt'), 'aa');

    const { service } = build();

    // Read without search: the names list, but nothing under them can be reached.
    await withMode(path.join(inbox, 'half'), 0o400, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.units).toEqual([]);
        expect(scan.unreadable).toEqual([{ path: 'half', reason: NO_PERMISSION }]);
      }),
    );
  });

  itOnUnix('reports the entries it cannot look at, instead of failing the whole scan', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await writeFile(path.join(inbox, 'loose.zip'), 'x');

    const { service } = build();

    await withMode(inbox, 0o400, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.available).toBe(true);
        expect(scan.units).toEqual([]);
        expect(scan.unreadable).toEqual([{ path: 'loose.zip', reason: NO_PERMISSION }]);
      }),
    );
  });

  it('says nothing about hidden and junk folders, which are never imported', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();
    const hidden = path.join(inbox, 'drive', '.Trashes');
    const junk = path.join(inbox, 'drive', '@eaDir');

    await mkdir(hidden, { recursive: true });
    await mkdir(junk);
    await writeFile(path.join(inbox, 'drive', 'a.txt'), 'a');

    const { service } = build();

    await withMode(hidden, 0o000, () =>
      withMode(junk, 0o000, () =>
        withInbox(inbox, async () => {
          const scan = await service.scan(ctx);

          expect(scan.units).toMatchObject([{ path: 'drive', partlyUnreadable: false }]);
          expect(scan.unreadable).toEqual([]);
        }),
      ),
    );
  });

  it('says nothing about a folder that went away while it was being scanned', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'consumed'));
    await writeFile(path.join(inbox, 'consumed', 'a.txt'), 'a');

    // A run takes a unit by renaming it away, between the listing and the read.
    const fsPromises = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
    const realReaddir = fsPromises.readdir;
    const spy = jest.spyOn(fsPromises, 'readdir').mockImplementation((async (
      target: Parameters<typeof realReaddir>[0],
      options: Parameters<typeof realReaddir>[1],
    ) => {
      if (String(target).endsWith(`${path.sep}consumed`)) {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }

      return realReaddir(target, options as never);
    }) as never);

    const { service } = build();

    try {
      await withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(spy).toHaveBeenCalledWith(path.join(inbox, 'consumed'), expect.anything());
        expect(scan.units).toEqual([]);
        expect(scan.unreadable).toEqual([]);
      });
    } finally {
      spy.mockRestore();
    }
  });

  itOnUnix('lists only so many, and says there are more', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();
    const folders = Array.from({ length: 55 }, (_, index) =>
      path.join(inbox, `locked-${String(index).padStart(2, '0')}`),
    );

    for (const folder of folders) {
      await mkdir(folder);
      await chmod(folder, 0o000);
    }

    const { service } = build();

    try {
      await withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.unreadable).toHaveLength(50);
        expect(scan.unreadableTruncated).toBe(true);
      });
    } finally {
      await Promise.all(folders.map((folder) => chmod(folder, 0o755)));
    }
  });
});

/** The reasons a unit the server cannot move is reported with. */
const NOT_WRITABLE = 'the server does not have permission to write to it';
const FOLDER_NOT_WRITABLE = 'the server does not have permission to write to the folder it is in';
const ANOTHER_OWNERS = 'it belongs to another user, and only its owner can move it out of that folder';

/** `mine/` the server can write, `theirs/` it can only read: a folder another owner copied in at 0755. */
async function inboxWithTheirs(): Promise<string> {
  const inbox = await freshInbox();

  await mkdir(path.join(inbox, 'mine'));
  await writeFile(path.join(inbox, 'mine', 'a.txt'), 'a');
  await mkdir(path.join(inbox, 'theirs'));
  await writeFile(path.join(inbox, 'theirs', 'b.txt'), 'bb');

  return inbox;
}

/** Take a unit the way the unpack stage does. */
async function acquire(inbox: string, unit: string, scratchDir: string) {
  return acquireLocalUnit({
    sourcePath: path.join(inbox, unit),
    scratchDir,
    sizeBytes: null,
    log: () => undefined,
  });
}

describe('what the server cannot move', () => {
  itOnUnix('offers nothing that unpack then fails to take out of the inbox', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await inboxWithTheirs();
    const scratchDir = await tempDir('ci-inbox-scratch-');
    const { service } = build();

    await withMode(path.join(inbox, 'theirs'), 0o555, () =>
      withInbox(inbox, async () => {
        const { units } = await service.scan(ctx);

        for (const unit of units) {
          await expect(acquire(inbox, unit.path, scratchDir)).resolves.toMatchObject({ method: 'rename' });
        }
      }),
    );
  });

  itOnUnix('names a folder it can read but not write, with why, instead of offering it', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await inboxWithTheirs();
    const { service } = build();

    await withMode(path.join(inbox, 'theirs'), 0o555, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.units.map((unit) => unit.path)).toEqual(['mine']);
        expect(scan.unmovable).toEqual([{ path: 'theirs', reason: NOT_WRITABLE }]);
        expect(scan.unreadable).toEqual([]);
      }),
    );
  });

  it('still offers a file it cannot write, because a move does not write to it', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();
    const scratchDir = await tempDir('ci-inbox-scratch-');

    await writeFile(path.join(inbox, 'loose.zip'), 'x');

    const { service } = build();

    await chmod(path.join(inbox, 'loose.zip'), 0o444);
    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units.map((unit) => unit.path)).toEqual(['loose.zip']);
      expect(scan.unmovable).toEqual([]);
      await expect(acquire(inbox, 'loose.zip', scratchDir)).resolves.toMatchObject({ method: 'rename' });
    });
  });

  itOnUnix('offers nothing while the folder the items are in cannot be written', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await writeFile(path.join(inbox, 'a.zip'), 'x');
    await mkdir(path.join(inbox, 'b'));
    await writeFile(path.join(inbox, 'b', 'c.txt'), 'c');

    const { service } = build();

    await withMode(inbox, 0o555, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.units).toEqual([]);
        expect(scan.unmovable).toEqual([
          { path: 'a.zip', reason: FOLDER_NOT_WRITABLE },
          { path: 'b', reason: FOLDER_NOT_WRITABLE },
        ]);
      }),
    );
  });

  itOnUnix('knows that in a sticky folder only the owner may move an entry', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await writeFile(path.join(inbox, 'a.zip'), 'x');

    const { service } = build();

    // The inbox's own mode. access(2) knows nothing of the sticky rule, so the owners are compared.
    await withMode(inbox, 0o1777, () =>
      withInbox(inbox, async () => {
        expect((await service.scan(ctx)).units.map((unit) => unit.path)).toEqual(['a.zip']);

        // Run as someone who owns neither the file nor the folder.
        const other = jest.spyOn(process, 'geteuid').mockReturnValue((process.getuid?.() ?? 0) + 1);

        try {
          const scan = await service.scan(ctx);

          expect(scan.units).toEqual([]);
          expect(scan.unmovable).toEqual([{ path: 'a.zip', reason: ANOTHER_OWNERS }]);
        } finally {
          other.mockRestore();
        }
      }),
    );
  });

  it('keeps listing a unit a run already holds', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await inboxWithTheirs();
    const claim = await claimedPath(inbox, 'theirs');
    const { service } = build({
      findActiveByPaths: jest.fn(async () => [{ sourcePath: claim, userId: ctx.userId, runId: 'run-7' }]),
    });

    // A run that failed to move it still holds it, and its page is where it is retried or discarded.
    await withMode(path.join(inbox, 'theirs'), 0o555, () =>
      withInbox(inbox, async () => {
        const scan = await service.scan(ctx);

        expect(scan.units).toMatchObject([
          { path: 'mine', claimed: false },
          { path: 'theirs', claimed: true, activeRunId: 'run-7' },
        ]);
        expect(scan.unmovable).toEqual([]);
      }),
    );
  });

  itOnUnix('refuses to start one by name, with why, and starts the rest', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await inboxWithTheirs();
    const { service, startRun } = build();

    await withMode(path.join(inbox, 'theirs'), 0o555, () =>
      withInbox(inbox, async () => {
        const batch = await service.startBatch(ctx, { units: ['theirs', 'mine'], source: 'api' });

        expect(batch.results).toEqual([
          { unit: 'theirs', error: `Cannot import this folder: ${NOT_WRITABLE}` },
          { unit: 'mine', runId: 'run-1', label: 'x' },
        ]);
        expect(startRun).toHaveBeenCalledTimes(1);
      }),
    );
  });

  itOnUnix('refuses a file in a folder it cannot write, by name', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'spotify'));
    await writeFile(path.join(inbox, 'spotify', 'export.zip'), 'x');

    const { service, startRun } = build();

    await withMode(path.join(inbox, 'spotify'), 0o555, () =>
      withInbox(inbox, async () => {
        const batch = await service.startBatch(ctx, { units: ['spotify/export.zip'], source: 'api' });

        expect(batch.results).toEqual([
          { unit: 'spotify/export.zip', error: `Cannot import this file: ${FOLDER_NOT_WRITABLE}` },
        ]);
        expect(startRun).not.toHaveBeenCalled();
      }),
    );
  });

  itOnUnix('leaves them out of an import of everything', async () => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await inboxWithTheirs();
    const { service, startRun } = build();

    await withMode(path.join(inbox, 'theirs'), 0o555, () =>
      withInbox(inbox, async () => {
        const batch = await service.startBatch(ctx, { source: 'api' });

        expect(batch.results.map((result) => result.unit)).toEqual(['mine']);
        expect(startRun).toHaveBeenCalledTimes(1);
      }),
    );
  });
});

describe('ImportInboxService.startBatch', () => {
  itOnUnix.each([
    ['cannot be listed', 0o000],
    ['lists but cannot be searched', 0o400],
  ])('refuses a folder that %s, rather than consuming it as an empty one', async (_case, mode) => {
    if (runningAsRoot) {
      return;
    }

    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'locked'));
    await writeFile(path.join(inbox, 'locked', 'export.zip'), 'x');

    const { service, startRun } = build();

    await withMode(path.join(inbox, 'locked'), mode, () =>
      withInbox(inbox, async () => {
        const batch = await service.startBatch(ctx, { units: ['locked'], source: 'api' });

        expect(batch.results).toEqual([{ unit: 'locked', error: expect.stringContaining(NO_PERMISSION) }]);
        expect(startRun).not.toHaveBeenCalled();
      }),
    );
  });

  it('still starts a folder whose file went away while it was being sized', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'moving'));
    await writeFile(path.join(inbox, 'moving', 'part.tmp'), 'x');

    const fsPromises = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
    const realLstat = fsPromises.lstat;
    const spy = jest.spyOn(fsPromises, 'lstat').mockImplementation((async (
      target: Parameters<typeof realLstat>[0],
    ) => {
      if (String(target).endsWith(`${path.sep}part.tmp`)) {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }

      return realLstat(target);
    }) as never);

    const { service, startRun } = build();

    try {
      await withInbox(inbox, async () => {
        const batch = await service.startBatch(ctx, { units: ['moving'], source: 'api' });

        expect(batch.results[0]).toMatchObject({ unit: 'moving', runId: 'run-1' });
        expect(startRun).toHaveBeenCalledTimes(1);
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('starts one run per unit and isolates per-unit failures', async () => {
    const inbox = await freshInbox();

    await writeFile(path.join(inbox, 'good.vcf'), 'BEGIN:VCARD');
    await writeFile(path.join(inbox, 'claimed.zip'), 'bytes');

    let calls = 0;
    const startRun = jest.fn(async (_ctx: unknown, input: { localSource: { path: string } }) => {
      calls += 1;

      if (input.localSource.path.endsWith('claimed.zip')) {
        throw new Error('claimed.zip is already being imported by another run');
      }

      return { run: { id: `run-${calls}`, label: path.basename(input.localSource.path) } };
    });

    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      const batch = await service.startBatch(ctx, {
        units: ['good.vcf', 'claimed.zip', 'missing.zip'],
        source: 'api',
      });

      expect(batch.results).toHaveLength(3);
      // Enqueue order is size-ascending now, so the run id is whichever slot
      // good.vcf drew — what matters is that it started.
      expect(batch.results[0].unit).toBe('good.vcf');
      expect(batch.results[0].runId).toEqual(expect.stringMatching(/^run-/));
      expect(batch.results[1].error).toContain('already being imported');
      // Missing files answer like out-of-bounds ones — fail-closed, isolated.
      expect(batch.results[2].error).toBeTruthy();
      expect(batch.results[2].runId).toBeUndefined();
    });
  });

  it('refuses a traversal escape per unit, touching nothing outside', async () => {
    const inbox = await freshInbox();

    const { service, startRun } = build();

    await withInbox(inbox, async () => {
      const batch = await service.startBatch(ctx, {
        units: ['../../../etc/passwd'],
        source: 'api',
      });

      expect(batch.results[0].error).toBeTruthy();
      expect(startRun).not.toHaveBeenCalled();
    });
  });

  it("refuses another account's subtree, even though it is inside the shared inbox", async () => {
    // The whole point of per-user folders: whoever presses the button imports
    // THEIR folder, not whatever anyone on the appliance has dropped.
    const inbox = await freshInbox();
    const theirs = path.join(path.dirname(inbox), 'mallory_example.com');

    await mkdir(theirs);
    await writeFile(path.join(theirs, 'export.zip'), 'not yours');

    const { service, startRun } = build();

    await withInbox(inbox, async () => {
      const batch = await service.startBatch(ctx, {
        units: ['../mallory_example.com/export.zip'],
        source: 'api',
      });

      expect(batch.results[0].error).toBeTruthy();
      expect(startRun).not.toHaveBeenCalled();

      // And their bytes never show up in this caller's scan either.
      expect((await service.scan(ctx)).units).toEqual([]);
    });
  });

  it('rejects a whole batch over the cap instead of silently truncating it', async () => {
    const inbox = await freshInbox();
    const { service, startRun } = build();

    await withInbox(inbox, async () => {
      await expect(
        service.startBatch(ctx, {
          units: Array.from({ length: MAX_INBOX_BATCH_UNITS + 1 }, (_, index) => `u${index}.zip`),
          source: 'api',
        }),
      ).rejects.toThrow(/at most/);
      expect(startRun).not.toHaveBeenCalled();
    });
  });

  it('imports everything the scan yields when no units are named, skipping claimed ones', async () => {
    const inbox = await freshInbox();
    const claimed = await claimedPath(inbox, 'claimed.zip');

    await writeFile(path.join(inbox, 'a.vcf'), 'BEGIN:VCARD');
    await writeFile(claimed, 'bytes');

    const { service, startRun } = build({
      findActiveByPaths: jest.fn(async () => [
        { sourcePath: claimed, runId: 'run-live', userId: ctx.userId },
      ]),
    });

    await withInbox(inbox, async () => {
      const batch = await service.startBatch(ctx, { source: 'api' });

      expect(batch.results.map((result) => result.unit)).toEqual(['a.vcf']);
      expect(startRun).toHaveBeenCalledTimes(1);
    });
  });
});

describe('service drop folders', () => {
  it('creates the top-level service folders on scan, and only those', async () => {
    const inbox = await freshInbox();
    const { service } = build();

    await withInbox(inbox, async () => {
      await service.scan(ctx);
    });

    expect((await stat(path.join(inbox, 'amazon'))).isDirectory()).toBe(true);
    expect((await stat(path.join(inbox, 'reddit'))).isDirectory()).toBe(true);
    expect((await stat(path.join(inbox, 'google-takeout'))).isDirectory()).toBe(true);
    // Top-level only: per-product subfolders would ask the user to know what
    // is inside their archive.
    await expect(stat(path.join(inbox, 'google-takeout', 'Mail'))).rejects.toThrow();
  });

  it('reports the empty folders as no units at all', async () => {
    const inbox = await freshInbox();
    const { service } = build();

    await withInbox(inbox, async () => {
      // The folders are drop TARGETS, not things to import: an inbox holding
      // only them must read as empty, or the no-units batch would churn.
      expect((await service.scan(ctx)).units).toEqual([]);
    });
  });

  it('declares the folder importers for a unit inside one, nothing for a root unit', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'reddit'), { recursive: true });
    await writeFile(path.join(inbox, 'reddit', 'export.zip'), 'bytes');
    await writeFile(path.join(inbox, 'loose.zip'), 'bytes');

    const startRun = jest.fn(async () => ({ run: { id: 'run-1', label: 'x' } }));
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      await service.startBatch(ctx, { units: ['reddit/export.zip', 'loose.zip'], source: 'api' });
    });

    // Order-agnostic: the batch enqueues size-ascending, not request order.
    expect(startRun).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        declaredSources: ['reddit'],
        localSource: expect.objectContaining({
          path: expect.stringContaining(path.join('reddit', 'export.zip')),
        }),
      }),
    );
    expect(startRun).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        declaredSources: undefined,
        localSource: expect.objectContaining({ path: expect.stringContaining('loose.zip') }),
      }),
    );
  });

  itOnUnix('declares through a SYMLINKED inbox path, where the two paths disagree', async () => {
    // The regression this pins: `resolveWithinRoots` resolves symlinks before
    // its containment check, so the resolved unit path is a realpath, while the
    // inbox directory is composed from config and is not. Where the configured
    // inbox crosses a symlink, `path.relative` between them returns a `../../…`
    // escape whose first segment is never a service folder — so every unit
    // declared NOTHING, silently, and only the usage roll-up degraded.
    //
    // macOS hides this in plain sight (/tmp and /var are symlinks to /private),
    // and any bind-mounted appliance data dir does the same.
    const real = await tempDir('ci-inbox-real-');
    const linkRoot = `${real}-link`;
    await symlink(real, linkRoot);
    removeAfterTest(linkRoot);

    const userDirReal = path.join(real, USER_FOLDER);
    await mkdir(path.join(userDirReal, 'reddit'), { recursive: true });
    await writeFile(path.join(userDirReal, 'reddit', 'export.zip'), 'bytes');

    const startRun = jest.fn(async (_ctx: unknown, _input: { declaredSources?: string[] }) => ({
      run: { id: 'run-1', label: 'x' },
    }));
    const { service } = build({ startRun });

    // Point config at the LINK, so inboxDir and the resolved unit path differ.
    await withInbox(path.join(linkRoot, USER_FOLDER), async () => {
      await service.startBatch(ctx, { units: ['reddit/export.zip'], source: 'api' });
    });

    const [, input] = startRun.mock.calls[0];

    expect(input.declaredSources).toEqual(['reddit']);
  });

  it('declares the shared-folder union when several services share one folder', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'amazon'), { recursive: true });
    await writeFile(path.join(inbox, 'amazon', 'Your Orders.zip'), 'bytes');

    const startRun = jest.fn(async (_ctx: unknown, _input: { declaredSources?: string[] }) => ({
      run: { id: 'run-1', label: 'x' },
    }));
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      await service.startBatch(ctx, { units: ['amazon/Your Orders.zip'], source: 'api' });
    });

    const [, input] = startRun.mock.calls[0];

    expect(input.declaredSources).toEqual(
      expect.arrayContaining(['amazon', 'prime_video', 'audible', 'kindle_reading', 'amazon_music']),
    );
  });
});

describe('ImportInboxService.onModuleInit', () => {
  it("creates every existing account's subtree at boot, before any scan", async () => {
    // The folders are drop targets for files moved in BEFORE the app is ever
    // opened, so boot — not the first scan — must be what creates them, for
    // every account the appliance already has.
    const root = await tempDir('ci-inbox-scan-');
    const inbox = path.join(root, USER_FOLDER);
    const { service, users } = build();

    await withInbox(inbox, async () => {
      await service.onModuleInit();
    });

    expect(users.findAll).toHaveBeenCalled();
    expect((await stat(path.join(inbox, 'amazon'))).isDirectory()).toBe(true);
    expect((await stat(path.join(inbox, 'google-takeout'))).isDirectory()).toBe(true);
  });

  it('boots quietly when the inbox cannot be prepared', async () => {
    const dir = await tempDir('ci-inbox-scan-');
    const notADir = path.join(dir, 'inbox');

    await writeFile(notADir, 'a file where the inbox root should be');

    const { service } = build();

    await withInbox(path.join(notADir, USER_FOLDER), async () => {
      await expect(service.onModuleInit()).resolves.toBeUndefined();
    });
  });

  itOnUnix('provisions a single new account without touching boot', async () => {
    // The onboarding path: a user row was just created, and their folders
    // must exist without a restart or a first visit to the Inbox panel.
    const root = await tempDir('ci-inbox-scan-');
    const inbox = path.join(root, USER_FOLDER);
    const { service } = build();

    await withInbox(inbox, async () => {
      await service.provisionUserInbox(ctx.userId);
    });

    expect((await stat(inbox)).mode & 0o7777).toBe(0o1777);
    expect((await stat(path.join(inbox, 'reddit'))).isDirectory()).toBe(true);
  });
});

describe('inbox folder migration at boot', () => {
  const USER_ID = ctx.userId;

  it('moves an account from its old email-named folder onto its id, keeping the contents', async () => {
    const root = await tempDir('ci-inbox-migrate-');
    // The old layout: a folder named after the sanitized, lowercased email.
    const oldDir = path.join(root, 'tester_example.com');
    await mkdir(path.join(oldDir, 'reddit'), { recursive: true });
    await writeFile(path.join(oldDir, 'reddit', 'export.zip'), 'owner bytes');

    const { service } = build({ accounts: [{ id: USER_ID, email: USER_EMAIL }] });

    await withInbox(path.join(root, USER_ID), async () => {
      await service.onModuleInit();
    });

    // The account's archive is now under the id folder, byte for byte.
    expect(await readFile(path.join(root, USER_ID, 'reddit', 'export.zip'), 'utf8')).toBe('owner bytes');
    // And the old folder is gone.
    await expect(stat(oldDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('points claims made before the move at the new folder', async () => {
    // A run that claimed `reddit/export.zip` before the upgrade recorded the old
    // folder's real path. Its unpack stage moves exactly that path, so the
    // claim has to follow the folder or the run fails to find its unit.
    const root = await tempDir('ci-inbox-migrate-');
    const oldDir = path.join(root, 'tester_example.com');
    await mkdir(path.join(oldDir, 'reddit'), { recursive: true });
    await writeFile(path.join(oldDir, 'reddit', 'export.zip'), 'owner bytes');
    const oldReal = await realpath(oldDir);

    const rebaseInboxClaims = jest.fn(async () => 1);
    const { service } = build({ accounts: [{ id: USER_ID, email: USER_EMAIL }], rebaseInboxClaims });

    await withInbox(path.join(root, USER_ID), async () => {
      await service.onModuleInit();
    });

    expect(rebaseInboxClaims).toHaveBeenCalledTimes(1);
    expect(rebaseInboxClaims).toHaveBeenCalledWith(
      USER_ID,
      oldReal,
      await realpath(path.join(root, USER_ID)),
    );
  });

  it('still moves the folder and provisions it when the claim rewrite fails', async () => {
    // The rewrite is best-effort like the rest of boot provisioning. The
    // folder has already moved, so the account's inbox must be ready anyway.
    const root = await tempDir('ci-inbox-migrate-');
    const oldDir = path.join(root, 'tester_example.com');
    await mkdir(oldDir, { recursive: true });
    await writeFile(path.join(oldDir, 'export.zip'), 'owner bytes');

    const rebaseInboxClaims = jest.fn(async () => {
      throw new Error('database is down');
    });
    const { service, logger } = build({ accounts: [{ id: USER_ID, email: USER_EMAIL }], rebaseInboxClaims });

    await withInbox(path.join(root, USER_ID), async () => {
      await service.onModuleInit();
    });

    expect(await readFile(path.join(root, USER_ID, 'export.zip'), 'utf8')).toBe('owner bytes');
    // A service folder exists, so the per-account provisioning still ran.
    expect((await stat(path.join(root, USER_ID, 'reddit'))).isDirectory()).toBe(true);
    expect((logger as unknown as { warn: jest.Mock }).warn).toHaveBeenCalledWith(
      'Could not point in-flight inbox claims at the moved folder',
      expect.objectContaining({ userId: USER_ID }),
    );
  });

  it('leaves a folder two accounts map to in place, for an administrator to split', async () => {
    const root = await tempDir('ci-inbox-migrate-');
    // `a+b@example.com` and `a_b@example.com` both sanitize to `a_b_example.com`.
    const shared = path.join(root, 'a_b_example.com');
    await mkdir(shared, { recursive: true });
    await writeFile(path.join(shared, 'export.zip'), 'whose is this');

    const first = '00000000-0000-7000-8000-00000000000a';
    const second = '00000000-0000-7000-8000-00000000000b';
    const { service } = build({
      accounts: [
        { id: first, email: 'a+b@example.com' },
        { id: second, email: 'a_b@example.com' },
      ],
    });

    await withInbox(path.join(root, first), async () => {
      await service.onModuleInit();
    });

    // The shared folder is untouched, and neither id folder received its bytes.
    expect(await readFile(path.join(shared, 'export.zip'), 'utf8')).toBe('whose is this');
    await expect(stat(path.join(root, first, 'export.zip'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(path.join(root, second, 'export.zip'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not move the old folder onto an id folder that already exists, even an empty one', async () => {
    // The id folder exists (an account provisioned under the new scheme) while
    // an old email folder also exists. Which holds the real archives is
    // ambiguous, so the old one is left for an administrator. The target is
    // EMPTY on purpose: `rename` onto a non-empty directory fails anyway, so
    // only the empty case proves the guard is doing the refusing.
    const root = await tempDir('ci-inbox-migrate-');
    const oldDir = path.join(root, 'tester_example.com');
    const newDir = path.join(root, USER_ID);
    await mkdir(oldDir, { recursive: true });
    await writeFile(path.join(oldDir, 'old.zip'), 'old');
    await mkdir(newDir, { recursive: true });

    const { service } = build({ accounts: [{ id: USER_ID, email: USER_EMAIL }] });

    await withInbox(newDir, async () => {
      await service.onModuleInit();
    });

    // The old folder and its archive still stand where they were.
    expect(await readFile(path.join(oldDir, 'old.zip'), 'utf8')).toBe('old');
    await expect(stat(path.join(newDir, 'old.zip'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves a plain file at the old name alone and still provisions the id folder', async () => {
    // Only a directory is an old inbox folder. Moving a file onto the id path
    // would leave the account a file where its drop folder belongs.
    const root = await tempDir('ci-inbox-migrate-');
    const oldPath = path.join(root, 'tester_example.com');
    await writeFile(oldPath, 'not a folder');

    const { service } = build({ accounts: [{ id: USER_ID, email: USER_EMAIL }] });

    await withInbox(path.join(root, USER_ID), async () => {
      await service.onModuleInit();
    });

    expect(await readFile(oldPath, 'utf8')).toBe('not a folder');
    expect((await stat(path.join(root, USER_ID, 'reddit'))).isDirectory()).toBe(true);
  });
});

describe('scan under a recognition time budget', () => {
  const original = { ...SCAN_RECOGNITION_TIMING };

  afterEach(() => {
    Object.assign(SCAN_RECOGNITION_TIMING, original);
  });

  /** A recognizer that never answers — a saturated disk, a 350GB half-copy. */
  function recognitionHangs(): void {
    dataSourcesRecognize.mockImplementation(() => new Promise(() => undefined));
  }

  it('lists a folder whose recognition timed out, chipless, marking recognition partial', async () => {
    SCAN_RECOGNITION_TIMING.budgetMs = 200;
    SCAN_RECOGNITION_TIMING.perCallMs = 20;

    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'takeout', 'Mail'), { recursive: true });
    await writeFile(path.join(inbox, 'takeout', 'Mail', 'a.mbox'), 'aaaa');

    recognitionHangs();

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      // Units are decided by location now, so a merely-slow disk cannot hide
      // the archive; only its chips are missing, and recognitionPartial —
      // never truncated, which means dropped UNITS — says why.
      expect(scan.available).toBe(true);
      expect(scan.units.map((unit) => unit.path)).toEqual(['takeout']);
      expect(scan.units[0].recognized).toEqual([]);
      expect(scan.recognitionPartial).toBe(true);
      expect(scan.truncated).toBe(false);
    });
  });

  it('still lists a file whose recognition timed out, with no chips', async () => {
    SCAN_RECOGNITION_TIMING.budgetMs = 200;
    SCAN_RECOGNITION_TIMING.perCallMs = 20;

    const inbox = await freshInbox();

    await writeFile(path.join(inbox, 'export.zip'), 'bytes');

    recognitionHangs();

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      // Recognition is advisory on a file — the bytes exist and must show.
      expect(scan.units.map((unit) => unit.path)).toEqual(['export.zip']);
      expect(scan.units[0].recognized).toEqual([]);
    });
  });

  it('stops recognizing entirely once the whole-scan budget is gone', async () => {
    SCAN_RECOGNITION_TIMING.budgetMs = 30;
    SCAN_RECOGNITION_TIMING.perCallMs = 20;

    const inbox = await freshInbox();

    for (let index = 0; index < 5; index += 1) {
      await mkdir(path.join(inbox, `dir-${index}`), { recursive: true });
      await writeFile(path.join(inbox, `dir-${index}`, 'file.csv'), 'x');
    }

    recognitionHangs();

    const { service } = build();

    await withInbox(inbox, async () => {
      const started = Date.now();
      const scan = await service.scan(ctx);

      // Two 20ms calls exhaust a 30ms budget; the other directories are not
      // even attempted. The point is the bound: well under one call per unit.
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(scan.recognitionPartial).toBe(true);
      expect(scan.truncated).toBe(false);
    });
  });
});

describe('scan recognition cache', () => {
  it('reuses verdicts for unchanged paths across scans', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'takeout'), { recursive: true });
    await writeFile(path.join(inbox, 'takeout', 'a.mbox'), 'aaaa');
    await writeFile(path.join(inbox, 'loose.csv'), 'x,y');

    recognizeByName({ takeout: 0.9 });

    const { service } = build();

    await withInbox(inbox, async () => {
      await service.scan(ctx);
      const callsAfterFirst = dataSourcesRecognize.mock.calls.length;

      const second = await service.scan(ctx);

      // Nothing changed on disk, so the second scan asks the recognizers
      // nothing — every verdict comes from the cache — and still reports the
      // same units.
      expect(dataSourcesRecognize.mock.calls.length).toBe(callsAfterFirst);
      expect(second.units.map((unit) => unit.path)).toEqual(['loose.csv', 'takeout']);
    });
  });

  it('re-recognizes a path whose content stamp changed', async () => {
    const inbox = await freshInbox();
    const file = path.join(inbox, 'export.csv');

    await writeFile(file, 'v1');

    const { service } = build();

    await withInbox(inbox, async () => {
      await service.scan(ctx);
      const callsAfterFirst = dataSourcesRecognize.mock.calls.length;

      await writeFile(file, 'v2-now-longer');
      await service.scan(ctx);

      expect(dataSourcesRecognize.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    });
  });

  it('never caches a timeout — the next scan gets a fresh attempt', async () => {
    SCAN_RECOGNITION_TIMING.budgetMs = 200;
    SCAN_RECOGNITION_TIMING.perCallMs = 20;

    try {
      const inbox = await freshInbox();

      await mkdir(path.join(inbox, 'takeout'), { recursive: true });
      await writeFile(path.join(inbox, 'takeout', 'a.mbox'), 'aaaa');

      dataSourcesRecognize.mockImplementation(() => new Promise(() => undefined));

      const { service } = build();

      await withInbox(inbox, async () => {
        const first = await service.scan(ctx);

        expect(first.units.map((unit) => unit.path)).toEqual(['takeout']);
        expect(first.units[0].recognized).toEqual([]);

        // The disk quieted down: recognition answers now, and the earlier
        // timeout must not have been remembered as "unrecognizable".
        recognizeByName({ takeout: 0.9 });

        const second = await service.scan(ctx);

        expect(second.units[0].recognized[0]).toMatchObject({ dataSource: 'mock_source' });
      });
    } finally {
      Object.assign(SCAN_RECOGNITION_TIMING, { budgetMs: 10_000, perCallMs: 3_000 });
    }
  });
});

describe('folder-scoped recognition', () => {
  it("asks only the folder's importers inside a service folder, everyone at the root", async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'reddit'), { recursive: true });
    await writeFile(path.join(inbox, 'reddit', 'export.zip'), 'bytes');
    await writeFile(path.join(inbox, 'loose.zip'), 'bytes');

    const { service } = build();

    await withInbox(inbox, async () => {
      await service.scan(ctx);
    });

    const optsFor = (suffix: string) => {
      const call = dataSourcesRecognize.mock.calls.find((c) =>
        (c[1] as { fullPath: string }).fullPath.endsWith(suffix),
      );
      // A miss means the scan never recognized this path at all — a different
      // failure from "recognized, but unscoped". Assert it, so it reports as
      // one instead of throwing a bare TypeError off the `.only` read.
      expect(call).toBeDefined();

      return call![3] as { only?: ReadonlySet<string> };
    };

    // The reddit FOLDER is the unit, recognized with only its importer —
    // the all-importers fan-out is the scan's dominant cost.
    expect(optsFor(`${path.sep}reddit`).only).toEqual(new Set(['reddit']));
    // loose.zip sits at the root, where the location says nothing.
    expect(optsFor('loose.zip').only).toBeUndefined();
  });

  it('scopes a shared folder to the whole family, not one member', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'amazon'), { recursive: true });
    await writeFile(path.join(inbox, 'amazon', 'Your Orders.zip'), 'bytes');

    const { service } = build();

    await withInbox(inbox, async () => {
      await service.scan(ctx);
    });

    const call = dataSourcesRecognize.mock.calls.find((c) =>
      (c[1] as { fullPath: string }).fullPath.endsWith(`${path.sep}amazon`),
    );
    expect(call).toBeDefined();
    const only = (call![3] as { only?: ReadonlySet<string> }).only;

    expect(only).toEqual(new Set(['amazon', 'prime_video', 'audible', 'kindle_reading', 'amazon_music']));
  });
});

describe('unit chips', () => {
  it('dedupes sibling matches of one importer into a single chip', async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'mail'), { recursive: true });
    await writeFile(path.join(inbox, 'mail', 'a.mbox'), 'x');

    // Thirty mboxes, one importer: the registry reports every sibling match.
    dataSourcesRecognize.mockImplementation(async () =>
      Array.from({ length: 30 }, (_, index) => ({
        data_source: { name: 'email', title: 'Email' },
        recognition: { confidence: index === 3 ? 0.9 : 0.6 },
      })),
    );

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);

      expect(scan.units[0].recognized).toEqual([{ dataSource: 'email', title: 'Email', confidence: 0.9 }]);
    });
  });

  it("carries the folder's declared services as titles, empty at the root", async () => {
    const inbox = await freshInbox();

    await mkdir(path.join(inbox, 'reddit'), { recursive: true });
    // A zip: recognizers cannot see inside it, so recognition stays empty and
    // the declared titles are all the panel has to say what this will import as.
    await writeFile(path.join(inbox, 'reddit', 'export.zip'), 'bytes');
    await writeFile(path.join(inbox, 'loose.zip'), 'bytes');

    const { service } = build();

    await withInbox(inbox, async () => {
      const scan = await service.scan(ctx);
      const reddit = scan.units.find((unit) => unit.path === 'reddit');
      const loose = scan.units.find((unit) => unit.path === 'loose.zip');

      expect(reddit?.recognized).toEqual([]);
      expect(reddit?.declared).toEqual(['Reddit']);
      expect(loose?.declared).toEqual([]);
    });
  });
});

describe('the parts of one Takeout export in the inbox', () => {
  const PART_1 = 'takeout-20260406T202814Z-9-001.zip';
  const PART_2 = 'takeout-20260406T202814Z-11-001.zip';
  const EXPORT = 'takeout-20260406T202814Z';

  /** Start runs for real folders, and say what was in each when its run started. */
  const recordingRuns = () => {
    const started: Array<{ name: string; kind: string; sizeBytes: number; holds: string[] | null }> = [];
    const startRun = jest.fn(
      async (
        _ctx: unknown,
        { localSource }: { localSource: { path: string; kind: string; sizeBytes: number } },
      ) => {
        started.push({
          name: path.basename(localSource.path),
          kind: localSource.kind,
          sizeBytes: localSource.sizeBytes,
          holds: localSource.kind === 'directory' ? (await readdir(localSource.path)).sort() : null,
        });

        return { run: { id: `run-${started.length}`, label: path.basename(localSource.path) } };
      },
    );

    return { started, startRun };
  };

  it('become one run, and other archives keep their own', async () => {
    const inbox = await freshInbox();
    await writeFile(path.join(inbox, PART_1), 'one');
    await writeFile(path.join(inbox, PART_2), 'two');
    await writeFile(path.join(inbox, 'takeout-20260501T090000Z-001.zip'), 'the export of another day');
    await writeFile(path.join(inbox, 'chatgpt.zip'), 'x');
    const { started, startRun } = recordingRuns();
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      const { results } = await service.startBatch(ctx, { source: 'api' });

      expect(started).toEqual([
        { name: 'chatgpt.zip', kind: 'file', sizeBytes: 1, holds: null },
        { name: EXPORT, kind: 'directory', sizeBytes: 6, holds: [PART_2, PART_1] },
        { name: 'takeout-20260501T090000Z-001.zip', kind: 'file', sizeBytes: 25, holds: null },
      ]);
      // Every item asked for gets an answer, and both parts name the same run.
      expect(results).toEqual([
        { unit: 'chatgpt.zip', runId: 'run-1', label: 'chatgpt.zip' },
        { unit: PART_2, runId: 'run-2', label: EXPORT },
        { unit: PART_1, runId: 'run-2', label: EXPORT },
        {
          unit: 'takeout-20260501T090000Z-001.zip',
          runId: 'run-3',
          label: 'takeout-20260501T090000Z-001.zip',
        },
      ]);
    });
  });

  it('leaves one part on its own as it always was', async () => {
    const inbox = await freshInbox();
    await writeFile(path.join(inbox, PART_1), 'one');
    await writeFile(path.join(inbox, PART_2), 'two');
    const { started, startRun } = recordingRuns();
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      await service.startBatch(ctx, { units: [PART_1], source: 'api' });

      expect(started).toEqual([{ name: PART_1, kind: 'file', sizeBytes: 3, holds: null }]);
    });
  });

  it('keeps out of a folder of that name that is not in the batch', async () => {
    const inbox = await freshInbox();
    await mkdir(path.join(inbox, EXPORT));
    await writeFile(path.join(inbox, EXPORT, 'being-imported.zip'), 'x');
    await writeFile(path.join(inbox, PART_1), 'one');
    await writeFile(path.join(inbox, PART_2), 'two');
    const { started, startRun } = recordingRuns();
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      await service.startBatch(ctx, { units: [PART_1, PART_2], source: 'api' });

      expect(started).toEqual([
        { name: `${EXPORT} (2)`, kind: 'directory', sizeBytes: 6, holds: [PART_2, PART_1] },
      ]);
    });
  });

  it('go on from the folder an earlier try left, and a try that fails says so for each', async () => {
    const inbox = await freshInbox();
    await writeFile(path.join(inbox, PART_1), 'one');
    await writeFile(path.join(inbox, PART_2), 'two');
    const failing = build({ startRun: jest.fn().mockRejectedValue(new Error('no room')) });
    const { started, startRun } = recordingRuns();
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      expect((await failing.service.startBatch(ctx, { source: 'api' })).results).toEqual([
        { unit: PART_2, error: 'no room' },
        { unit: PART_1, error: 'no room' },
      ]);

      await writeFile(path.join(inbox, 'takeout-20260406T202814Z-11-002.zip'), 'three');
      await service.startBatch(ctx, { source: 'api' });

      expect(started).toEqual([
        {
          name: EXPORT,
          kind: 'directory',
          sizeBytes: 11,
          holds: [PART_2, 'takeout-20260406T202814Z-11-002.zip', PART_1],
        },
      ]);
    });
  });

  it('stay where they are while another run is about to fetch one of them', async () => {
    const inbox = await freshInbox();
    await writeFile(path.join(inbox, PART_1), 'one');
    await writeFile(path.join(inbox, PART_2), 'two');
    const { started, startRun } = recordingRuns();
    const { service } = build({
      startRun,
      findActiveByPaths: jest.fn(async (paths: string[]) =>
        paths
          .filter((claimed) => path.basename(claimed) === PART_1)
          .map((sourcePath) => ({ sourcePath, status: 'claimed', runId: 'run-9', userId: ctx.userId })),
      ),
    });

    await withInbox(inbox, async () => {
      const { results } = await service.startBatch(ctx, { units: [PART_1, PART_2], source: 'api' });
      const error = `${PART_1} is already being imported by another run`;

      expect(results).toEqual([
        { unit: PART_1, error },
        { unit: PART_2, error },
      ]);
      expect(started).toEqual([]);
      expect((await readdir(inbox)).sort()).toEqual([PART_2, PART_1]);
    });
  });

  it('count as one import, however many there are', async () => {
    const inbox = await freshInbox();
    const parts = Array.from(
      { length: MAX_INBOX_BATCH_UNITS + 1 },
      (_, i) => `${EXPORT}-${String(i + 1).padStart(3, '0')}.zip`,
    );
    await writeFilesInBatches(parts.map((part) => path.join(inbox, part)));
    const { started, startRun } = recordingRuns();
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      await service.startBatch(ctx, { source: 'api' });

      expect(started.map(({ name, holds }) => [name, holds?.length])).toEqual([[EXPORT, parts.length]]);
    });
  });
});

describe('startBatch enqueue order', () => {
  it('starts runs smallest-first while the response keeps request order', async () => {
    const inbox = await freshInbox();

    await writeFile(path.join(inbox, 'big.zip'), 'x'.repeat(5_000));
    await writeFile(path.join(inbox, 'small.zip'), 'x');
    await writeFile(path.join(inbox, 'medium.zip'), 'x'.repeat(100));

    const started: string[] = [];
    const startRun = jest.fn(async (_ctx: unknown, input: { localSource: { path: string } }) => {
      started.push(path.basename(input.localSource.path));

      return { run: { id: `run-${started.length}`, label: 'x' } };
    });
    const { service } = build({ startRun });

    await withInbox(inbox, async () => {
      const batch = await service.startBatch(ctx, {
        units: ['big.zip', 'medium.zip', 'small.zip'],
        source: 'api',
      });

      // The queue is finite-slot: every quick win must land before the
      // monster takes its slot.
      expect(started).toEqual(['small.zip', 'medium.zip', 'big.zip']);
      // But a client that lined its rows up with its request sees its order.
      expect(batch.results.map((result) => result.unit)).toEqual(['big.zip', 'medium.zip', 'small.zip']);
    });
  });
});
