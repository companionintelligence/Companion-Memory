/*
 * The parsers open files in a run's tree by name, and a name can be a symlink
 * to anything the API can read: another account's archives, or the process's
 * own environment. A unit comes from a folder that other host users can write
 * to, and a rename keeps every folder's owner and mode. So a folder someone
 * else controls may hold a link this process cannot remove, or gain one after
 * it was checked.
 *
 * Nothing is parsed, then, unless this process controls every folder in the
 * tree, nobody else can write to any of them, and none holds anything but files
 * and folders. Each folder is locked BEFORE it is listed, so nothing can be
 * added between the two.
 */
import { constants, type Dirent, type Stats } from 'node:fs';
import { access, chmod, chown, lstat, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

/** Group and world write: what lets someone else add to or replace what a folder holds. */
const OTHERS_WRITE = 0o022;

/** Raised when a staged unit cannot be made safe to read. */
export class UnsafeUnitError extends Error {
  constructor(message: string) {
    super(`Cannot import this safely: ${message}`);
    this.name = 'UnsafeUnitError';
  }
}

/** What a user can do about a folder that is someone else's. */
const REMEDY = 'Import it as a .zip file instead, or give it to the user the server runs as.';

/**
 * Set `dir`'s mode, which also shows that this process controls it.
 *
 * Asked this way rather than by comparing uids: only a folder's owner (or root)
 * may change its mode, and a Mac's bind mount reports its own owner for every
 * folder. Root may change any mode, so for root the uid decides.
 */
export async function setModeOfOwnFolder(
  dir: string,
  mode: number,
  owner: number,
  label: string,
): Promise<void> {
  const refusal = () =>
    new UnsafeUnitError(
      `"${label}" belongs to another user on the server, who could change it while it is read. ${REMEDY}`,
    );

  if (process.geteuid?.() === 0 && owner !== 0) {
    throw refusal();
  }

  try {
    await chmod(dir, mode);
  } catch (err: unknown) {
    const { code } = err as NodeJS.ErrnoException;

    // Anything else, a read-only drive above all, says its own piece.
    if (code === 'EPERM' || code === 'EACCES') {
      throw refusal();
    }

    throw err;
  }
}

interface Walk {
  root: string;
  /** Remove what is neither a file nor a folder. Off while the unit is still in its staging area. */
  remove: boolean;
  /** Folders whose mode or owner was changed, as each was before. */
  changed: Array<{ dir: string; mode: number; uid: number; gid: number }>;
  links: number;
}

/**
 * Lock a unit while it is still in its staging area, so a refusal leaves it
 * where its owner can change it. Changes nothing it keeps when it throws.
 * Returns how to give the modes back, for a unit that is not taken after all.
 */
export async function lockUnit(unitPath: string): Promise<() => Promise<void>> {
  const state: Walk = { root: unitPath, remove: false, changed: [], links: 0 };
  const unlock = async () => {
    for (const { dir, mode, uid, gid } of [...state.changed].reverse()) {
      await chmod(dir, mode).catch(() => undefined);

      if (process.geteuid?.() === 0) {
        await chown(dir, uid, gid).catch(() => undefined);
      }
    }
  };

  try {
    await check(unitPath, state);
  } catch (err) {
    await unlock();
    throw err;
  }

  return unlock;
}

/**
 * Make a tree the importer owns safe for the parsers, or throw. Links, pipes,
 * sockets and devices are removed. Returns how many links there were.
 */
export async function sealTree(root: string): Promise<{ links: number }> {
  const state: Walk = { root, remove: true, changed: [], links: 0 };

  await check(root, state);

  return { links: state.links };
}

/** A unit is a file or a folder. A file's own mode does not matter: it cannot lead elsewhere. */
async function check(root: string, state: Walk): Promise<void> {
  const stats = await lstat(root);

  if (stats.isFile()) {
    return;
  }

  if (!stats.isDirectory()) {
    throw new UnsafeUnitError(`"${path.basename(root)}" is not a file or a folder. Import it again.`);
  }

  await walk(root, stats, state);
}

async function walk(dir: string, stats: Stats, state: Walk): Promise<void> {
  const label = path.relative(state.root, dir) || path.basename(dir);
  const before = stats.mode & 0o7777;
  const locked = before & ~OTHERS_WRITE;
  let owner = stats.uid;

  // Root can chmod anyone's folder, which would leave its owner in charge of it.
  // A server running as root takes the folder instead.
  if (process.geteuid?.() === 0 && owner !== 0) {
    await chown(dir, 0, stats.gid);
    owner = 0;
  }

  await setModeOfOwnFolder(dir, locked, owner, label);

  if (locked !== before || owner !== stats.uid) {
    state.changed.push({ dir, mode: before, uid: stats.uid, gid: stats.gid });
  }

  if (((await lstat(dir)).mode & OTHERS_WRITE) !== 0) {
    throw new UnsafeUnitError(
      `the drive "${label}" is on does not keep its permissions, so others could change it while it is read. ${REMEDY}`,
    );
  }

  // Without search permission nothing in it can be opened, so there is nothing to check.
  if (!(await canSearch(dir))) {
    return;
  }

  let entries: Dirent[];

  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    // Searchable but not listable: a name guessed from an export's layout would still open.
    throw new UnsafeUnitError(`"${label}" cannot be listed, so what it holds cannot be checked. ${REMEDY}`);
  }

  for (const entry of entries) {
    const child = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await walk(child, await lstat(child), state);
    } else if (!entry.isFile() && state.remove) {
      await removeFrom(dir, child, label);

      if (entry.isSymbolicLink()) {
        state.links += 1;
      }
    }
  }
}

/** Unlink `child`, giving this user write permission on its folder first if it lacks it. */
async function removeFrom(dir: string, child: string, label: string): Promise<void> {
  try {
    await unlink(child);

    return;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }

    // A folder that is ours but read-only. Others cannot write it: it was locked.
  }

  try {
    await chmod(dir, ((await lstat(dir)).mode & 0o7777) | 0o200);
    await unlink(child);
  } catch {
    throw new UnsafeUnitError(`a link in "${label}" cannot be removed. ${REMEDY}`);
  }
}

async function canSearch(dir: string): Promise<boolean> {
  try {
    await access(dir, constants.X_OK);

    return true;
  } catch {
    return false;
  }
}
