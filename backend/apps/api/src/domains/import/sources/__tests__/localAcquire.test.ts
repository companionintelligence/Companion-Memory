import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import config from '@ci/configuration';

import { acquireStoppedBeforeLastRename } from '../../__tests__/support/stoppedAcquire';
import { tempDirsRemovedAfterEach } from '../../__tests__/support/tempDirs';
import { itOnUnix } from '../../__tests__/support/unixOnly';
import { PathOutsideImportRootsError } from '../importRoots';
import {
  acquireLocalUnit,
  ClaimReleasedDuringCopyError,
  inboxStillHolds,
  inboxUnitInScratch,
  returnInboxUnit,
  UnitAlreadyTakenError,
} from '../localAcquire';

/**
 * The transactional move that consumes an inbox unit — the only code that
 * mutates the inbox. Every case here is a crash window or a safety property:
 * the recovery ordering decides whether a retry finishes the move, restarts
 * it, or leaves a newcomer alone, and getting one branch wrong either loses
 * bytes or moves bytes the run does not own.
 */

async function withInbox<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = config.import.inboxDir;

  (config.import as { inboxDir: string }).inboxDir = dir;

  try {
    return await run();
  } finally {
    (config.import as { inboxDir: string }).inboxDir = previous;
  }
}

const { make: tempDir } = tempDirsRemovedAfterEach();

async function fixture(): Promise<{ inbox: string; scratch: string }> {
  const parent = await realpath(await tempDir('ci-acquire-'));
  const inbox = path.join(parent, 'inbox');
  const scratch = path.join(parent, 'scratch');

  await mkdir(inbox);
  await mkdir(scratch);

  return { inbox, scratch };
}

const log = () => undefined;

describe('acquireLocalUnit', () => {
  it('moves a file into scratch by rename', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(source, 'bytes');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log });

      expect(result.method).toBe('rename');
      expect(await readFile(result.destPath, 'utf8')).toBe('bytes');
      await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('moves a directory tree the same way', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');

    await mkdir(path.join(source, 'Mail'), { recursive: true });
    await writeFile(path.join(source, 'Mail', 'inbox.mbox'), 'mail');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 4, log });

      expect(result.method).toBe('rename');
      expect(await readFile(path.join(result.destPath, 'Mail', 'inbox.mbox'), 'utf8')).toBe('mail');
      await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('recovers when a previous attempt already finalized', async () => {
    // Crash window: after the finalize rename, before the DB row moved. The
    // retry must NOT re-move — a same-named newcomer in the inbox belongs to a
    // later batch, not to this run.
    const { inbox, scratch } = await fixture();
    const newcomer = path.join(inbox, 'export.zip');

    await writeFile(path.join(scratch, 'export.zip'), 'moved-bytes');
    await writeFile(newcomer, 'newcomer-bytes');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({
        sourcePath: newcomer,
        scratchDir: scratch,
        sizeBytes: 5,
        log,
      });

      expect(result.method).toBe('recovered');
      expect(await readFile(result.destPath, 'utf8')).toBe('moved-bytes');
      // The newcomer is untouched.
      expect(await readFile(newcomer, 'utf8')).toBe('newcomer-bytes');
    });
  });

  it('finishes an interrupted move when the source is gone', async () => {
    // Crash window: after rename(source, tmp), before rename(tmp, dest).
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(path.join(scratch, '.acquiring-export.zip'), 'bytes');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log });

      expect(result.method).toBe('recovered');
      expect(await readFile(result.destPath, 'utf8')).toBe('bytes');
      expect(await readdir(scratch)).toEqual(['export.zip']);
    });
  });

  it('scraps a partial copy when the source is still intact', async () => {
    // Crash window: a copy fallback died mid-write. The source is whole, so
    // the partial tmp is garbage and the move starts over.
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(source, 'bytes');
    await writeFile(path.join(scratch, '.acquiring-export.zip'), 'byt');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log });

      expect(result.method).toBe('rename');
      expect(await readFile(result.destPath, 'utf8')).toBe('bytes');
    });
  });

  it('finalizes a temp copy the source does not hold, and leaves the source', async () => {
    // It may be the only copy of something, so it is never scrapped on a guess. An earlier
    // release's half-written copy of a source changed since reads the same way.
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(source, 'bytes');
    await writeFile(path.join(scratch, '.acquiring-export.zip'), 'partial');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log });

      expect(result.method).toBe('recovered');
      expect(await readFile(result.destPath, 'utf8')).toBe('partial');
      expect(await readFile(source, 'utf8')).toBe('bytes');
    });
  });

  it('falls back to copy-then-delete across filesystems', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');

    await mkdir(source);
    await writeFile(path.join(source, 'data.json'), 'data');

    // Simulate EXDEV on the source→tmp rename only; the tmp→dest finalize is
    // same-filesystem and must still work.
    let renames = 0;
    const exdevOnce: typeof rename = async (from, to) => {
      renames += 1;

      if (renames === 1) {
        const err = new Error('cross-device link') as Error & { code: string };

        err.code = 'EXDEV';
        throw err;
      }

      return rename(from, to);
    };

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({
        sourcePath: source,
        scratchDir: scratch,
        sizeBytes: 4,
        log,
        renameImpl: exdevOnce,
      });

      expect(result.method).toBe('copy');
      expect(await readFile(path.join(result.destPath, 'data.json'), 'utf8')).toBe('data');
      // Deleted only after the copy completed.
      await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  itOnUnix('keeps a finished copy when the delete of the source stopped part way', async () => {
    // Root ignores the folder mode, so the delete cannot be made to fail.
    if (process.getuid?.() === 0) {
      return;
    }

    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');
    const locked = path.join(source, 'locked');

    await mkdir(locked, { recursive: true });
    await writeFile(path.join(source, 'mail.mbox'), 'mail');
    await writeFile(path.join(locked, 'photo.jpg'), 'photo');

    const crossDevice: typeof rename = async (from, to) => {
      if (from === source) {
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      }

      return rename(from, to);
    };

    const input = { sourcePath: source, scratchDir: scratch, sizeBytes: 9, log, renameImpl: crossDevice };

    await withInbox(inbox, async () => {
      try {
        await expect(
          acquireLocalUnit({
            ...input,
            // The attempt stops before its last rename, as a crash in the
            // delete would leave it.
            renameImpl: async (from, to) => {
              if (to === path.join(scratch, 'takeout')) {
                throw Object.assign(new Error('input/output error'), { code: 'EIO' });
              }

              return crossDevice(from, to);
            },
            // Asked once the copy is whole and before the delete. What follows
            // is a delete that took one file and could not take the other.
            stillClaimed: async () => {
              await rm(path.join(source, 'mail.mbox'));
              await chmod(locked, 0o555);

              return true;
            },
          }),
        ).rejects.toMatchObject({ code: 'EIO' });
      } finally {
        await chmod(locked, 0o755);
      }

      const result = await acquireLocalUnit(input);

      expect(await readFile(path.join(result.destPath, 'mail.mbox'), 'utf8')).toBe('mail');
      expect(await readFile(path.join(result.destPath, 'locked', 'photo.jpg'), 'utf8')).toBe('photo');
      expect(result.method).toBe('recovered');
      expect(await readdir(scratch)).toEqual(['takeout']);
      // What the delete left is not deleted by the retry.
      expect(await readFile(path.join(locked, 'photo.jpg'), 'utf8')).toBe('photo');
    });
  });

  itOnUnix('goes on with the copy of a folder it cannot delete all of, and says what stayed', async () => {
    // Root ignores the folder mode, so the delete cannot be made to fail.
    if (process.getuid?.() === 0) {
      return;
    }

    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');
    const locked = path.join(source, 'locked');

    await mkdir(locked, { recursive: true });
    await writeFile(path.join(source, 'mail.mbox'), 'mail');
    await writeFile(path.join(locked, 'photo.jpg'), 'photo');

    await withInbox(inbox, async () => {
      try {
        const result = await acquireLocalUnit({
          sourcePath: source,
          scratchDir: scratch,
          sizeBytes: 9,
          log,
          renameImpl: async (from, to) => {
            if (from === source) {
              throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
            }

            return rename(from, to);
          },
          // Asked once the copy is whole, so the copy keeps a writable folder.
          stillClaimed: async () => {
            await chmod(locked, 0o555);

            return true;
          },
        });

        expect(result).toEqual({
          destPath: path.join(scratch, 'takeout'),
          method: 'copy',
          leftInSource: {
            entry: path.join('takeout', 'locked', 'photo.jpg'),
            reason: 'the server does not have permission to remove it',
          },
        });
        expect(await readFile(path.join(result.destPath, 'mail.mbox'), 'utf8')).toBe('mail');
        expect(await readFile(path.join(result.destPath, 'locked', 'photo.jpg'), 'utf8')).toBe('photo');
        expect(await readdir(scratch)).toEqual(['takeout']);
        expect(await readFile(path.join(locked, 'photo.jpg'), 'utf8')).toBe('photo');
      } finally {
        await chmod(locked, 0o755);
      }
    });
  });

  itOnUnix('goes on with the copy of a file it cannot delete, which stays whole in the inbox', async () => {
    // Root ignores the folder mode, so the delete cannot be made to fail.
    if (process.getuid?.() === 0) {
      return;
    }

    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(source, 'bytes');

    await withInbox(inbox, async () => {
      try {
        const result = await acquireLocalUnit({
          sourcePath: source,
          scratchDir: scratch,
          sizeBytes: 5,
          log,
          renameImpl: async (from, to) => {
            if (from === source) {
              throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
            }

            return rename(from, to);
          },
          stillClaimed: async () => {
            await chmod(inbox, 0o555);

            return true;
          },
        });

        expect(result.leftInSource?.entry).toBe('export.zip');
        expect(await readFile(result.destPath, 'utf8')).toBe('bytes');
        expect(await readFile(source, 'utf8')).toBe('bytes');
        // A discard still finds the unit, and the return then finds the original.
        expect(await inboxUnitInScratch(source, scratch)).toBe(result.destPath);
      } finally {
        await chmod(inbox, 0o755);
      }
    });
  });

  it('keeps an unmarked temp copy that holds something the source no longer does', async () => {
    // What an earlier release left when its delete of the source stopped part
    // way: the whole unit under the temp name, and part of it still in the inbox.
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');
    const tmp = path.join(scratch, '.acquiring-takeout');

    await mkdir(path.join(source, 'Photos'), { recursive: true });
    await mkdir(path.join(tmp, 'Photos'), { recursive: true });
    await writeFile(path.join(source, 'Photos', 'two.jpg'), 'two');
    await writeFile(path.join(tmp, 'Photos', 'one.jpg'), 'one');
    await writeFile(path.join(tmp, 'Photos', 'two.jpg'), 'two');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 6, log });

      expect(await readdir(path.join(result.destPath, 'Photos'))).toEqual(['one.jpg', 'two.jpg']);
      expect(result.method).toBe('recovered');
      expect(await readdir(path.join(source, 'Photos'))).toEqual(['two.jpg']);
    });
  });

  it('scraps a partial copy of a folder while the source still holds all of it', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');
    const tmp = path.join(scratch, '.acquiring-takeout');

    await mkdir(path.join(source, 'Photos'), { recursive: true });
    await mkdir(path.join(tmp, 'Photos'), { recursive: true });
    await writeFile(path.join(source, 'Photos', 'one.jpg'), 'one');
    await writeFile(path.join(source, 'Photos', 'two.jpg'), 'two');
    await writeFile(path.join(tmp, 'Photos', 'one.jpg'), 'o');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 6, log });

      expect(result.method).toBe('rename');
      expect(await readFile(path.join(result.destPath, 'Photos', 'one.jpg'), 'utf8')).toBe('one');
      expect(await readFile(path.join(result.destPath, 'Photos', 'two.jpg'), 'utf8')).toBe('two');
      expect(await readdir(scratch)).toEqual(['takeout']);
    });
  });

  it('copies again over a copy that died mid-write, whatever that holds', async () => {
    // Nothing was deleted from the source yet, so even an entry the source does
    // not have (a NAS indexer's folder, say) does not make the copy whole.
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');
    const copying = path.join(scratch, '.copying-takeout');

    await mkdir(source);
    await mkdir(path.join(copying, '@eaDir'), { recursive: true });
    await writeFile(path.join(source, 'one.jpg'), 'one');
    await writeFile(path.join(source, 'two.jpg'), 'two');
    await writeFile(path.join(copying, 'one.jpg'), 'o');

    await withInbox(inbox, async () => {
      const result = await acquireLocalUnit({
        sourcePath: source,
        scratchDir: scratch,
        sizeBytes: 6,
        log,
        renameImpl: async (from, to) => {
          if (from === source) {
            throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
          }

          return rename(from, to);
        },
      });

      expect(result.method).toBe('copy');
      expect((await readdir(result.destPath)).sort()).toEqual(['one.jpg', 'two.jpg']);
      expect(await readFile(path.join(result.destPath, 'one.jpg'), 'utf8')).toBe('one');
      expect(await readdir(scratch)).toEqual(['takeout']);
    });
  });

  it('keeps a half-written copy, and fails, when the source has gone', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(path.join(scratch, '.copying-export.zip'), 'by');

    await withInbox(inbox, async () => {
      await expect(
        acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log }),
      ).rejects.toBeInstanceOf(PathOutsideImportRootsError);
      expect(await readdir(scratch)).toEqual(['.copying-export.zip']);
    });
  });

  it('leaves the source in place when the claim was released while it was copied', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(source, 'zip bytes');

    const exdev: typeof rename = async (from, to) => {
      if (from === source) {
        const err = new Error('cross-device link') as Error & { code: string };

        err.code = 'EXDEV';
        throw err;
      }

      return rename(from, to);
    };

    await withInbox(inbox, async () => {
      await expect(
        acquireLocalUnit({
          sourcePath: source,
          scratchDir: scratch,
          sizeBytes: 9,
          log,
          renameImpl: exdev,
          // The run was cancelled during the copy.
          stillClaimed: async () => false,
        }),
      ).rejects.toBeInstanceOf(ClaimReleasedDuringCopyError);

      expect(await readFile(source, 'utf8')).toBe('zip bytes');
      expect(await readdir(scratch)).toEqual([]);
    });
  });

  it('refuses a source outside the inbox at the mutation site', async () => {
    // Defense in depth: the claim validated the path once, but a row edited to
    // point elsewhere must be refused HERE, where the moving and deleting
    // happens — and refused before anything is touched.
    const { inbox, scratch } = await fixture();
    const outside = await tempDir('ci-outside-');
    const victim = path.join(outside, 'passwd');

    await writeFile(victim, 'root:x:0:0');

    await withInbox(inbox, async () => {
      await expect(
        acquireLocalUnit({ sourcePath: victim, scratchDir: scratch, sizeBytes: 10, log }),
      ).rejects.toBeInstanceOf(PathOutsideImportRootsError);

      // Untouched.
      expect(await readFile(victim, 'utf8')).toBe('root:x:0:0');
    });
  });
});

/**
 * The way back, for a discarded run: the unit was the user's only copy, so it
 * returns to the inbox rather than going with the scratch tree. It never
 * lands on top of anything already there.
 */
describe('returnInboxUnit', () => {
  it('puts a unit back under its own name', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const unit = path.join(scratch, 'export.zip');

    await writeFile(unit, 'bytes');

    const returned = await returnInboxUnit({ unitPath: unit, sourcePath: source, inboxDir: inbox, log });

    expect(returned).toBe(source);
    expect(await readFile(source, 'utf8')).toBe('bytes');
    await expect(stat(unit)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('takes a free name rather than overwriting a newer file, keeping a compound extension whole', async () => {
    const { inbox, scratch } = await fixture();

    await writeFile(path.join(inbox, 'mail.tar.gz'), 'newer');
    await writeFile(path.join(inbox, 'mail (2).tar.gz'), 'newer still');
    await writeFile(path.join(scratch, 'mail.tar.gz'), 'original');

    const returned = await returnInboxUnit({
      unitPath: path.join(scratch, 'mail.tar.gz'),
      sourcePath: path.join(inbox, 'mail.tar.gz'),
      inboxDir: inbox,
      log,
    });

    expect(path.basename(returned)).toBe('mail (3).tar.gz');
    expect(await readFile(returned, 'utf8')).toBe('original');
    expect(await readFile(path.join(inbox, 'mail.tar.gz'), 'utf8')).toBe('newer');
  });

  it('adds no second copy when the inbox already holds the same bytes under that name', async () => {
    // An acquire across filesystems that could not delete the original.
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const unit = path.join(scratch, 'export.zip');

    await writeFile(source, 'bytes');
    await writeFile(unit, 'bytes');

    const returned = await returnInboxUnit({ unitPath: unit, sourcePath: source, inboxDir: inbox, log });

    expect(returned).toBe(source);
    expect(await readdir(inbox)).toEqual(['export.zip']);
    await expect(stat(unit)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps both when the file under that name only has the same size', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const unit = path.join(scratch, 'export.zip');

    await writeFile(source, 'BYTES');
    await writeFile(unit, 'bytes');

    const returned = await returnInboxUnit({ unitPath: unit, sourcePath: source, inboxDir: inbox, log });

    expect(path.basename(returned)).toBe('export (2).zip');
    expect(await readFile(returned, 'utf8')).toBe('bytes');
    expect(await readFile(source, 'utf8')).toBe('BYTES');
  });

  itOnUnix('does not take a link under that name for the file itself', async () => {
    // Counting it as returned would delete the only bytes the link points at.
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const unit = path.join(scratch, 'export.zip');

    await writeFile(unit, 'bytes');
    await symlink(unit, source);

    const returned = await returnInboxUnit({ unitPath: unit, sourcePath: source, inboxDir: inbox, log });

    expect(path.basename(returned)).toBe('export (2).zip');
    expect(await readFile(returned, 'utf8')).toBe('bytes');
  });

  itOnUnix('recreates the folder a unit came from, with the inbox folder mode', async () => {
    const { inbox, scratch } = await fixture();
    const unit = path.join(scratch, 'export.zip');

    await writeFile(unit, 'bytes');

    const returned = await returnInboxUnit({
      unitPath: unit,
      sourcePath: path.join(inbox, 'google', 'export.zip'),
      inboxDir: inbox,
      log,
    });

    expect(returned).toBe(path.join(inbox, 'google', 'export.zip'));
    expect((await stat(path.join(inbox, 'google'))).mode & 0o7777).toBe(0o1777);
  });

  it('refuses a directory unit, which the unpack changed in place', async () => {
    const { inbox, scratch } = await fixture();

    await mkdir(path.join(scratch, 'Takeout', 'Mail'), { recursive: true });

    await expect(
      returnInboxUnit({
        unitPath: path.join(scratch, 'Takeout'),
        sourcePath: path.join(inbox, 'Takeout'),
        inboxDir: inbox,
        log,
      }),
    ).rejects.toThrow(/Only a file unit goes back/);
    expect(await readdir(inbox)).toEqual([]);
  });

  it('brings back a source path that points outside the inbox at the inbox top level', async () => {
    const { inbox, scratch } = await fixture();

    await writeFile(path.join(scratch, 'export.zip'), 'bytes');

    const returned = await returnInboxUnit({
      unitPath: path.join(scratch, 'export.zip'),
      sourcePath: '/etc/elsewhere/export.zip',
      inboxDir: inbox,
      log,
    });

    expect(returned).toBe(path.join(inbox, 'export.zip'));
  });

  itOnUnix('refuses a parent folder that is a symlink out of the inbox', async () => {
    const { inbox, scratch } = await fixture();
    const outside = await tempDir('ci-acquire-outside-');

    await symlink(outside, path.join(inbox, 'linked'));
    await writeFile(path.join(scratch, 'export.zip'), 'bytes');

    await expect(
      returnInboxUnit({
        unitPath: path.join(scratch, 'export.zip'),
        sourcePath: path.join(inbox, 'linked', 'export.zip'),
        inboxDir: inbox,
        log,
      }),
    ).rejects.toBeInstanceOf(PathOutsideImportRootsError);
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(path.join(scratch, 'export.zip'), 'utf8')).toBe('bytes');
  });

  itOnUnix('makes no folder through such a symlink on the way to a deeper path', async () => {
    const { inbox, scratch } = await fixture();
    const outside = await tempDir('ci-acquire-outside-');

    await symlink(outside, path.join(inbox, 'linked'));
    await writeFile(path.join(scratch, 'export.zip'), 'bytes');

    await expect(
      returnInboxUnit({
        unitPath: path.join(scratch, 'export.zip'),
        sourcePath: path.join(inbox, 'linked', 'deeper', 'export.zip'),
        inboxDir: inbox,
        log,
      }),
    ).rejects.toBeInstanceOf(PathOutsideImportRootsError);
    expect(await readdir(outside)).toEqual([]);
  });

  it('never replaces a file that takes the name while it runs', async () => {
    const { inbox, scratch } = await fixture();
    const unit = path.join(scratch, 'export.zip');

    await writeFile(unit, 'the only copy');

    // The name is free when it is checked and taken by the time it is linked.
    let raced = false;
    const returned = await returnInboxUnit({
      unitPath: unit,
      sourcePath: path.join(inbox, 'export.zip'),
      inboxDir: inbox,
      log,
      linkImpl: async (from, to) => {
        if (!raced) {
          raced = true;
          await writeFile(path.join(inbox, 'export.zip'), 'arrived meanwhile');
        }

        const { link } = await import('node:fs/promises');

        return link(from, to);
      },
    });

    expect(path.basename(returned)).toBe('export (2).zip');
    expect(await readFile(path.join(inbox, 'export.zip'), 'utf8')).toBe('arrived meanwhile');
    expect(await readFile(returned, 'utf8')).toBe('the only copy');
  });

  it('does not place a second copy when an earlier return linked the unit and stopped', async () => {
    const { inbox, scratch } = await fixture();
    const unit = path.join(scratch, 'export.zip');
    const source = path.join(inbox, 'export.zip');

    await writeFile(unit, 'the only copy');
    // What a crash between the link and the scratch unlink leaves: the same
    // file under both names.
    await link(unit, source);

    const returned = await returnInboxUnit({ unitPath: unit, sourcePath: source, inboxDir: inbox, log });

    expect(returned).toBe(source);
    expect(await readdir(inbox)).toEqual(['export.zip']);
    await expect(stat(unit)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('comes back at the top level when a folder on its old path is a file now', async () => {
    const { inbox, scratch } = await fixture();
    const unit = path.join(scratch, 'export.zip');

    await writeFile(path.join(inbox, 'google'), 'a file where the folder was');
    await writeFile(unit, 'bytes');

    const returned = await returnInboxUnit({
      unitPath: unit,
      sourcePath: path.join(inbox, 'google', 'export.zip'),
      inboxDir: inbox,
      log,
    });

    expect(returned).toBe(path.join(inbox, 'export.zip'));
    expect(await readFile(returned, 'utf8')).toBe('bytes');
    expect(await readFile(path.join(inbox, 'google'), 'utf8')).toBe('a file where the folder was');
  });

  itOnUnix('comes back at the top level when a dangling symlink sits where its folder was', async () => {
    const { inbox, scratch } = await fixture();
    const unit = path.join(scratch, 'export.zip');

    await symlink(path.join(inbox, 'gone'), path.join(inbox, 'google'));
    await writeFile(unit, 'bytes');

    const returned = await returnInboxUnit({
      unitPath: unit,
      sourcePath: path.join(inbox, 'google', 'export.zip'),
      inboxDir: inbox,
      log,
    });

    expect(returned).toBe(path.join(inbox, 'export.zip'));
    expect(await readFile(returned, 'utf8')).toBe('bytes');
  });

  itOnUnix('places no second copy across disks when an earlier return stopped after the link', async () => {
    // Root ignores the folder mode, so the failed scratch unlink cannot be staged.
    if (process.getuid?.() === 0) {
      return;
    }

    const { inbox, scratch } = await fixture();
    const unit = path.join(scratch, 'export.zip');
    const crossDevice = async (): Promise<void> => {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    };

    await writeFile(unit, 'the only copy');

    // The copy is linked into place, then the scratch unlink fails.
    await chmod(scratch, 0o555);

    try {
      await expect(
        returnInboxUnit({
          unitPath: unit,
          sourcePath: path.join(inbox, 'export.zip'),
          inboxDir: inbox,
          log,
          linkImpl: crossDevice,
        }),
      ).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await chmod(scratch, 0o755);
    }

    const returned = await returnInboxUnit({
      unitPath: unit,
      sourcePath: path.join(inbox, 'export.zip'),
      inboxDir: inbox,
      log,
      linkImpl: crossDevice,
    });

    expect(returned).toBe(path.join(inbox, 'export.zip'));
    expect(await readdir(inbox)).toEqual(['export.zip']);
    expect(await readFile(returned, 'utf8')).toBe('the only copy');
    await expect(stat(unit)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('copies back across filesystems, deleting the scratch copy only after', async () => {
    const { inbox, scratch } = await fixture();
    const unit = path.join(scratch, 'export.zip');

    await writeFile(unit, 'bytes');

    const returned = await returnInboxUnit({
      unitPath: unit,
      sourcePath: path.join(inbox, 'export.zip'),
      inboxDir: inbox,
      log,
      linkImpl: async () => {
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      },
    });

    expect(returned).toBe(path.join(inbox, 'export.zip'));
    expect(await readFile(returned, 'utf8')).toBe('bytes');
    await expect(stat(unit)).rejects.toMatchObject({ code: 'ENOENT' });
    // The temp copy it linked into place is gone too.
    expect(await readdir(inbox)).toEqual(['export.zip']);
  });
});

describe('inboxUnitInScratch', () => {
  it('finds the unit where the acquire left it', async () => {
    const { inbox, scratch } = await fixture();

    await writeFile(path.join(scratch, 'export.zip'), 'bytes');

    expect(await inboxUnitInScratch(path.join(inbox, 'export.zip'), scratch)).toBe(
      path.join(scratch, 'export.zip'),
    );
  });

  it('finds it under the temp name when a crash split the two renames', async () => {
    const { inbox, scratch } = await fixture();

    await writeFile(path.join(scratch, '.acquiring-export.zip'), 'bytes');

    expect(await inboxUnitInScratch(path.join(inbox, 'export.zip'), scratch)).toBe(
      path.join(scratch, '.acquiring-export.zip'),
    );
  });

  it('finds the copy a split-mount acquire made when its last rename failed', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(source, 'bytes');

    await withInbox(inbox, async () => {
      await expect(
        acquireLocalUnit({
          sourcePath: source,
          scratchDir: scratch,
          sizeBytes: 5,
          log,
          renameImpl: async (from, to) => {
            if (from === source) {
              throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
            }

            if (to === path.join(scratch, 'export.zip')) {
              throw Object.assign(new Error('input/output error'), { code: 'EIO' });
            }

            return rename(from, to);
          },
        }),
      ).rejects.toMatchObject({ code: 'EIO' });
    });

    // The delete of the source had already run, so this is the only copy. A
    // discard has to find it to put it back.
    await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });

    const held = await inboxUnitInScratch(source, scratch);

    expect(held).not.toBeNull();
    expect(await readFile(held!, 'utf8')).toBe('bytes');
  });

  it('never counts a copy that was still being written', async () => {
    const { inbox, scratch } = await fixture();

    await writeFile(path.join(scratch, '.copying-export.zip'), 'by');

    expect(await inboxUnitInScratch(path.join(inbox, 'export.zip'), scratch)).toBeNull();
  });

  it('adds nothing from a dead copy fallback while the original is still in the inbox', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const copy = path.join(scratch, '.acquiring-export.zip');

    await writeFile(source, 'bytes');
    await writeFile(copy, 'by');

    expect(await inboxUnitInScratch(source, scratch)).toBe(copy);
    expect(await inboxStillHolds(source, copy)).toBe(true);
  });

  it('counts only the unit’s own name for a claim that says moved', async () => {
    // A temp name there was taken by a later retry, so it is not this unit.
    const { inbox, scratch } = await fixture();

    await writeFile(path.join(scratch, '.acquiring-export.zip'), 'a later export');
    await writeFile(path.join(scratch, '.copied-export.zip'), 'a later export');

    expect(await inboxUnitInScratch(path.join(inbox, 'export.zip'), scratch, { moved: true })).toBeNull();
  });

  it('finds nothing once an archive was unpacked and deleted', async () => {
    const { inbox, scratch } = await fixture();

    await writeFile(path.join(scratch, 'all.mbox'), 'mbox');

    expect(await inboxUnitInScratch(path.join(inbox, 'export.zip'), scratch)).toBeNull();
  });
});

/**
 * An acquire that stopped short of its last rename, then a different item under the same name in the
 * inbox. The copy in scratch is the only one left of the first item, and the new one is not it.
 */
describe('a stopped acquire, with another item under the name since', () => {
  it('keeps a file moved before the stop, and leaves the new file for a later run', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await withInbox(inbox, async () => {
      await writeFile(source, 'export AAAA');
      await acquireStoppedBeforeLastRename(source, scratch);
      // The same name and size, other bytes.
      await writeFile(source, 'export BBBB');

      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 11, log });

      expect(result.method).toBe('recovered');
      expect(await readFile(result.destPath, 'utf8')).toBe('export AAAA');
      expect(await readFile(source, 'utf8')).toBe('export BBBB');
    });
  });

  it('keeps a folder moved before the stop, though the new folder has the same names', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'takeout');

    await withInbox(inbox, async () => {
      await mkdir(path.join(source, 'Mail'), { recursive: true });
      await writeFile(path.join(source, 'Mail', 'all.mbox'), 'mail of 2025');
      await acquireStoppedBeforeLastRename(source, scratch);
      await mkdir(path.join(source, 'Mail'), { recursive: true });
      await writeFile(path.join(source, 'Mail', 'all.mbox'), 'mail of 2026');

      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 12, log });

      expect(await readFile(path.join(result.destPath, 'Mail', 'all.mbox'), 'utf8')).toBe('mail of 2025');
      expect(await readFile(path.join(source, 'Mail', 'all.mbox'), 'utf8')).toBe('mail of 2026');
    });
  });

  it('compares a large file to its last byte', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    // Past a whole number of blocks, so the last one read is short.
    const first = Buffer.alloc(3 * 1024 * 1024 + 5, 1);
    const later = Buffer.from(first);

    later[later.length - 1] = 2;

    await withInbox(inbox, async () => {
      await writeFile(source, first);
      await acquireStoppedBeforeLastRename(source, scratch);
      await writeFile(source, later);

      const result = await acquireLocalUnit({
        sourcePath: source,
        scratchDir: scratch,
        sizeBytes: null,
        log,
      });

      expect((await readFile(result.destPath)).equals(first)).toBe(true);
      expect((await readFile(source)).equals(later)).toBe(true);
    });
  });

  it('still scraps a large copy that stopped part way, with the whole file in the inbox', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const whole = Buffer.alloc(3 * 1024 * 1024, 1);

    await writeFile(source, whole);
    await writeFile(path.join(scratch, '.acquiring-export.zip'), whole.subarray(0, 1.5 * 1024 * 1024));

    await withInbox(inbox, async () => {
      expect(await inboxStillHolds(source, path.join(scratch, '.acquiring-export.zip'))).toBe(true);

      const result = await acquireLocalUnit({
        sourcePath: source,
        scratchDir: scratch,
        sizeBytes: null,
        log,
      });

      expect(result.method).toBe('rename');
      expect((await readFile(result.destPath)).equals(whole)).toBe(true);
    });
  });

  it.each([
    { stopped: 'between the two renames', splitMounts: false, name: '.acquiring-export.zip' },
    { stopped: 'after copying across filesystems', splitMounts: true, name: '.copied-export.zip' },
  ])('finds the only copy for a discard after a stop $stopped', async ({ splitMounts, name }) => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await withInbox(inbox, async () => {
      await writeFile(source, 'the first export');
      await acquireStoppedBeforeLastRename(source, scratch, { splitMounts });
      await writeFile(source, 'a later export');

      expect(await inboxUnitInScratch(source, scratch)).toBe(path.join(scratch, name));
      expect(await inboxStillHolds(source, path.join(scratch, name))).toBe(false);
    });
  });

  itOnUnix('does not take a link under the name for the file itself', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const unit = path.join(scratch, '.acquiring-export.zip');

    await writeFile(unit, 'the only copy');
    await symlink(unit, source);

    expect(await inboxStillHolds(source, unit)).toBe(false);
  });

  itOnUnix('stops, keeping both, when it cannot read what has the name now', async () => {
    // Root reads any file, so this cannot be set up for it.
    if (process.getuid?.() === 0) {
      return;
    }

    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');
    const copy = path.join(scratch, '.acquiring-export.zip');

    await writeFile(copy, 'bytes');
    await writeFile(source, 'bytes and more');
    await chmod(source, 0o000);

    await withInbox(inbox, async () => {
      await expect(
        acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log }),
      ).rejects.toMatchObject({ code: 'EACCES' });
    });

    expect(await readFile(copy, 'utf8')).toBe('bytes');
    // A discard cannot tell either, so it puts the copy back.
    expect(await inboxStillHolds(source, copy)).toBe(false);
  });

  it('takes nothing for a claim that says moved, once its unit was unpacked', async () => {
    const { inbox, scratch } = await fixture();
    const source = path.join(inbox, 'export.zip');

    await writeFile(path.join(scratch, 'all.mbox'), 'mail');
    await writeFile(source, 'a later export');

    await withInbox(inbox, async () => {
      await expect(
        acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log, moved: true }),
      ).rejects.toBeInstanceOf(UnitAlreadyTakenError);
    });

    expect(await readFile(source, 'utf8')).toBe('a later export');
    expect(await readdir(scratch)).toEqual(['all.mbox']);
  });
});

/**
 * The Windows desktop moved uploads/ onto a Docker volume, and a row an
 * earlier version wrote still names its upload in the old folder. That folder
 * (`<import.previousWorkDir>/uploads`) is one the importer owned, so it is a
 * staging area for taking such an upload. The rest of the old folder is not.
 */
describe('acquireLocalUnit with import.previousWorkDir set', () => {
  async function withPreviousWorkDir<T>(dir: string, run: () => Promise<T>): Promise<T> {
    const previous = config.import.previousWorkDir;

    (config.import as { previousWorkDir: string }).previousWorkDir = dir;

    try {
      return await withInbox(path.join(dir, 'inbox'), run);
    } finally {
      (config.import as { previousWorkDir: string }).previousWorkDir = previous;
    }
  }

  it('takes an upload an earlier version staged in the old uploads folder', async () => {
    const old = await realpath(await tempDir('ci-previous-work-'));
    const scratch = path.join(await realpath(await tempDir('ci-acquire-')), 'scratch');
    const source = path.join(old, 'uploads', 'drop-1', 'export.zip');

    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, 'bytes');

    await withPreviousWorkDir(old, async () => {
      const result = await acquireLocalUnit({ sourcePath: source, scratchDir: scratch, sizeBytes: 5, log });

      expect(await readFile(result.destPath, 'utf8')).toBe('bytes');
      await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it("still refuses a row naming the old scratch folder, which holds runs' files", async () => {
    const old = await realpath(await tempDir('ci-previous-work-'));
    const scratch = path.join(await realpath(await tempDir('ci-acquire-')), 'scratch');
    const victim = path.join(old, 'scratch', 'someone', 'run-1', 'export.zip');

    await mkdir(path.dirname(victim), { recursive: true });
    await writeFile(victim, 'theirs');

    await withPreviousWorkDir(old, async () => {
      await expect(
        acquireLocalUnit({ sourcePath: victim, scratchDir: scratch, sizeBytes: 6, log }),
      ).rejects.toBeInstanceOf(PathOutsideImportRootsError);
    });

    expect(await readFile(victim, 'utf8')).toBe('theirs');
  });
});
