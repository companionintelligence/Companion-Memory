import { createHash } from 'node:crypto';
import { constants as fsConstants, lstatSync, type Stats } from 'node:fs';
import {
  access,
  chmod,
  chown,
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';

import { freeBytesAt } from '../archive/unpack';
import { digestFile } from '../staging/contentDigest';

import { resolveWithinRoots, resolveWithinStaging } from './importRoots';

/**
 * How the unit ended up in scratch. `rename` is the designed case (inbox and
 * scratch share a filesystem); `copy` is the EXDEV fallback; `recovered` means
 * a previous attempt already got it there and this call only had to notice.
 */
export type AcquireMethod = 'rename' | 'copy' | 'recovered';

export interface AcquireLocalUnitInput {
  /** Realpath of the source, recorded inside a staging area at claim time. */
  sourcePath: string;
  /** The run's scratch directory. */
  scratchDir: string;
  /** Advisory size of the unit, for the copy-fallback disk preflight. */
  sizeBytes: number | null;
  log: (message: string) => void;
  /**
   * Whether the claim already says `moved`. The unit is then in scratch, and
   * whatever has the source's name now is something else: nothing is taken
   * from the staging areas.
   */
  moved?: boolean;
  /**
   * Whether the run still holds its claim, asked after a cross-filesystem copy
   * and before the source is deleted. A cancel releases the claim while the
   * copy runs, and a released unit is the user's again: it stays where it is
   * and the copy is dropped. Absent means the claim is not re-checked.
   */
  stillClaimed?: () => Promise<boolean>;
  /** Test seam: overrides the filesystem rename to simulate EXDEV. */
  renameImpl?: typeof rename;
}

/** What a move across filesystems copied but could not delete from where it was. */
export interface LeftInSource {
  /** The entry the delete stopped on, relative to the folder the unit is in. */
  entry: string;
  /** Why, in words for the person who put it there. */
  reason: string;
}

/** The claim was released (the run was cancelled) while the unit was being copied. */
export class ClaimReleasedDuringCopyError extends Error {
  constructor(name: string) {
    super(`The import was cancelled while ${name} was being copied, so it was left where it was.`);
    this.name = 'ClaimReleasedDuringCopyError';
  }
}

/** The claim says `moved`, and the unit is no longer in scratch under its own name. */
export class UnitAlreadyTakenError extends Error {
  constructor(name: string) {
    super(
      `This import already took ${name} into its working files, where it is no longer whole. ` +
        `Anything with that name now was left alone: rename it to import it.`,
    );
    this.name = 'UnitAlreadyTakenError';
  }
}

export class InsufficientScratchSpaceError extends Error {
  constructor(needed: number, free: number) {
    super(
      `Not enough disk space to copy this unit into the import's working area: ` +
        `about ${Math.ceil(needed / 1e9)}GB needed, ${Math.floor(free / 1e9)}GB free. ` +
        `Free space and retry the stage.`,
    );
    this.name = 'InsufficientScratchSpaceError';
  }
}

/** The mode bit `fs.constants` does not name: in such a folder only an owner may move an entry. */
const STICKY_BIT = 0o1000;

/**
 * Why the `rename` in {@link acquireLocalUnit} could not take this unit out of
 * its folder, in words for the person who put it there, or null when it can.
 *
 * Asked before a unit is offered or started. The API runs as an unprivileged
 * user, so a folder copied in by another owner can be readable and still not
 * movable. A `rename` needs:
 *
 *  - write and search permission on the folder the unit is leaving;
 *  - in a sticky folder, as the inbox's own folders are, that the server owns
 *    the unit or the folder, a rule `access` does not apply;
 *  - for a directory, write permission on the directory itself, whose `..`
 *    entry changes. A file's own mode does not matter.
 */
export async function whyUnitCannotMove(unitPath: string): Promise<string | null> {
  const parent = path.dirname(unitPath);
  const blocked = await whyNotWritable(parent, fsConstants.W_OK | fsConstants.X_OK, 'the folder it is in');

  if (blocked != null) {
    return blocked;
  }

  const unit = await lstatOrNull(unitPath);
  const folder = await stat(parent).catch(() => null);

  // Gone since it was listed: nothing to say, and the start finds that out.
  if (unit == null || folder == null) {
    return null;
  }

  const user = process.geteuid?.();
  const sticky = (folder.mode & STICKY_BIT) !== 0;

  if (sticky && user != null && user !== 0 && unit.uid !== user && folder.uid !== user) {
    return 'it belongs to another user, and only its owner can move it out of that folder';
  }

  return unit.isDirectory() ? whyNotWritable(unitPath, fsConstants.W_OK, 'it') : null;
}

/** Null when `target` may be written to or has gone, otherwise why not, calling it `name`. */
async function whyNotWritable(target: string, mode: number, name: string): Promise<string | null> {
  try {
    await access(target, mode);

    return null;
  } catch (err: unknown) {
    const { code } = err as NodeJS.ErrnoException;

    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }

    if (code === 'EROFS') {
      return 'it is on a read-only drive';
    }

    if (code === 'EACCES' || code === 'EPERM') {
      return `the server does not have permission to write to ${name}`;
    }

    return `it cannot be moved (${code ?? 'unknown error'})`;
  }
}

/**
 * Move a staged source (an upload's staged copy, or an inbox unit) into the
 * run's scratch — the acquisition half of every import, and the ONLY code
 * that mutates the staging areas.
 *
 * The move is transactional per unit, built from two renames through a
 * deterministic temp name:
 *
 *   1. `rename(source, tmp)` — atomic on one filesystem.
 *   2. `rename(tmp, dest)` — same-filesystem, atomic finalize.
 *
 * On EXDEV the first rename becomes a copy into `copying`, which is renamed to
 * `copied` once it is whole. Only then is `source` deleted, and the finalize is
 * `rename(copied, dest)`. A delete that fails with an error (a folder the
 * server cannot write) does not stop the move: `copied` has everything, so it
 * is finalized, and `leftInSource` says what stayed behind.
 *
 * All the names derive from durable state (the claim's `source_path` and the
 * run's scratch dir), so a retry after any crash can look at the filesystem
 * and finish the story:
 *
 *   - `dest` exists      → a previous attempt finalized; nothing to do.
 *   - claim `moved`      → and no `dest`: the unit was taken and then unpacked.
 *                          Fail, taking nothing: what has the source's name now
 *                          would be unpacked over what came out of the first.
 *   - `copied` exists    → the copy finished and the delete may have stopped
 *                          part way, so this may be the only whole unit:
 *                          finalize it. What is left of `source` stays.
 *   - `copying` exists   → a copy died mid-write. With the `source` there, it
 *                          is intact: scrap `copying` and start over. Without
 *                          it the stage fails and the partial copy is kept.
 *   - `tmp`, no `source` → the first rename landed and the finalize did not;
 *                          finish the second rename.
 *   - `tmp` AND `source` → a release that copied under this name left it, or
 *                          the first rename landed and something new has the
 *                          name since. Scrap it only if `source` has every
 *                          byte in it. Otherwise it may be the only whole
 *                          copy: finalize it.
 *
 * A NEW same-named unit dropped into the inbox between a crash and the retry
 * is deliberately left alone when `dest` or `copied` already exists, or when it
 * lacks any byte `tmp` has: this run's bytes are the ones that reached scratch,
 * and the newcomer is a different unit for a later batch. Do not "fix" those
 * branches into a re-move — that would import someone's fresh copy under a
 * finished claim.
 *
 * Defense in depth: the source is re-resolved against the inbox immediately
 * before the mutation, even though the claim already validated it — a
 * `staged_sources` row edited to point elsewhere must be refused HERE, at the
 * site that moves and deletes, not only at enqueue.
 */
export async function acquireLocalUnit(
  input: AcquireLocalUnitInput,
): Promise<{ destPath: string; method: AcquireMethod; leftInSource?: LeftInSource }> {
  const doRename = input.renameImpl ?? rename;
  const name = path.basename(input.sourcePath);
  const destPath = path.join(input.scratchDir, name);
  const tmpPath = path.join(input.scratchDir, `.acquiring-${name}`);
  const copyingPath = path.join(input.scratchDir, `.copying-${name}`);
  const copiedPath = path.join(input.scratchDir, `.copied-${name}`);

  await mkdir(input.scratchDir, { recursive: true });

  if (await exists(destPath)) {
    input.log(`acquire: ${name} already in scratch from a previous attempt`);

    return { destPath, method: 'recovered' };
  }

  if (input.moved) {
    throw new UnitAlreadyTakenError(name);
  }

  if (await exists(copiedPath)) {
    // The copy was whole before the delete of the source began, and that delete
    // may have stopped part way. Never copy over it from what is left.
    input.log(`acquire: keeping the finished copy of ${name} from a previous attempt`);
    await doRename(copiedPath, destPath);

    return { destPath, method: 'recovered' };
  }

  if (await exists(tmpPath)) {
    if (await stillHolds(input.sourcePath, tmpPath)) {
      // An earlier release's copy that died mid-write. The source has all of
      // it, so the partial copy is garbage.
      input.log(`acquire: scrapping partial copy of ${name} and starting over`);
      await rm(tmpPath, { recursive: true, force: true });
    } else {
      // The first rename landed and the finalize did not. Or an earlier release
      // started deleting the source with the whole copy still under this name.
      input.log(`acquire: finishing interrupted move of ${name}`);
      await doRename(tmpPath, destPath);

      return { destPath, method: 'recovered' };
    }
  }

  // Refuses anything outside the staging areas the importer owns (inbox and
  // uploads) — including a row whose path was tampered with after the claim.
  // Throws PathOutsideImportRootsError, which fails the stage without
  // touching the filesystem.
  const resolved = await resolveWithinStaging(input.sourcePath);

  // A copy that died mid-write. Nothing is deleted before a copy has been
  // renamed to `copied`, so the source, which is there, is whole. It goes
  // before either move, or the parsers would read it beside the unit.
  await rm(copyingPath, { recursive: true, force: true });

  try {
    await doRename(resolved, tmpPath);
    await doRename(tmpPath, destPath);

    return { destPath, method: 'rename' };
  } catch (err: unknown) {
    if ((err as { code?: string }).code !== 'EXDEV') {
      throw err;
    }
  }

  // The inbox and scratch are on different filesystems (an operator split the
  // mounts). Copy, then delete the source ONLY after the copy completed — the
  // ordering is the entire guarantee here.
  const needed = Math.ceil((input.sizeBytes ?? (await stat(resolved)).size) * 1.1);
  const free = freeBytesAt(input.scratchDir);

  if (free != null && free < needed) {
    throw new InsufficientScratchSpaceError(needed, free);
  }

  input.log(`acquire: inbox and scratch are on different filesystems; copying ${name}`);

  const original = await lstat(resolved);

  // Symlinks are skipped rather than followed: the scan never offers them,
  // and a link inside a unit must not smuggle outside bytes into scratch.
  await cp(resolved, copyingPath, {
    recursive: true,
    dereference: false,
    filter: (src) => !isSymlink(src),
  });

  // `cp` makes the copy as the API's user (root in the container). A file
  // unit keeps its owner here as a rename would have kept it, because a
  // discard copies this file back into the inbox with this owner. Left as
  // root, the host user could not rename or delete it in the sticky inbox.
  if (original.isFile()) {
    await chown(copyingPath, original.uid, original.gid).catch(() => undefined);
  }

  // A copy can take minutes, and a cancel in that time releases the claim. The
  // source is then the user's again, so it must not be deleted.
  if (input.stillClaimed != null && !(await input.stillClaimed())) {
    await rm(copyingPath, { recursive: true, force: true });
    throw new ClaimReleasedDuringCopyError(name);
  }

  // Recorded on disk before anything is deleted. A delete that stops part way
  // (a crash, an entry the server cannot remove) leaves this the only whole
  // copy, and under this name no retry scraps it.
  await doRename(copyingPath, copiedPath);

  let leftInSource: LeftInSource | undefined;

  try {
    await rm(resolved, { recursive: true, force: true });
  } catch (err: unknown) {
    // The copy is whole, so the run goes on with it. Failing the stage would
    // release the claim, and a retry would find no source and strand the copy.
    leftInSource = whatStayed(resolved, err);
    input.log(`acquire: could not remove ${leftInSource.entry}: ${leftInSource.reason}`);
  }

  await doRename(copiedPath, destPath);

  return { destPath, method: 'copy', leftInSource };
}

/** Where a failed delete of `unitPath` stopped, and why. */
function whatStayed(unitPath: string, err: unknown): LeftInSource {
  const { code, path: stoppedAt } = err as NodeJS.ErrnoException;
  let reason = `it could not be removed (${code ?? 'unknown error'})`;

  if (code === 'EACCES' || code === 'EPERM') {
    reason = 'the server does not have permission to remove it';
  } else if (code === 'EROFS') {
    reason = 'it is on a read-only drive';
  }

  return { entry: path.relative(path.dirname(unitPath), stoppedAt ?? unitPath), reason };
}

/**
 * Where an inbox unit is in its run's scratch, if it may be whole there.
 *
 * `acquireLocalUnit` leaves it at `<scratchDir>/<name>`, even when it could not
 * delete the original, which {@link returnInboxUnit} then finds in the inbox.
 * Stopped before that last rename, the unit is at the `copied` name or the temp
 * name: ask {@link inboxStillHolds} about one of those. Something merely having
 * the unit's name in the inbox says nothing, since it may have arrived later. A
 * copy still being written never counts. For a claim that says `moved`, only
 * the first name does: a retry took whatever is under the others.
 */
export async function inboxUnitInScratch(
  sourcePath: string,
  scratchDir: string,
  { moved = false }: { moved?: boolean } = {},
): Promise<string | null> {
  const name = path.basename(sourcePath);

  for (const held of moved ? [name] : [name, `.copied-${name}`, `.acquiring-${name}`]) {
    const heldPath = path.join(scratchDir, held);

    if (await exists(heldPath)) {
      return heldPath;
    }
  }

  return null;
}

/**
 * Whether the inbox already has all of a unit found under a temp name, so there
 * is nothing to put back: the original was never deleted, or the copy stopped
 * part way. Another item that has taken the name does not have all of it. Reads
 * both, which for a large unit takes a while.
 */
export async function inboxStillHolds(sourcePath: string, unitPath: string): Promise<boolean> {
  if (path.basename(unitPath) === path.basename(sourcePath)) {
    return false;
  }

  // When it cannot tell, the unit goes back, beside whatever is there.
  return stillHolds(sourcePath, unitPath).catch(() => false);
}

export interface ReturnInboxUnitInput {
  /** The unit in the run's scratch, from {@link inboxUnitInScratch}. A file. */
  unitPath: string;
  /** The claim's `source_path`: where the unit was when the run took it. */
  sourcePath: string;
  /** The owner's inbox. The unit goes back under it and nowhere else. */
  inboxDir: string;
  log: (message: string) => void;
  /** Test seam: overrides the filesystem link to simulate EXDEV. */
  linkImpl?: typeof link;
}

/**
 * Put an inbox FILE back where its run took it from: the reverse of
 * {@link acquireLocalUnit}, for a run that is being discarded.
 *
 * The unit was the user's only copy, acquired by rename, so a discard must not
 * delete it with the scratch tree. It goes back to its own path in the inbox,
 * or beside it as `name (2).ext` when something has taken that name since.
 * Nothing in the inbox is ever overwritten: the file is placed with `link`,
 * which fails rather than replaces. Only then is it unlinked from scratch. A
 * plain `rename` would silently replace a file written into the inbox between
 * the name check and the move.
 *
 * A file already at that path with the same bytes counts as returned: it is
 * the original an acquire could not delete, and a second copy beside it would
 * be no use to anyone.
 *
 * Files only. A directory unit is changed in place by the unpack (nested
 * archives expanded and deleted, rejects quarantined), so it is not the folder
 * the user dropped any more. The caller refuses it.
 *
 * The target is re-resolved against the owner's inbox before anything moves,
 * as the acquire re-resolves its source: a `source_path` that no longer lies
 * under this inbox (an edited row, a folder moved since) comes back at the
 * inbox's top level under its own name instead. Folders it has to recreate get
 * the inbox's own `1777`, so the host user can still manage them.
 *
 * Returns the path the unit now has.
 */
export async function returnInboxUnit(input: ReturnInboxUnitInput): Promise<string> {
  const doLink = input.linkImpl ?? link;
  const unit = await lstat(input.unitPath);

  if (!unit.isFile()) {
    throw new Error(`${input.unitPath} is not a file. Only a file unit goes back to the inbox`);
  }

  const relative = path.relative(input.inboxDir, input.sourcePath);
  const underInbox = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  const topLevel = path.join(input.inboxDir, path.basename(input.sourcePath));
  let wanted = underInbox ? path.join(input.inboxDir, relative) : topLevel;

  await ensureInboxFolder(input.inboxDir);

  // The deepest folder that exists is checked BEFORE anything is created, so a
  // symlink out of the inbox cannot have folders made through it. The
  // parent is checked again after, on where it leads.
  let missing: string[] = [];
  let existing = path.dirname(wanted);

  // `lstat`, so a dangling symlink where a folder was stops the walk here
  // rather than reading as missing and failing every `mkdir` after it.
  while ((await lstatOrNull(existing)) == null && existing !== input.inboxDir) {
    missing.unshift(existing);
    existing = path.dirname(existing);
  }

  // A folder on the way that is a file now (`google/` replaced by a file of
  // that name, or by a dangling symlink) cannot hold the unit. The link
  // would fail with ENOTDIR on every retry, so the unit goes to the inbox's
  // top level instead.
  if (!(await isDirectory(existing))) {
    wanted = topLevel;
    missing = [];
    existing = input.inboxDir;
  }

  await resolveWithinRoots(existing, [input.inboxDir]);

  for (const dir of missing) {
    await ensureInboxFolder(dir);
  }

  const parent = await resolveWithinRoots(path.dirname(wanted), [input.inboxDir]);
  const name = path.basename(wanted);
  // Tagged with this unit's path, for the copy across filesystems below.
  const tag = createHash('sha256').update(input.unitPath).digest('hex').slice(0, 12);
  const tmpPath = path.join(parent, `.returning-${tag}-${name}`);
  const inPlace = path.join(parent, name);

  if (await alreadyHolds(inPlace, input.unitPath)) {
    await rm(input.unitPath, { force: true });
    // An earlier attempt for this unit may have stopped with its temp still there.
    await rm(tmpPath, { force: true });
    input.log(`return: ${name} is already in the inbox`);

    return inPlace;
  }

  try {
    const target = await linkUnderFreeName(doLink, input.unitPath, parent, name);

    await rm(input.unitPath, { force: true });
    input.log(`return: ${path.basename(input.unitPath)} moved back to the inbox as ${target}`);

    return target;
  } catch (err: unknown) {
    if ((err as { code?: string }).code !== 'EXDEV') {
      throw err;
    }
  }

  // The split-mount case the acquire copies across. The copy goes to a temp
  // name beside the target and is linked into place only once it is whole, so
  // a disk filling up mid-copy leaves a temp file, never a truncated file under
  // the user's own name.
  //
  // The temp name is tagged with this unit's path, so a retry sees only what an
  // earlier attempt for this same unit left. A temp still linked under a second
  // name was whole when that attempt linked it into place and stopped. Linking
  // it again finds that name as done (see linkUnderFreeName). A fresh copy is a
  // different file and would land beside it as `name (2)`.
  input.log(`return: inbox and scratch are on different filesystems; copying ${name}`);

  const leftover = await lstatOrNull(tmpPath);

  if (leftover == null || !leftover.isFile() || leftover.nlink < 2) {
    await rm(tmpPath, { force: true });
    await copyFile(input.unitPath, tmpPath, fsConstants.COPYFILE_EXCL);
    // The copy is made by the API's user (root in the container). In the
    // inbox's sticky 1777 folders only a file's owner can rename or delete it,
    // so the copy takes the scratch file's owner, which the acquire kept from
    // the inbox file whether it renamed or copied it.
    await chown(tmpPath, unit.uid, unit.gid).catch(() => undefined);
  }

  const target = await linkUnderFreeName(link, tmpPath, parent, name);

  // Scratch before the temp. If the scratch unlink fails, the temp is still
  // linked here for the retry to recognise.
  await rm(input.unitPath, { force: true });
  await rm(tmpPath, { force: true });

  return target;
}

/** Whether `target` is a file, not a link to one, with the same bytes as the file `unit`. */
async function alreadyHolds(target: string, unit: string): Promise<boolean> {
  const [there, ours] = await Promise.all([lstatOrNull(target), lstatOrNull(unit)]);

  if (there == null || ours == null || !there.isFile() || there.size !== ours.size) {
    return false;
  }

  // Null for a file too large to fingerprint, which then goes back beside this one.
  const [theirs, mine] = await Promise.all([digestFile(target), digestFile(unit)]);

  return theirs != null && theirs.sha256 === mine?.sha256;
}

/** `mkdir` plus the inbox's `1777`, as `ImportInboxService` makes its folders. */
async function ensureInboxFolder(dir: string): Promise<void> {
  if (await exists(dir)) {
    return;
  }

  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o1777).catch(() => undefined);
}

/** Archive suffixes that are one extension, so a renamed copy reads `x (2).tar.gz`. */
const COMPOUND_EXTENSIONS = ['.tar.gz', '.tar.bz2', '.tar.xz', '.tar.zst'];

/**
 * Link `from` into `dir` as `name`, or as the first `name (n)` nothing uses
 * yet. `link` refuses an existing name with EEXIST instead of replacing it,
 * so a file that appears in the inbox while this runs moves the unit to the
 * next name rather than being lost.
 *
 * A name already linked to `from` itself counts as done: an earlier return
 * that linked the unit and then crashed or failed before unlinking scratch,
 * or a second discard racing this one. Taking the next name there would put
 * the same file in the inbox twice.
 */
async function linkUnderFreeName(
  doLink: typeof link,
  from: string,
  dir: string,
  name: string,
): Promise<string> {
  const lower = name.toLowerCase();
  const compound = COMPOUND_EXTENSIONS.find((ext) => lower.endsWith(ext));
  const ext = compound != null ? name.slice(-compound.length) : path.extname(name);
  const stem = ext === '' ? name : name.slice(0, -ext.length);
  const source = await lstat(from);

  for (let n = 1; n < 1000; n++) {
    const candidate = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    let taken = await lstatOrNull(candidate);

    if (taken == null) {
      try {
        await doLink(from, candidate);

        return candidate;
      } catch (err: unknown) {
        if ((err as { code?: string }).code !== 'EEXIST') {
          throw err;
        }
      }

      taken = await lstatOrNull(candidate);
    }

    if (taken != null && taken.dev === source.dev && taken.ino === source.ino) {
      return candidate;
    }
  }

  throw new Error(`No free name for ${name} in ${dir}: ${stem} (2)${ext} to (999) are all taken`);
}

/**
 * Whether `source` has everything `copy` has, so that deleting `copy` loses
 * nothing: the same names and kinds, the same link targets, and every byte of
 * each file from its start. So a copy that stopped part way passes, as does
 * anything that only adds to one; a missing entry or a different byte does
 * not. Throws when something there cannot be read.
 */
async function stillHolds(source: string, copy: string): Promise<boolean> {
  const original = await lstatIfThere(source);
  const copied = await lstat(copy);

  if (original == null || (original.mode & fsConstants.S_IFMT) !== (copied.mode & fsConstants.S_IFMT)) {
    return false;
  }

  // One file under two names, which needs no reading.
  if (original.dev === copied.dev && original.ino === copied.ino) {
    return true;
  }

  if (copied.isDirectory()) {
    for (const entry of await readdir(copy)) {
      if (!(await stillHolds(path.join(source, entry), path.join(copy, entry)))) {
        return false;
      }
    }

    return true;
  }

  if (copied.isSymbolicLink()) {
    return (await readlink(source)) === (await readlink(copy));
  }

  if (!copied.isFile()) {
    return true;
  }

  return original.size >= copied.size && (await startsWith(source, copy, copied.size));
}

const COMPARE_CHUNK_BYTES = 1024 * 1024;

/** Whether the file `whole` begins with the `length` bytes of the file `part`. Stops at a difference. */
async function startsWith(whole: string, part: string, length: number): Promise<boolean> {
  // A link put at the name since it was looked at must not stand in for the file.
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
  const wholeFile = await open(whole, flags);

  try {
    const partFile = await open(part, flags);

    try {
      const expected = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, length));
      const actual = Buffer.allocUnsafe(expected.length);

      for (let position = 0; position < length; position += expected.length) {
        const wanted = Math.min(expected.length, length - position);

        if (
          !(await readExactly(partFile, expected, wanted, position)) ||
          !(await readExactly(wholeFile, actual, wanted, position)) ||
          !actual.subarray(0, wanted).equals(expected.subarray(0, wanted))
        ) {
          return false;
        }
      }

      return true;
    } finally {
      await partFile.close();
    }
  } finally {
    await wholeFile.close();
  }
}

/** Read `length` bytes of `file` from `position` into `buffer`. False when the file ends first. */
async function readExactly(
  file: FileHandle,
  buffer: Buffer,
  length: number,
  position: number,
): Promise<boolean> {
  let filled = 0;

  while (filled < length) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled);

    if (bytesRead === 0) {
      return false;
    }

    filled += bytesRead;
  }

  return true;
}

/** What is at `target`, or null when nothing is. Throws when that cannot be told. */
async function lstatIfThere(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (err: unknown) {
    const { code } = err as NodeJS.ErrnoException;

    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }

    throw err;
  }
}

/** What is at `target`, a dangling symlink included (which `stat` would miss), or null. */
async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch {
    return null;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);

    return true;
  } catch {
    return false;
  }
}

function isSymlink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}
