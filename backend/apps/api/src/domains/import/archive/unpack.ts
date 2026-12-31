/*
 * Unzip-on-ingest. Real exports arrive as .zip (amazon "Your Orders.zip",
 * twitter, facebook, Google Takeout splits, …). Importers operate on the
 * unpacked tree, so we expand every archive found in a staging directory before
 * recognition. By default the original zip is kept (idempotent via a sibling
 * `.unpacked` marker); the unpack stage passes `deleteArchives` so each staged
 * copy is reclaimed the moment everything in it is out — a 350GB Takeout used
 * to hold zips + extracted tree simultaneously (~650GB transient) and ENOSPC'd
 * a 500GB-free disk mid-import.
 *
 * adm-zip buffers the whole archive in memory and has no ZIP64 support, so it
 * silently FAILS on the multi-GB archives real exports ship as (Google Takeout
 * splits run 40-50GB; an Apple "Photos Library" zip is ~35GB) — which is how
 * ~200GB of a real export once imported as 0 items. Large archives therefore
 * stream through the system `unzip` instead. Google Takeout also wraps every
 * category in a top-level `Takeout/` folder; we flatten it up so the
 * per-category importers see `Mail/`, `Google Photos/`, … at the level they
 * recognize.
 *
 * This is the RECURSIVE pass over a whole tree. The guarded single-archive
 * expansion of freshly-uploaded, untrusted bytes lives in `./extract`, which
 * adds zip-slip and size caps this pass does not need — by the time this runs,
 * the drop has already been through those guards.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import AdmZip from 'adm-zip';

import config from '@ci/configuration';

import {
  ArchiveEscapeError,
  assertEntryInside,
  assertParentInside,
  existsNoFollow,
  stripListedSymlinks,
} from './containment';
import { systemExtract, systemExtractAvailable, type SystemExtractOptions } from './systemExtract';
import { isTakeoutExport, mergeFolder, takeoutExportOf } from './takeoutParts';

export interface UnpackResult {
  archive: string;
  files: number;
  method: 'adm-zip' | 'system-unzip';
  /** Why some of its files are missing. Absent when all of them came out. */
  incomplete?: string;
}

export interface UnpackOptions {
  /**
   * Delete each archive once EVERYTHING in it is out (and write no `.unpacked`
   * marker — a gone zip can't be re-extracted). Pass ONLY for paths the
   * importer owns (a run's scratch directory), never for a user-supplied path:
   * scratch is consume-and-delete territory anyway (the whole path is reclaimed
   * after the run), this just reclaims each zip's bytes ~an import earlier,
   * halving the peak disk a big export needs. An archive of which anything
   * stayed behind is kept (and gets no marker): it can be the only copy, and a
   * retry — e.g. after freeing disk — picks up where it left off.
   */
  deleteArchives?: boolean;
  /**
   * Called once per archive that could not be read, or did not come out whole
   * (see {@link RejectedArchive}), so the caller can surface it: the unpack stage
   * folds them into the run's ledger. Purely a reporting hook — the archive is
   * kept and the unpack continues either way.
   */
  onRejected?: (rejected: RejectedArchive) => void;
  /**
   * Progress, once before the first extraction (`done` 0, so "0 of 72" shows
   * the moment the preflight finishes) and once after each archive settles —
   * extracted OR skipped, so `done` always reaches `total`. Awaited between
   * archives, which is also the extraction loop's only yield to the event
   * loop: without it a synchronous 72-archive run would starve every pending
   * I/O until the end, progress writes included.
   */
  onProgress?: (progress: UnpackProgress) => void | Promise<void>;
}

/** One tick of {@link UnpackOptions.onProgress}. */
export interface UnpackProgress {
  /** Archives settled so far (extracted or skipped). */
  done: number;
  /** Archives the preflight admitted. */
  total: number;
  /** Basename of the archive about to extract; absent on the final tick. */
  current?: string;
}

/** An archive that could not be read, or not all of it, and why. */
export interface RejectedArchive {
  /** Where the archive was when it failed (its original staged path). */
  archive: string;
  /**
   * Where it is now: `<dir>/.rejected/<name>`, out of sight of the importers,
   * or its original path when it was not moved. An archive that opened but did
   * not come out whole stays among the files it came with, as one of them,
   * unless it is a part of a Takeout export.
   */
  movedTo: string;
  /** Human-readable defect: {@link diagnoseArchive}'s, or that it did not come out whole. */
  reason: string;
}

/**
 * Quarantine directory for archives nobody should import, inside the folder they were
 * staged in. Dot-prefixed so the recursive collect below skips it (no
 * re-diagnosing what we already set aside) and so importer recognition never
 * sees the bytes.
 */
export const REJECTED_DIR = '.rejected';

/**
 * Preflight failure: the pending archives declare more uncompressed bytes than
 * the target filesystem has free. Raised BEFORE anything extracts, so the run
 * fails with an actionable message instead of ENOSPC-ing midway with the disk
 * full of half-extracted trees.
 *
 * SCOPED TO THE SCRATCH VOLUME, and the message now says so. This guard covers
 * the tree the parsers read and nothing else — the records themselves land in
 * Postgres, on a volume this module never looks at, and reading a clean unpack
 * preflight as "the import has room" is how a 2.7GB Takeout filled a 96GB VM
 * during the PUSH. `storage/databaseSpace` is the other half.
 */
export class InsufficientDiskError extends Error {
  constructor(
    public readonly neededBytes: number,
    public readonly freeBytes: number,
    dir: string,
  ) {
    super(
      `not enough disk space to unpack: archives under ${dir} declare ` +
        `${(neededBytes / 1e9).toFixed(1)}GB uncompressed but only ` +
        `${(freeBytes / 1e9).toFixed(1)}GB is free on that volume — free up space and retry. ` +
        `(This measures the extraction volume only; the database keeps its own.)`,
    );
    this.name = 'InsufficientDiskError';
  }
}

/**
 * An archive the caller handed us that is not a readable zip.
 *
 * Thrown by the single-archive path only ({@link diagnoseArchive} via
 * `./extract`), where it fails one just-received upload and is reported in that
 * upload's response — the earliest and most useful moment to tell someone their
 * download is broken.
 *
 * The tree pass below does NOT throw this: it quarantines (see
 * {@link RejectedArchive}) so one bad archive cannot block its siblings.
 */
export class CorruptArchiveError extends Error {
  constructor(public readonly archives: Array<{ archive: string; reason: string }>) {
    const detail = archives.map((a) => `${path.basename(a.archive)}: ${a.reason}`).join('; ');
    super(
      (archives.length === 1
        ? `cannot unpack ${detail}`
        : `cannot unpack ${archives.length} archives: ${detail}`) +
        `. Nothing was extracted — re-download the export and upload it again.`,
    );
    this.name = 'CorruptArchiveError';
  }
}

/**
 * Why this file can't be read as a zip, or null when it looks readable.
 *
 * Cheap by design (a 4-byte head read, a ≤64 KiB tail read, and — only when the
 * structure looks sane — the `unzip -l` the disk preflight already runs), so it
 * can gate every pending archive before the first byte extracts.
 *
 * The tail scan is the load-bearing check: every zip reader locates entries
 * through the end-of-central-directory record at the END of the file, so a
 * download that stopped early is unreadable in its entirety no matter how many
 * complete entries precede the cut. ZIP64 archives carry an EOCD record too
 * (behind a locator), so the same signature scan covers them.
 */
export function diagnoseArchive(archivePath: string, size?: number): string | null {
  let bytes: number;
  try {
    bytes = size ?? fs.statSync(archivePath).size;
  } catch (err) {
    return `unreadable: ${(err as Error).message}`;
  }

  if (bytes === 0) {
    return 'the file is empty (0 bytes)';
  }

  let fd: number;
  try {
    fd = fs.openSync(archivePath, 'r');
  } catch (err) {
    return `unreadable: ${(err as Error).message}`;
  }

  try {
    // A zip starts with a local file header, or the bare EOCD of an empty zip.
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    const localHeader = head.equals(Buffer.from('504b0304', 'hex'));
    const emptyZip = head.equals(Buffer.from('504b0506', 'hex'));
    if (!localHeader && !emptyZip) {
      return 'the file is not a zip archive (no zip signature at its start)';
    }

    // The EOCD sits in the last 22 bytes + up to 64 KiB of archive comment.
    const window = Math.min(bytes, 22 + 0xffff);
    const tail = Buffer.alloc(window);
    fs.readSync(fd, tail, 0, window, bytes - window);
    if (tail.indexOf(Buffer.from('504b0506', 'hex')) === -1) {
      return (
        'the file is truncated — its end-of-central-directory record is missing, ' +
        `so the download did not finish (${(bytes / 1e6).toFixed(1)} MB arrived)`
      );
    }
  } finally {
    fs.closeSync(fd);
  }

  // Structure looks sane; let `unzip` have the final say on the directory
  // itself (bad offsets, a damaged record). Skipped when it isn't installed —
  // adm-zip then reports any residual damage at extraction time, as before.
  if (systemUnzipAvailable()) {
    const l = spawnSync('unzip', ['-l', archivePath], { encoding: 'utf8', maxBuffer: 1 << 30 });
    if (l.status !== 0) {
      const why =
        (l.stderr || l.stdout || '')
          .split('\n')
          .map((s) => s.trim())
          .find((s) => s.length > 0) || `unzip exit ${l.status}`;

      return `its central directory is unreadable: ${why}`;
    }
  }

  return null;
}

/**
 * Move an archive into `<dir>/.rejected/`, beside a `.txt` naming
 * the defect — the only place a user without shell access can see WHY their
 * upload produced nothing. Same filesystem, so the rename is atomic; a name
 * already taken there gets a `-2`, `-3`, … suffix rather than clobbering the
 * previous rejection.
 *
 * Best-effort by design: if the move fails (permissions, a read-only mount) the
 * archive is left where it is and reported anyway. It will be re-diagnosed and
 * re-reported next pass — noisy, but never fatal and never silent.
 */
export function quarantine(archivePath: string, dir: string, reason: string): RejectedArchive {
  const rejectedDir = path.join(dir, REJECTED_DIR);
  const base = path.basename(archivePath);
  let target = path.join(rejectedDir, base);
  try {
    fs.mkdirSync(rejectedDir, { recursive: true });
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    for (let n = 2; fs.existsSync(target); n += 1) {
      target = path.join(rejectedDir, `${stem}-${n}${ext}`);
    }

    fs.renameSync(archivePath, target);
    fs.writeFileSync(
      `${target}.txt`,
      `${base} was not imported, or not all of it.\n\nReason: ${reason}\n` +
        `Set aside: ${new Date().toISOString()}\n\n` +
        `Nothing under ${REJECTED_DIR}/ is imported, scanned for readiness, or counted as\n` +
        `pending input — re-upload a good copy of the export instead. These bytes are kept\n` +
        `so you can inspect or recover them, until you delete the files of this import.\n`,
    );
  } catch {
    // Could not move it — report against its original location.
    return { archive: archivePath, movedTo: archivePath, reason };
  }

  return { archive: archivePath, movedTo: target, reason };
}

/** Headroom the preflight reserves beyond the declared bytes (DB growth, markers, FS overhead). */
const PREFLIGHT_MARGIN_BYTES = 1 * 1024 ** 3; // 1 GiB

/**
 * Free bytes for unprivileged writes on the filesystem holding `dir`, or null
 * when statfs isn't available — the caller then skips the preflight (the guard
 * must never be the thing that breaks extraction).
 *
 * When `import.hostDiskDir` is set, the smaller of that figure and the free
 * space where `hostDiskDir` is. On the Windows desktop `dir` is a Docker
 * volume, whose own figure is the engine's virtual disk (up to 1 TB). The
 * bytes land in that disk's file on the host drive, so the drive's free space
 * is the real limit. An unreadable `hostDiskDir` leaves `dir`'s figure alone.
 */
export function freeBytesAt(dir: string): number | null {
  const free = statfsFreeBytes(dir);

  if (free === null) {
    return null;
  }

  const hostDiskDir = config.import.hostDiskDir.trim();
  const hostFree = hostDiskDir === '' ? null : statfsFreeBytes(hostDiskDir);

  return hostFree === null ? free : Math.min(free, hostFree);
}

function statfsFreeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);

    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * Total UNCOMPRESSED bytes an archive declares, read from the central directory
 * via `unzip -l` (no payload is decompressed or buffered). Falls back to the
 * archive's own on-disk size when the footer can't be read — an underestimate
 * for compressible content, but exports are dominated by already-compressed
 * media, so it keeps the preflight meaningful without adm-zip's
 * whole-file-in-memory read.
 */
function declaredBytesFor(archivePath: string, size: number): number {
  if (systemUnzipAvailable()) {
    const l = spawnSync('unzip', ['-l', archivePath], { encoding: 'utf8', maxBuffer: 1 << 30 });
    if (l.status === 0) {
      let total: number | null = null;
      for (const line of l.stdout.split('\n')) {
        const m = line.match(/^\s*(\d+)\s+\d+\s+files?\s*$/);
        if (m) {
          total = Number(m[1]);
        }
      }

      if (total !== null) {
        return total;
      }
    }
  }

  return size;
}

/**
 * Delete every symlink under `root`, returning how many were removed.
 *
 * The backstop for the whole class of "the archive pointed somewhere else"
 * bugs, and deliberately not a targeted fix for the two known ones. A staged
 * tree is untrusted input that later stages walk, read, MOVE and finally delete
 * wholesale — so a link inside it is a way to make any of those four verbs act
 * on a path the user never offered. The containment checks upstream of this all
 * validate NAMES (`assertInside` on entry names, `resolveWithinRoots` on the
 * unit path); none of them can see where a link inside the extracted tree
 * points, because the link does not exist until after extraction.
 *
 * Removing rather than resolving: nothing in an export needs a symlink to be
 * imported. A Takeout, an Apple Photos library and a mail archive are all plain
 * files, and a link that survived into the tree is either an accident or an
 * attack. Walked with `lstat`, and a symlinked DIRECTORY is unlinked rather
 * than descended — descending is exactly the escape being closed.
 */
export function stripSymlinks(root: string, log?: (msg: string) => void): number {
  let removed = 0;

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);

      if (entry.isSymbolicLink()) {
        try {
          fs.unlinkSync(full);
          removed += 1;
        } catch {
          /* already gone, or left for the unpack stage's sealTree, which fails the run over it */
        }

        continue;
      }

      if (entry.isDirectory()) {
        walk(full);
      }
    }
  };

  walk(root);

  if (removed > 0) {
    log?.(`removed ${removed} symlink(s) from the extracted tree`);
  }

  return removed;
}

// Above this size, skip adm-zip (in-memory + no ZIP64) and stream via `unzip`.
const LARGE_ZIP_BYTES = 1_000_000_000; // 1 GB

// Extractor availability now means "unzip OR ditto" — see ./systemExtract.
function systemUnzipAvailable(): boolean {
  return systemExtractAvailable();
}

// Stream-extract via the system `unzip`: handles ZIP64 + 50GB archives, and is
// more tolerant of the path-collision quirks (e.g. Drive exports) that abort
// stricter extractors. `-o` overwrites so a resumed/partial extraction
// completes; `-qq` is silent. unzip exits 0 (ok) or 1 (ok, with warnings such as
// a skipped bad entry) — both count as success.
async function runSystemUnzip(
  archive: string,
  destDir: string,
  options: SystemExtractOptions,
): Promise<{ ok: boolean; partial?: boolean; files: number; detail: string }> {
  // Names BEFORE bytes: every entry is checked for containment against the
  // archive's own central directory, so the guarantee is this module's and not
  // whichever extractor `systemExtract` picks. Without `unzip` there is no
  // listing (ditto has none in this shape); the full-tree sweep below covers
  // that case.
  const list = spawnSync('unzip', ['-Z1', archive], { encoding: 'utf8', maxBuffer: 1 << 30 });
  const names = list.status === 0 ? list.stdout.split('\n').filter((l) => l.length > 0) : null;
  for (const name of names ?? []) {
    assertEntryInside(destDir, name);
  }

  const r = await systemExtract(archive, destDir, options);
  if (!r.ok) {
    return { ok: false, files: 0, detail: r.detail };
  }

  // The extractor recreates symlink entries as real links. Take them out now,
  // before the next archive in this pass can write through one — see
  // stripListedSymlinks.
  if (names) {
    stripListedSymlinks(destDir, names);
  } else {
    stripSymlinks(destDir);
  }

  return {
    ok: true,
    partial: r.partial,
    files: names ? names.filter((n) => !n.endsWith('/')).length : 0,
    detail: r.detail,
  };
}

/**
 * adm-zip's `extractAllTo`, unrolled so the event loop breathes.
 *
 * `extractAllTo` decompresses and writes every entry in ONE synchronous call —
 * up to a whole sub-1GB archive with the worker frozen. Writing the entries
 * ourselves keeps its semantics (never overwrite; directories created) while
 * yielding between entries, so the block is bounded by the largest single
 * entry instead of the archive. Entry names get the same containment check the
 * guarded single-archive path applies — hand-rolling the writes means adm-zip's
 * own sanitisation no longer stands between an entry name and the filesystem.
 */
async function extractViaAdmZip(full: string, destDir: string): Promise<UnpackResult> {
  const zip = new AdmZip(full);
  const entries = zip.getEntries();

  for (const entry of entries) {
    assertEntryInside(destDir, entry.entryName);
    const target = path.resolve(destDir, entry.entryName);

    if (entry.isDirectory) {
      assertParentInside(destDir, target);
      fs.mkdirSync(target, { recursive: true });
      continue;
    }

    // Never overwrite — and a symlink at the target counts as "exists", where
    // `existsSync` would follow a dangling one and say no, then write through it.
    if (!existsNoFollow(target)) {
      assertParentInside(destDir, target);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, entry.getData());
    }

    await yieldToEventLoop();
  }

  return { archive: full, files: entries.filter((en) => !en.isDirectory).length, method: 'adm-zip' };
}

// Extract one archive into destDir. Small archives go through adm-zip (fast, no
// subprocess); anything large — or an adm-zip READ failure (ZIP64 / corruption
// it can't read) — falls through to the streaming system `unzip`. A containment
// failure (ArchiveEscapeError) is never retried.
async function extractArchive(
  full: string,
  destDir: string,
  size: number,
  options: SystemExtractOptions = {},
): Promise<UnpackResult> {
  const large = size >= LARGE_ZIP_BYTES;
  if (!large) {
    try {
      return await extractViaAdmZip(full, destDir);
    } catch (err) {
      // Only a READ failure earns a retry with the other extractor. An escape
      // is the archive's doing, not adm-zip's, and a second tool must not be
      // given the same entries to try its own defaults on.
      if (err instanceof ArchiveEscapeError || !systemUnzipAvailable()) {
        throw err;
      }
    }
  }

  if (!systemUnzipAvailable()) {
    throw new Error(
      `archive is ${(size / 1e9).toFixed(1)}GB (exceeds in-memory unzip) and no system extractor ` +
        `('unzip' or 'ditto') is available`,
    );
  }

  const r = await runSystemUnzip(full, destDir, options);
  if (!r.ok) {
    throw new Error(`archive extraction failed (${r.detail})`);
  }

  return {
    archive: full,
    files: r.files,
    method: 'system-unzip',
    ...(r.partial ? { incomplete: r.detail } : {}),
  };
}

/** What a person reads about an archive that did not come out whole. */
export const NOT_WHOLE =
  'not all of its files could be unpacked. It may have a password, be damaged, ' +
  'or be packed in a way this server does not support.';

/** The same for a part of a Takeout export. */
const PART_NOT_WHOLE =
  'not all of its files could be unpacked, so it may be damaged. ' +
  'Download it again, then import all parts together.';

/**
 * Extract an archive into a folder of its own, then merge that into `target`.
 *
 * Extracted straight into `target`, a file that two archives both have would be
 * left out or overwritten, depending on the size of the archive. And there would
 * be no telling whether anything came out: `target` holds the archive itself, so
 * one with a password, of which nothing did, passed for partly unpacked.
 */
async function extractIntoOwnFolder(full: string, target: string, size: number): Promise<UnpackResult> {
  // The dot keeps the folder out of every scan while it is being filled.
  const own = path.join(path.dirname(full), `.${path.basename(full)}.part`);

  // An attempt that was cut off can have left one. The archive is still here,
  // so everything in it comes again.
  fs.rmSync(own, { recursive: true, force: true });
  fs.mkdirSync(own);

  // What it unpacks to counts as well, as it does for an upload of its own (see
  // extract.ts): adm-zip holds a whole file in memory, and a mailbox packs well.
  const bytes = Math.max(size, declaredBytesFor(full, size));

  try {
    return await extractArchive(full, own, bytes, { exclusiveDest: true });
  } finally {
    // After a failure too: what came out of an archive before the damage is imported.
    await mergeFolder(own, target);
    fs.rmSync(own, { recursive: true, force: true });
  }
}

// Google Takeout wraps everything in a single `Takeout/` dir. Move its children
// up into `parent` so per-category importers see them at the level they
// recognize. Skips names already present (idempotent; never overwrites), and
// removes the wrapper once empty.
function flattenTakeoutWrapper(parent: string, log?: (msg: string) => void): void {
  const wrap = path.join(parent, 'Takeout');
  let st: fs.Stats;
  try {
    // lstat, NOT stat. `stat` follows the link, so a unit containing
    // `Takeout -> /somewhere/else` reported a directory, and the loop below
    // then `renameSync`d that directory's CONTENTS into the run's scratch —
    // after which the ordinary end-of-run reclaim deleted them. That is a
    // reproduced path to emptying and destroying any directory the API process
    // can reach, outside every configured import root, from a file a user was
    // invited to drop in. A symlinked wrapper has no legitimate use here: the
    // flatten exists to unwrap a directory Google put inside the archive.
    st = fs.lstatSync(wrap);
  } catch {
    return;
  }

  if (st.isSymbolicLink()) {
    log?.(`refusing to flatten 'Takeout': it is a symlink, not a directory`);

    return;
  }

  if (!st.isDirectory()) {
    return;
  }

  let children: string[];
  try {
    children = fs.readdirSync(wrap);
  } catch {
    return;
  }

  let moved = 0;
  for (const name of children) {
    const to = path.join(parent, name);
    if (fs.existsSync(to)) {
      continue;
    } // already flattened / collision — leave in place

    try {
      fs.renameSync(path.join(wrap, name), to);
      moved += 1;
    } catch {
      /* cross-device or perms — skip */
    }
  }

  try {
    if (fs.readdirSync(wrap).length === 0) {
      fs.rmdirSync(wrap);
    }
  } catch {
    /* wrapper still holds collision dirs — leave it */
  }

  if (moved) {
    log?.(`flattened Takeout/ → ${moved} categories raised into ${path.basename(parent)}`);
  }
}

/**
 * Where the Takeout parts among the zips of a folder go: all parts of an export
 * into one tree, and each export into a folder of its own when there is more
 * than one, so that two accounts or two days never mix. Puts `archives` in the
 * order of their names, so the outcome is the same however they arrived.
 * Leaves other zips, and a folder without Takeout parts, as they are.
 */
function takeoutTargets(dir: string, archives: Array<{ full: string }>): Map<string, string> {
  const exportOf = new Map<string, string>();

  for (const { full } of archives) {
    const name = takeoutExportOf(path.basename(full));

    if (name != null) {
      exportOf.set(full, name);
    }
  }

  if (exportOf.size === 0) {
    return exportOf;
  }

  archives.sort((a, b) => (a.full < b.full ? -1 : 1));

  // The folders count too. An attempt that was cut off made them, and the zips
  // it had finished with are gone.
  const names = new Set([...exportOf.values(), ...fs.readdirSync(dir).filter(isTakeoutExport)]);

  return new Map([...exportOf].map(([full, name]) => [full, names.size > 1 ? path.join(dir, name) : dir]));
}

/**
 * Recursively unpack every `*.zip` under `dir`. Each archive expands into the
 * folder that contains it, without overwriting existing files
 * ({@link extractIntoOwnFolder}); large/ZIP64
 * archives stream via the system `unzip`. After a directory's archives are
 * expanded, a Google `Takeout/` wrapper (if any) is flattened up. An archive
 * already unpacked (its `<name>.zip.unpacked` marker exists) is skipped.
 * Several parts of a Google Takeout are put together (see {@link takeoutTargets}),
 * and then the zips that were in them are unpacked.
 *
 * Two preflights run before anything extracts:
 *   - readability — every pending archive is checked for a zip signature and an
 *     end-of-central-directory record (plus `unzip -l` when available). A
 *     failure moves that archive to `.rejected/` and reports it through
 *     `opts.onRejected` and the log; its readable siblings still extract. A
 *     truncated download used to be logged-and-skipped in place, which produced
 *     imports that "succeeded" having ingested nothing.
 *   - disk — the pending archives' declared uncompressed totals are checked
 *     against the free space on `dir`'s filesystem (central-directory reads
 *     only — cheap even for a 136-zip Takeout). With `deleteArchives`, the
 *     archives' own bytes count as reclaimable, except those of the largest
 *     Takeout part. Short → InsufficientDiskError BEFORE the disk fills with
 *     half an export. This one still throws: unlike a bad archive, there is
 *     nothing to set aside and retrying without freeing space cannot help.
 *
 * A per-archive failure that survives both preflights (a password, a damaged
 * entry found mid-extraction) is reported through `opts.onRejected` as well.
 * What did come out is used. The archive keeps its bytes and gets no
 * `.unpacked` marker. It stays where it is, so it comes in like any other file
 * wherever loose files do. A part of a Takeout export is not such a file and can
 * be 50 GB, so that one is moved to `.rejected/`.
 *
 * With `opts.deleteArchives` (run-owned scratch only — see UnpackOptions) each
 * archive is deleted the moment everything in it is out, so peak disk is
 * ~one archive + the growing tree instead of all archives + the whole tree.
 */
export async function unpackArchives(
  dir: string,
  log?: (msg: string) => void,
  opts: UnpackOptions = {},
): Promise<UnpackResult[]> {
  const seen = new Set<string>();
  const out = await unpackFound(dir, seen, log, opts);

  // The zips inside the parts of a Takeout export, a backup in Drive say, are
  // only there now. An export that is one zip is open before this function is
  // called, so the pass above finds them in it.
  return [...seen].some((archive) => takeoutExportOf(path.basename(archive)) != null)
    ? [...out, ...(await unpackFound(dir, seen, log, opts))]
    : out;
}

/** One pass of {@link unpackArchives}, over the archives that are not in `seen` yet. */
async function unpackFound(
  dir: string,
  seen: Set<string>,
  log: ((msg: string) => void) | undefined,
  opts: UnpackOptions,
): Promise<UnpackResult[]> {
  // Pass 1: collect pending archives per directory (markers respected), so the
  // preflight sees the WHOLE job before the first byte extracts.
  const byDir = new Map<string, Array<{ full: string; size: number }>>();
  const collect = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }

    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.')) {
          collect(full);
        }

        continue;
      }

      if (!e.isFile() || !e.name.toLowerCase().endsWith('.zip')) {
        continue;
      }

      if (seen.has(full) || fs.existsSync(`${full}.unpacked`)) {
        continue;
      }

      seen.add(full);

      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        /* keep 0 */
      }

      let list = byDir.get(d);
      if (!list) {
        byDir.set(d, (list = []));
      }

      list.push({ full, size });
    }
  };

  collect(dir);
  if (byDir.size === 0) {
    return [];
  }

  // Readability gate, before the disk check (a truncated archive's declared
  // bytes are meaningless) and before any extraction. An archive we cannot read
  // is QUARANTINED, not skipped and not fatal: it moves to `.rejected/` and the
  // pass continues with its readable siblings.
  //
  // Failing the whole pass was the first shape of this guard, and it was wrong
  // in the one way that matters: there is no route (and no UI) that removes an
  // uploaded file from a staging folder, so a single truncated download would
  // have blocked EVERY future upload for that source, permanently. Moving the
  // bad bytes aside is what makes "we could not read this" recoverable without
  // shell access — and the rejection is still reported, per archive, to the
  // caller and the log.
  for (const [d, list] of byDir) {
    const keep: typeof list = [];
    for (const a of list) {
      const reason = diagnoseArchive(a.full, a.size);
      if (!reason) {
        keep.push(a);
        continue;
      }

      const rejected = quarantine(a.full, d, reason);
      log?.(
        `REJECTED ${path.basename(a.full)}: ${reason} — moved to ` +
          `${path.join(REJECTED_DIR, path.basename(rejected.movedTo))}, nothing imported from it`,
      );
      opts.onRejected?.(rejected);
    }

    if (keep.length) {
      byDir.set(d, keep);
    } else {
      byDir.delete(d);
    }
  }

  if (byDir.size === 0) {
    return [];
  }

  const free = freeBytesAt(dir);
  if (free !== null) {
    let declared = 0;
    let archiveBytes = 0;
    let largestPart = 0;
    for (const list of byDir.values()) {
      for (const a of list) {
        declared += declaredBytesFor(a.full, a.size);
        archiveBytes += a.size;

        if (takeoutExportOf(path.basename(a.full)) != null) {
          largestPart = Math.max(largestPart, a.size);
        }
      }
    }

    // Deleting each zip after its extraction returns those bytes along the way,
    // so they don't count against the budget (conservatively assumes the
    // biggest transient is the finished tree, which holds for multi-archive
    // exports where no single zip dominates). A part of a Takeout export can be
    // 50 GB and is still there beside what comes out of it, so one does count.
    const needed =
      (opts.deleteArchives ? declared - archiveBytes + largestPart : declared) + PREFLIGHT_MARGIN_BYTES;
    if (needed > free) {
      throw new InsufficientDiskError(needed, free, dir);
    }
  }

  // Pass 2: extract.
  const total = [...byDir.values()].reduce((sum, list) => sum + list.length, 0);
  let done = 0;

  const out: UnpackResult[] = [];
  for (const [d, archives] of byDir) {
    let extractedHere = false;
    const targets = takeoutTargets(d, archives);
    for (const { full, size } of archives) {
      await opts.onProgress?.({ done, total, current: path.basename(full) });

      const target = targets.get(full);
      let whole = false;

      try {
        const res = await extractIntoOwnFolder(full, target ?? d, size);

        extractedHere = true;
        whole = res.incomplete == null;

        if (whole) {
          out.push(res);

          if (opts.deleteArchives) {
            // The staged copy is spent — reclaim it now (not at end-of-run
            // cleanup) so the next archive extracts into the space this one
            // freed. No marker: a deleted zip can't be re-extracted.
            fs.rmSync(full, { force: true });
          } else {
            fs.writeFileSync(`${full}.unpacked`, '');
          }
        }

        log?.(
          `unpacked ${path.basename(full)} → ${res.files} files` +
            (res.method === 'system-unzip' ? ' (system unzip)' : '') +
            (whole && opts.deleteArchives ? ' (archive reclaimed)' : '') +
            (whole ? '' : `, not all of them, archive kept: ${res.incomplete}`),
        );
      } catch (err) {
        log?.(`skipped ${path.basename(full)}, archive kept: ${(err as Error).message}`);
      }

      if (!whole) {
        opts.onRejected?.(
          target == null
            ? { archive: full, movedTo: full, reason: NOT_WHOLE }
            : quarantine(full, d, PART_NOT_WHOLE),
        );
      }

      done += 1;
    }

    // Flatten a Takeout/ wrapper produced by this directory's archives.
    if (extractedHere) {
      for (const target of new Set([d, ...targets.values()])) {
        flattenTakeoutWrapper(target, log);
      }
    }
  }

  await opts.onProgress?.({ done, total });

  return out;
}
