import { Dirent } from 'node:fs';
import { chmod, lstat, mkdir, readdir, realpath, rename } from 'node:fs/promises';
import path from 'node:path';

import { BadRequestException, ConflictException, Injectable, type OnModuleInit } from '@nestjs/common';

import type { UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { UserService } from '@ci/domains/user';

import { takeoutExportOf } from '../archive/takeoutParts';
import { JUNK_NAMES } from '../datasources/fsWalk';
import { allDataSources, dataSourcesRecognize, type DirEntry } from '../datasources/registry';
import type { ImportRunSource } from '../entities/ImportRunEntity';
import {
  inboxRoot,
  legacyEmailInboxFolderName,
  realUserInboxDir,
  resolveWithinUserInbox,
  userInboxDir,
  userInboxDisplayDir,
} from '../sources/importRoots';
import { declaredSourcesForInboxUnit, serviceInboxFolders } from '../sources/inboxFolders';
import { whyUnitCannotMove } from '../sources/localAcquire';

import { ImportRunService } from './ImportRunService';
import { StagedSourceService } from './StagedSourceService';

/**
 * How deep recognition descends inside a unit, for its chips. The has-any-file
 * probe has no depth limit: "no file this shallow" is not "no file", and an
 * Apple Photos library under `apple/photos/` keeps its originals five folders
 * below `apple`. PROBE_ENTRY_BUDGET is what bounds the probe.
 */
const RECOGNITION_MAX_DEPTH = 4;

/** Walk ceilings. Exceeding one sets `truncated`, never errors. */
const MAX_ENTRIES = 20_000;
const MAX_UNITS = 500;

/**
 * Per-call ceiling for the has-any-file probe, deliberately SEPARATE from the
 * walk's global budget: probing one 350GB archive must not eat the entry
 * budget that decides whether the units after it get listed at all — that
 * exact bug had every scan of a big inbox reporting `truncated` and silently
 * dropping the units that sorted after the archive. Exhausting it degrades
 * only its own answer (an offered folder), and flags nothing.
 */
const PROBE_ENTRY_BUDGET = 5_000;

/** Unreadable paths one scan names. Past it, `unreadableTruncated` says there are more. */
const MAX_UNREADABLE_LISTED = 50;

/**
 * Time ceilings on the scan's RECOGNITION work, same contract as the walk
 * ceilings: exceeding one sets `truncated`, never errors or hangs.
 *
 * Recognition is the scan's only unbounded cost. Each call fans out to every
 * registered recognizer over a bounded descent, but many recognizers read
 * files SYNCHRONOUSLY — fine in the CLI they were ported from, event-loop
 * blocking here — and the inbox may hold a half-copied 350GB Takeout on a
 * disk already saturated by that copy. Without a deadline the scan (and,
 * because of the sync reads, every other request on the process) sat pending
 * for however long the whole tree took to read.
 *
 * Mutable and exported so tests can shrink the budget instead of hanging for
 * ten real seconds.
 */
export const SCAN_RECOGNITION_TIMING = {
  /** Wall-clock the whole scan may spend recognizing, across all units. */
  budgetMs: 10_000,
  /** Ceiling for any single recognize() call within that budget. */
  perCallMs: 3_000,
};

/**
 * The recognition cache's shape. Recognition over a large tree costs real
 * seconds even fully async — thousands of descend nodes, every registered
 * recognizer at each — and the Inbox tab re-scans on every visit. An answer
 * for an UNCHANGED path (same mtime + size) is still the answer, so repeat
 * scans reuse it, and a first scan that ran out of budget continues where it
 * left off next time instead of re-paying for what it already learned.
 *
 * Two TTLs, because staleness only threatens one class of verdict. A file's
 * stamp (mtime + size) tracks its content, and a POSITIVE directory verdict
 * only gets stronger as more of the archive lands — both safely long-lived.
 * But a directory's mtime moves only when its DIRECT children change: files
 * landing deep inside a Takeout leave the root stamp untouched, so an EMPTY
 * directory verdict ("nothing recognizable here yet") cached mid-copy must
 * age out quickly once the copy completes.
 */
export const SCAN_RECOGNITION_CACHE = {
  ttlMs: 10 * 60_000,
  emptyDirTtlMs: 60_000,
  maxEntries: 10_000,
};

/**
 * Sizing ceiling, per unit — deliberately NOT shared with the walk's
 * MAX_ENTRIES budget.
 *
 * `aggregate` recurses through a recognized unit purely to report sizeBytes /
 * fileCount. Charging that to the discovery budget means one big export starves
 * discovery of everything after it: a 79,623-file Google Takeout exhausts 20,000
 * entries on its own, and the walk then returns on its next iteration, so every
 * top-level source sorting after `google-takeout` — instagram, linkedin, reddit,
 * spotify, twitter, uber, whatsapp… — never becomes a unit at all. The scan
 * reports `truncated: true`, but a caller reading a 28-unit list has no way to
 * tell WHICH sources it lost, and importing that list reads as "imported
 * everything" (the same failure MAX_INBOX_BATCH_UNITS refuses to make).
 *
 * So sizing is budgeted per unit and its exhaustion is reported on the unit
 * (`sizeApproximate`) rather than by silently ending discovery.
 */
const MAX_UNIT_SIZING_ENTRIES = 50_000;

/** Keep directory sizing fast without opening an unbounded number of files. */
const AGGREGATE_STAT_CONCURRENCY = 64;

/**
 * The batch ceiling. A request over it is REJECTED, not truncated — silently
 * importing 100 of 130 units reads as "imported everything" to the person who
 * asked for everything.
 */
export const MAX_INBOX_BATCH_UNITS = 100;

/** The walk's running tallies and ceilings, threaded through every level. */
interface WalkState {
  /** Top-level entries walked — the global ceiling's counter. */
  entries: number;
  symlinks: number;
  truncated: boolean;
  recognitionPartial: boolean;
  /** Epoch ms after which no further recognition is attempted. */
  recognitionDeadline: number;
  /** What could not be read: relative path to reason. At most MAX_UNREADABLE_LISTED. */
  unreadable: Map<string, string>;
  unreadableTruncated: boolean;
}

/** Told of each path a pass over the inbox could not read. */
type OnUnreadable = (target: string, err: unknown) => void;

/** Something in the inbox the server could not read. */
export interface InboxUnreadable {
  /** POSIX path relative to the inbox root, spelled as unit paths are. */
  path: string;
  /** Why, in words for the person who put it there. */
  reason: string;
}

/** Something waiting in the inbox that the server cannot move out of it, so cannot import. */
export interface InboxUnmovable {
  /** POSIX path relative to the inbox root, spelled as unit paths are. */
  path: string;
  /** Why, in words for the person who put it there. */
  reason: string;
}

/** Gone or replaced since it was listed (a run took it): not a failure to read. */
function vanished(err: unknown): boolean {
  const { code } = err as NodeJS.ErrnoException;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

function unreadableReason(err: unknown): string {
  const { code } = err as NodeJS.ErrnoException;

  if (code === 'EACCES' || code === 'EPERM') {
    return 'the server does not have permission to read it';
  }

  return `it could not be read (${code ?? 'unknown error'})`;
}

export interface InboxUnitRecognition {
  dataSource: string;
  title: string;
  confidence: number;
}

/** One importable thing the scan found — a file, or a whole recognized directory. */
export interface InboxUnit {
  /** POSIX path relative to the inbox root: the handle a client sends back. */
  path: string;
  kind: 'file' | 'directory';
  sizeBytes: number;
  fileCount: number;
  recognized: InboxUnitRecognition[];
  /**
   * Display titles of the importers this unit's LOCATION declares — what a
   * drop in this service folder will import as, whatever recognition says.
   * The chips' fallback: most drops are archives, and a recognizer cannot see
   * inside a zip, so a `spotify/…zip` unit recognizes as nothing while its
   * import is nonetheless spoken for. Empty at the inbox root and in folders
   * matching no service, where the location says nothing.
   */
  declared: string[];
  /**
   * An unfinished run of THIS user's already consuming the unit, if any.
   * Null when the claim belongs to someone else — see {@link claimed}, which
   * is the field to test before offering a unit for import.
   */
  activeRunId: string | null;
  /**
   * Some run holds this unit, whoever started it.
   *
   * The scan is scoped to the caller's own subtree, so in the current layout
   * every claim here should be the caller's — but the claim registry, not the
   * folder layout, is the truth about who holds the bytes (the unpack
   * acquires by RENAME; a claimed unit's bytes may already be gone), so the
   * check stays cross-user. A foreign run id is deliberately not exposed;
   * this boolean is all a client needs to know the unit is unavailable.
   */
  claimed: boolean;
  /**
   * True when sizing stopped at MAX_UNIT_SIZING_ENTRIES, so `sizeBytes` and
   * `fileCount` are lower bounds. The unit is still fully importable — only the
   * preview numbers are partial.
   */
  sizeApproximate: boolean;
  /**
   * Something inside this folder could not be read: `sizeBytes` and
   * `fileCount` leave it out, and so would an import. The scan's `unreadable`
   * names it.
   */
  partlyUnreadable: boolean;
}

export interface InboxScan {
  available: boolean;
  reason?: string;
  /** The caller's inbox subtree as the API itself sees it (`CI_IMPORT_INBOX_DIR/<user>`). */
  inboxDir: string;
  /**
   * The same folder as a PERSON reaches it: the host-side spelling of the
   * bind mount when the operator set `CI_IMPORT_INBOX_HOST_DIR`, otherwise
   * `inboxDir`. This is what to show someone who is about to drop files in;
   * `inboxDir` is a path inside the container and means nothing on a desktop.
   * Display only — nothing accepts it back.
   */
  displayDir: string;
  units: InboxUnit[];
  skippedSymlinks: number;
  /** UNITS are missing: a walk ceiling dropped top-level entries. */
  truncated: boolean;
  /**
   * Only CHIPS are missing: recognition ran out of time for some units, so
   * they are listed with fewer (or no) recognitions than a rescan would show.
   * Deliberately not `truncated` — nothing importable is hidden.
   */
  recognitionPartial: boolean;
  /**
   * What the server could not read. A folder with nothing readable in it is
   * not a unit, so this is the only place it appears.
   */
  unreadable: InboxUnreadable[];
  /** `unreadable` stopped at its ceiling: there are more than it names. */
  unreadableTruncated: boolean;
  /**
   * What would be a unit but cannot be moved out of the inbox, which an import
   * has to do. Listed here instead of in `units`.
   */
  unmovable: InboxUnmovable[];
}

export interface InboxUnitResult {
  unit: string;
  runId?: string;
  label?: string;
  error?: string;
}

export interface InboxBatchResult {
  results: InboxUnitResult[];
}

/** A unit of a batch that was looked at and can become a run. */
interface PreparedUnit {
  unit: string;
  resolved: string;
  kind: 'file' | 'directory';
  sizeBytes: number;
}

/**
 * The units of a batch by the run they make: one each, but the parts of one
 * Takeout export make one together. Google puts the details of a photo in any
 * of the parts, so a run for every part would import photos without them. The
 * key of those is the folder the parts are to be put in.
 */
function groupTakeoutParts(prepared: readonly PreparedUnit[]): Map<string, PreparedUnit[]> {
  const groups = new Map<string, PreparedUnit[]>();

  for (const unit of prepared) {
    const name = unit.kind === 'file' ? takeoutExportOf(path.basename(unit.resolved)) : null;
    const key = name == null ? unit.resolved : path.join(path.dirname(unit.resolved), name);

    groups.set(key, [...(groups.get(key) ?? []), unit]);
  }

  return groups;
}

export interface StartInboxBatchInput {
  /** Relative paths from a scan. Omitted means every unit the scan yields. */
  units?: readonly string[];
  label?: string | null;
  source: ImportRunSource;
}

/**
 * The inbox surface: what is waiting in the folder, and turning it into runs.
 *
 * Two properties carry the safety story. Every path leaving or entering this
 * service resolves through `resolveWithinUserInbox` — the consume-side
 * resolver, scoped to the CALLER's subtree of the shared mount — so nothing
 * under CI_IMPORT_ROOTS and nothing in another account's folder can reach the
 * claim, the move, or the delete. And the walk NEVER follows symlinks: a
 * consume-and-delete folder must not reach through a link to bytes it does
 * not own, so links are counted and skipped rather than adjudicated.
 */
@Injectable()
export class ImportInboxService implements OnModuleInit {
  /** Recognition verdicts by absolute path — see {@link SCAN_RECOGNITION_CACHE}. */
  private readonly recognitionCache = new Map<
    string,
    { stamp: string; expiresAt: number; value: InboxUnitRecognition[] }
  >();

  constructor(
    private readonly runs: ImportRunService,
    private readonly stagedSources: StagedSourceService,
    private readonly users: UserService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(ImportInboxService.name);
  }

  /**
   * Boot-time folder creation, because the folders are DROP TARGETS: the
   * workflow they exist for is moving archives into them before ever opening
   * the app, so tying their creation to the first scan (someone opening the
   * Inbox panel) is backwards. Every existing account gets its subtree here;
   * accounts created later get theirs from the user-created event (see
   * InboxProvisionListener). Best-effort — an appliance whose inbox mount is
   * read-only or absent must still boot; the scan reports why when asked.
   */
  async onModuleInit(): Promise<void> {
    try {
      const users = await this.users.findAll();
      await this.migrateInboxFoldersToUserIds(users);

      for (const user of users) {
        await this.ensureInboxTree(userInboxDir(user.id));
      }
    } catch (err: unknown) {
      this.logger.warn('Could not prepare the import inbox at boot', {
        error: (err as Error).message,
      });
    }
  }

  /**
   * Move each account's inbox folder from its old email-derived name onto its
   * account id, once, at boot.
   *
   * The folder used to be `sanitizeFilename(email.toLowerCase())`, which is not
   * unique: `a+b@x.io` and `a_b@x.io` collapse to one name, as do two case
   * variants of one address. Two accounts could land on one folder, so a
   * blind rename could hand one account's archives to the other. So:
   *
   *  - a legacy name that exactly one live account maps to is renamed onto
   *    that account's id, but only when the id folder does not already exist
   *    (a re-run, or an account provisioned fresh under the new scheme, is left
   *    alone);
   *  - a legacy name two or more accounts map to is LEFT in place and logged,
   *    for an administrator to split by hand — this code will not guess whose
   *    archives those are.
   *
   * Anything at the old name that is not a real directory is skipped. A
   * symlink is not followed: the inbox holds only copies the importer
   * consumes, and a link there is not one of them.
   *
   * Live claims on units inside a moved folder are rewritten to the new path
   * in the same step, so a run that claimed a unit before the upgrade still
   * finds it when its unpack stage runs.
   *
   * The web and worker processes both boot this service against one shared
   * mount, so two of them can run this at once. The rename is the arbiter: the
   * loser finds the old folder gone (ENOENT, or gone by the time it looks at
   * the new one) and moves on without a warning.
   */
  private async migrateInboxFoldersToUserIds(users: readonly { id: string; email: string }[]): Promise<void> {
    const usersByLegacyName = new Map<string, Array<{ id: string; email: string }>>();
    for (const user of users) {
      // An account with no email never had an email-named folder.
      if (!user.email) {
        continue;
      }

      const legacy = legacyEmailInboxFolderName(user.email);
      const group = usersByLegacyName.get(legacy) ?? [];
      group.push(user);
      usersByLegacyName.set(legacy, group);
    }

    const root = inboxRoot();

    for (const [legacy, group] of usersByLegacyName) {
      const oldDir = path.join(root, legacy);

      if (group.length > 1) {
        const stat = await lstat(oldDir).catch(() => null);
        if (stat != null) {
          this.logger.warn(
            'Import inbox folder is shared by more than one account and was left for an administrator to split',
            { folder: legacy, userIds: group.map((u) => u.id) },
          );
        }

        continue;
      }

      const [user] = group;
      const newDir = userInboxDir(user.id);
      if (oldDir === newDir) {
        continue;
      }

      // Only a real directory is an old inbox folder. A link is skipped rather
      // than followed, and a plain file at that name would otherwise be moved
      // onto the id path, where provisioning the account's folder then fails.
      const oldStat = await lstat(oldDir).catch(() => null);
      if (oldStat == null || !oldStat.isDirectory()) {
        continue;
      }

      const newExists = await lstat(newDir).then(
        () => true,
        () => false,
      );
      if (newExists) {
        // Another process may have moved it between the two lstats.
        if ((await lstat(oldDir).catch(() => null)) != null) {
          this.logger.warn(
            'Both the old and new import inbox folders exist; left the old one for an administrator',
            {
              oldFolder: legacy,
              userId: user.id,
            },
          );
        }

        continue;
      }

      let fromReal: string;
      try {
        // The claims recorded realpaths, so the rewrite needs them too.
        fromReal = await realpath(oldDir);
        await rename(oldDir, newDir);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.logger.warn('Could not move an import inbox folder onto the account id', {
            userId: user.id,
            error: (err as Error).message,
          });
        }

        continue;
      }

      this.logger.log('Moved import inbox folder onto the account id', { userId: user.id });

      try {
        const rebased = await this.stagedSources.rebaseInboxClaims(user.id, fromReal, await realpath(newDir));
        if (rebased > 0) {
          this.logger.log('Pointed in-flight inbox claims at the moved folder', { userId: user.id, rebased });
        }
      } catch (err: unknown) {
        // The folder moved but its claims did not follow. A run that claimed a
        // unit before the upgrade and has not unpacked it yet will fail to find
        // it and release its claim; the unit can be imported again from the new
        // folder.
        this.logger.warn('Could not point in-flight inbox claims at the moved folder', {
          userId: user.id,
          error: (err as Error).message,
        });
      }
    }
  }

  /**
   * Create one user's inbox subtree — the onboarding entry point, so a fresh
   * account has its drop folders without waiting for a restart or a scan.
   */
  async provisionUserInbox(userId: string): Promise<void> {
    await this.ensureInboxTree(userInboxDir(userId));
  }

  /**
   * The caller's slice of the shared inbox mount. Everything the scan and the
   * batch do happens under this directory and never outside it — who an
   * import is FOR is whoever's folder the archive sits in, not whoever
   * happens to press the button first.
   */
  private async userDir(
    ctx: UserServiceContext,
  ): Promise<{ dir: string; displayDir: string; userId: string }> {
    const user = await this.users.findById({ userId: ctx.userId }, ctx.userId);

    if (user == null) {
      throw new BadRequestException('No such user');
    }

    return { dir: userInboxDir(user.id), displayDir: userInboxDisplayDir(user.id), userId: user.id };
  }

  /**
   * List the inbox's units: its TOP-LEVEL entries, nothing deeper.
   *
   * A root file is one unit. A root folder holding at least one file, however
   * deep, is one unit, whole subtree; a folder with no file at all (the empty
   * drop folders, above all) is not offered. What cannot be read is not the
   * same as empty, and is reported in `unreadable`. What can be read but not
   * moved out of the inbox is not offered either, and is reported in
   * `unmovable`.
   * The old algebra — recognition deciding unit vs organization, recursion
   * into the latter — surfaced `discord/discord-package.zip` as a bare file
   * while hiding the folder the user actually dropped it in, and made unit
   * boundaries hostage to recognition quality. What you put at the top level
   * is what you meant to import. Deterministic (lexicographic) so two scans
   * of an unchanged inbox agree.
   */
  async scan(ctx: UserServiceContext): Promise<InboxScan> {
    const { dir: inboxDir, displayDir, userId } = await this.userDir(ctx);

    try {
      // Re-ensured on every scan, not only at boot: a whole-folder unit
      // (`amazon/` recognized as one archive) is consumed by its run — moved
      // out and deleted — and the folder must come back for the next export.
      await this.ensureInboxTree(inboxDir);

      await readdir(inboxDir);
    } catch (err: unknown) {
      return {
        available: false,
        reason: `The inbox directory is not readable: ${(err as Error).message}`,
        inboxDir,
        displayDir,
        units: [],
        skippedSymlinks: 0,
        truncated: false,
        recognitionPartial: false,
        unreadable: [],
        unreadableTruncated: false,
        unmovable: [],
      };
    }

    const state: WalkState = {
      entries: 0,
      symlinks: 0,
      truncated: false,
      recognitionPartial: false,
      recognitionDeadline: Date.now() + SCAN_RECOGNITION_TIMING.budgetMs,
      unreadable: new Map(),
      unreadableTruncated: false,
    };
    const units: InboxUnit[] = [];

    await this.walk(inboxDir, state, units);

    // Every live claim on these paths, not just this user's. Scoping the walk
    // to the caller's subtree means another account SHOULD never hold one of
    // these paths, but the claim registry is the truth about the bytes —
    // belt-and-braces beats assuming the folder layout was always this shape.
    //
    // Keyed off the RESOLVED root for the same reason the declaration below
    // is: what a claim RECORDS is the path `resolveWithinUserInbox` handed
    // back, which is a realpath. Asked in the configured spelling, a symlinked
    // inbox matches no stored row at all — so every claimed unit reads as
    // free, the scan offers bytes another run already holds, and starting them
    // dies on the staged-source unique violation instead.
    const claimRoot = await realUserInboxDir(userId);
    const active = await this.stagedSources.findActiveByPaths(
      units.map((unit) => path.join(claimRoot, unit.path)),
    );
    const claimedBy = new Map(active.map((row) => [row.sourcePath, row]));
    const offered: InboxUnit[] = [];
    const unmovable: InboxUnmovable[] = [];

    for (const unit of units) {
      const unitPath = path.join(claimRoot, unit.path);
      const claim = claimedBy.get(unitPath);

      unit.claimed = claim != null;
      // The run id only when it is theirs to look at. A client uses it to open
      // the run; another user's would 404 there and disclose that the run
      // exists on the way.
      unit.activeRunId = claim != null && claim.userId === ctx.userId ? claim.runId : null;

      // Starting it would fail at unpack, so it is not offered. A held unit stays
      // listed: its run is where it is retried or discarded.
      const reason = unit.claimed ? null : await whyUnitCannotMove(unitPath);

      if (reason == null) {
        offered.push(unit);
      } else {
        unmovable.push({ path: unit.path, reason });
      }
    }

    return {
      available: true,
      inboxDir,
      displayDir,
      units: offered,
      skippedSymlinks: state.symlinks,
      truncated: state.truncated,
      recognitionPartial: state.recognitionPartial,
      unreadable: [...state.unreadable]
        .map(([unreadablePath, reason]) => ({ path: unreadablePath, reason }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      unreadableTruncated: state.unreadableTruncated,
      unmovable,
    };
  }

  /**
   * Start one run per unit. Per-unit isolation is the contract: a unit that
   * fails to start records its error in the results and its siblings proceed,
   * because "one bad archive aborted the other forty" is the batch equivalent
   * of failing a whole import over one unreadable file.
   */
  async startBatch(ctx: UserServiceContext, input: StartInboxBatchInput): Promise<InboxBatchResult> {
    let requested: readonly string[];

    if (input.units == null) {
      const scanned = await this.scan(ctx);

      if (!scanned.available) {
        throw new BadRequestException(scanned.reason ?? 'The inbox is not available');
      }

      requested = scanned.units.filter((unit) => !unit.claimed).map((unit) => unit.path);
    } else {
      requested = input.units;
    }

    // The parts of one Takeout export are one import, and refusing a large one
    // would make its owner split what belongs together.
    const imports = new Set(requested.map((unit) => takeoutExportOf(path.basename(unit)) ?? unit)).size;

    if (imports > MAX_INBOX_BATCH_UNITS) {
      throw new BadRequestException(
        `A batch starts at most ${MAX_INBOX_BATCH_UNITS} imports; this one names ${imports}. ` +
          `Import a subset, then the rest.`,
      );
    }

    const { dir: inboxDir, userId } = await this.userDir(ctx);
    // Resolved once per batch, not per unit. Falls back to the configured path
    // when the directory does not exist yet — every unit then fails its own
    // resolve anyway, and a throw here would take the whole batch with it.
    const inboxRealDir = await realUserInboxDir(userId);
    const resultByUnit = new Map<string, InboxUnitResult>();

    // Two passes so the runs can start SMALLEST FIRST. The stage queue is
    // finite-slot; in request (alphabetical) order one 350GB archive that
    // sorts early holds its slot while twenty near-instant units wait behind
    // it. Size-ascending, every quick win lands before the monster starts.
    const prepared: PreparedUnit[] = [];

    for (const unit of requested) {
      try {
        const resolved = await resolveWithinUserInbox(path.join(inboxDir, unit), userId);
        const info = await lstat(resolved);

        if (info.isSymbolicLink()) {
          throw new Error('Symbolic links are not importable');
        }

        const kind = info.isDirectory() ? 'directory' : 'file';
        const sizeBytes = kind === 'file' ? info.size : await this.sizeForImport(resolved);
        // Said now, rather than by a run that fails when unpack tries to move it.
        const unmovable = await whyUnitCannotMove(resolved);

        if (unmovable != null) {
          throw new Error(`Cannot import this ${kind === 'file' ? 'file' : 'folder'}: ${unmovable}`);
        }

        prepared.push({ unit, resolved, kind, sizeBytes });
      } catch (err: unknown) {
        resultByUnit.set(unit, { unit, error: (err as Error).message });
      }
    }

    const groups = [...groupTakeoutParts(prepared)].map(([folder, units]) => ({
      folder,
      units,
      sizeBytes: units.reduce((sum, unit) => sum + unit.sizeBytes, 0),
    }));

    groups.sort((a, b) => a.sizeBytes - b.sizeBytes || a.units[0].unit.localeCompare(b.units[0].unit));

    for (const { folder, units, sizeBytes } of groups) {
      try {
        const { resolved, kind } = units.length === 1 ? units[0] : await this.joinParts(folder, units);

        // A unit inside a service folder declares that service's importers,
        // exactly as the wizard card would have — the usage roll-up then
        // credits declared ∩ detected instead of dominant-only. Computed from
        // the RESOLVED path so the declaration matches where the bytes really
        // sit, not how the caller spelled the unit.
        // Both sides of this `relative` must be realpaths. `resolved` already is
        // — resolveWithinRoots resolves symlinks BEFORE its containment check,
        // deliberately — while `inboxDir` is composed from config. When the
        // configured inbox traverses a symlink the two disagree and
        // `path.relative` returns a `../../…` escape, whose first segment is
        // never a service folder, so EVERY unit silently declared nothing.
        //
        // Not hypothetical and not test-only: macOS puts /tmp and /var behind
        // symlinks (/private/…), and any bind-mounted or symlinked appliance
        // data dir does the same. The failure is invisible — the run starts
        // fine and only the usage roll-up quietly falls back to dominant-only.
        const declared = declaredSourcesForInboxUnit(
          path.relative(inboxRealDir, resolved).split(path.sep).join('/'),
        );

        const { run } = await this.runs.startRun(ctx, {
          localSource: { path: resolved, kind, sizeBytes },
          label: input.label ?? null,
          source: input.source,
          declaredSources: declared ?? undefined,
        });

        for (const { unit } of units) {
          resultByUnit.set(unit, { unit, runId: run.id, label: run.label ?? undefined });
        }
      } catch (err: unknown) {
        for (const { unit } of units) {
          resultByUnit.set(unit, { unit, error: (err as Error).message });
        }
      }
    }

    // The RESPONSE keeps the caller's order — only the enqueue is reordered;
    // a client that lined its rows up with its request must not see them
    // shuffled by size.
    const results = requested.map(
      (unit) => resultByUnit.get(unit) ?? { unit, error: 'The unit was not processed' },
    );

    this.logger.log('Started inbox batch', {
      userId: ctx.userId,
      requested: requested.length,
      started: results.filter((result) => result.runId != null).length,
    });

    return { results };
  }

  /**
   * Move the parts of one Takeout export into one folder of the inbox, so that
   * they are one unit. Into the folder that is among them, when an earlier try
   * made it and could not start its run.
   */
  private async joinParts(
    folder: string,
    parts: readonly PreparedUnit[],
  ): Promise<{ resolved: string; kind: 'directory' }> {
    // A run that has claimed a part and still has to fetch it must find it there.
    const claims = await this.stagedSources.findActiveByPaths(parts.map((part) => part.resolved));
    const waitedFor = claims.find(({ status }) => status === 'claimed');

    if (waitedFor != null) {
      throw new ConflictException(
        `${path.basename(waitedFor.sourcePath)} is already being imported by another run`,
      );
    }

    let resolved = parts.find(({ kind }) => kind === 'directory')?.resolved;

    // A folder of that name that is not in this batch can be another run's.
    for (let n = 1; resolved == null; n += 1) {
      const candidate = n === 1 ? folder : `${folder} (${n})`;

      if ((await lstat(candidate).catch(() => null)) == null) {
        resolved = candidate;
      }
    }

    await this.ensureDir(resolved);

    for (const part of parts) {
      if (part.kind === 'file') {
        await rename(part.resolved, path.join(resolved, path.basename(part.resolved)));
      }
    }

    return { resolved, kind: 'directory' };
  }

  /**
   * One user's inbox subtree — the shared root, the user's own folder, and
   * the service drop folders inside it — created where missing.
   *
   * Freshly-created directories are made world-writable with the sticky bit —
   * /tmp's answer to this exact problem. The api container runs as root, so
   * without this each folder lands on the host root-owned 755 and the desktop
   * user cannot move archives in, which is the entire point of the folder.
   * Safe because the inbox only ever holds COPIES the importer consumes; the
   * sticky bit keeps one local user from removing another's. Only on
   * creation: an operator who tightened the mode afterwards stays tightened.
   * The mkdir mode argument is masked by umask, hence the explicit chmod.
   */
  private async ensureInboxTree(userDir: string): Promise<void> {
    await this.ensureDir(inboxRoot());
    await this.ensureDir(userDir);

    // The per-service drop folders. Best-effort past this point: a read-only
    // mount keeps working as a plain inbox without them.
    await this.ensureServiceFolders(userDir);
  }

  /** Create one directory if missing, with the 1777 treatment on creation only. */
  private async ensureDir(dir: string): Promise<void> {
    const existed = await lstat(dir).then(
      () => true,
      () => false,
    );

    if (!existed) {
      await mkdir(dir, { recursive: true });
      await chmod(dir, 0o1777).catch(() => undefined);
    }
  }

  /**
   * Create any missing service drop folders — top-level only, per
   * {@link serviceInboxFolders}.
   *
   * Never `recursive`, so ONLY a directory this call actually made gets the
   * inbox's own 1777 treatment — the api container runs as root, and without
   * the chmod a freshly-created `amazon/` would be root-owned 755 and the
   * desktop user could not drop anything into it. A folder that already
   * exists is left exactly as the operator has it, tightened modes included.
   */
  private async ensureServiceFolders(inboxDir: string): Promise<void> {
    for (const folder of serviceInboxFolders()) {
      const target = path.join(inboxDir, folder);

      try {
        await mkdir(target);
        await chmod(target, 0o1777).catch(() => undefined);
      } catch {
        // Exists already, or the mount will not have it — neither is this
        // scan's problem.
      }
    }
  }

  private async walk(inboxDir: string, state: WalkState, units: InboxUnit[]): Promise<void> {
    let entries: Dirent[];

    try {
      entries = await readdir(inboxDir, { withFileTypes: true });
    } catch {
      // Vanished mid-scan (a batch consumed it) is not an error; the next
      // scan will not see it either.
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (units.length >= MAX_UNITS || state.entries >= MAX_ENTRIES) {
        state.truncated = true;

        return;
      }

      state.entries += 1;

      if (entry.isSymbolicLink()) {
        state.symlinks += 1;
        continue;
      }

      if (JUNK_NAMES.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }

      const fullPath = path.join(inboxDir, entry.name);

      // What either pass over this entry could not read, and whether any of it
      // was worth telling anyone.
      let partlyUnreadable = false;
      const onUnreadable: OnUnreadable = (target, err) => {
        partlyUnreadable = this.noteUnreadable(state, inboxDir, target, err) || partlyUnreadable;
      };

      if (entry.isFile()) {
        let size: number;

        try {
          size = (await lstat(fullPath)).size;
        } catch (err: unknown) {
          onUnreadable(fullPath, err);
          continue;
        }

        units.push({
          path: entry.name,
          kind: 'file',
          sizeBytes: size,
          fileCount: 1,
          // Recognition is purely advisory — a file that could not be
          // recognized in time is still a unit; hiding bytes that exist
          // reads as "your archive vanished".
          recognized: (await this.recognize(fullPath, entry.name, state)) ?? [],
          declared: this.declaredTitles(entry.name),
          activeRunId: null,
          claimed: false,
          sizeApproximate: false,
          partlyUnreadable: false,
        });
        continue;
      }

      if (!entry.isDirectory()) {
        continue;
      }

      if (!(await this.hasFileWithin(fullPath, { entries: 0 }, onUnreadable))) {
        continue;
      }

      // A fresh budget per unit: sizing a huge export must not consume the
      // walk's discovery budget and strand its siblings. See
      // MAX_UNIT_SIZING_ENTRIES.
      const budget = { entries: 0, exhausted: false };
      const aggregate = await this.aggregate(fullPath, budget, onUnreadable);

      // The probe saw names that sizing could not open. Nothing here can be
      // read, so there is nothing to offer; `unreadable` says why.
      if (partlyUnreadable && aggregate.fileCount === 0 && !budget.exhausted) {
        continue;
      }

      units.push({
        path: entry.name,
        kind: 'directory',
        sizeBytes: aggregate.sizeBytes,
        fileCount: aggregate.fileCount,
        recognized: (await this.recognize(fullPath, entry.name, state)) ?? [],
        declared: this.declaredTitles(entry.name),
        activeRunId: null,
        claimed: false,
        sizeApproximate: budget.exhausted,
        partlyUnreadable,
      });
    }
  }

  /**
   * A folder unit's size, as a batch is about to start it. Throws for a folder
   * the server cannot read anything from: it would size as zero bytes and be
   * taken into a run that finds nothing in it.
   */
  private async sizeForImport(dir: string): Promise<number> {
    let failure: unknown;
    const { sizeBytes, fileCount } = await this.aggregate(
      dir,
      { entries: 0, exhausted: false },
      (target, err) => {
        if (target === dir && !vanished(err)) {
          failure = err;
        }
      },
    );

    if (failure != null && fileCount === 0) {
      throw new Error(`Cannot import this folder: ${unreadableReason(failure)}`);
    }

    return sizeBytes;
  }

  /**
   * Record that the scan could not read `target`. False for what is not worth
   * telling anyone: something that has since vanished, and the hidden and junk
   * names no import wants anyway — a drive copied from a
   * Mac or a NAS carries several that only their owner can open.
   */
  private noteUnreadable(state: WalkState, inboxDir: string, target: string, err: unknown): boolean {
    if (vanished(err)) {
      return false;
    }

    const segments = path.relative(inboxDir, target).split(path.sep);

    if (segments.some((segment) => segment.startsWith('.') || JUNK_NAMES.has(segment))) {
      return false;
    }

    const relative = segments.join('/');

    if (!state.unreadable.has(relative)) {
      if (state.unreadable.size >= MAX_UNREADABLE_LISTED) {
        state.unreadableTruncated = true;
      } else {
        state.unreadable.set(relative, unreadableReason(err));
      }
    }

    return true;
  }

  /**
   * Does the folder hold at least one regular file?
   *
   * The cheap gate that keeps empty drop folders (and a user's empty
   * scaffolding) out of the listing without any recognition at all. Early
   * exit on the first file; never follows symlinks; stops at
   * PROBE_ENTRY_BUDGET entries, however deep they sit. An unreadable subtree
   * holds nothing that can be offered, so it counts for nothing here — and is
   * reported, because it is not known to be empty.
   */
  private async hasFileWithin(
    dir: string,
    budget: { entries: number },
    onUnreadable: OnUnreadable,
  ): Promise<boolean> {
    let entries: Dirent[];

    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err: unknown) {
      onUnreadable(dir, err);

      return false;
    }

    for (const entry of entries) {
      if (budget.entries >= PROBE_ENTRY_BUDGET) {
        // Too big to finish probing is the opposite of empty: offer it.
        return true;
      }

      budget.entries += 1;

      if (entry.isSymbolicLink() || entry.name.startsWith('.') || JUNK_NAMES.has(entry.name)) {
        continue;
      }

      if (entry.isFile()) {
        return true;
      }

      if (
        entry.isDirectory() &&
        (await this.hasFileWithin(path.join(dir, entry.name), budget, onUnreadable))
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * What the importers make of one path, inside the scan's time budget.
   *
   * Returns null — "could not answer in time" — when the scan's budget is
   * spent or this one call outlives its own ceiling, and marks the scan
   * truncated so the client knows chips may be missing. Recognition is purely
   * advisory now: units are decided by location, and the parse stage
   * re-recognizes properly once a run owns the bytes.
   *
   * Inside a service drop folder, only THAT service's importers are asked —
   * `spotify/` can only hold what the Spotify importer reads, and the
   * all-importers fan-out is the scan's dominant cost — and the narrow set
   * affords a full-width descent. The inbox root and folders matching no
   * service still get every importer, over a thinner slice per directory:
   * there the location says nothing about the bytes.
   */
  private async recognize(
    target: string,
    relative: string,
    state: WalkState,
  ): Promise<InboxUnitRecognition[] | null> {
    const declared = declaredSourcesForInboxUnit(relative);
    const only = declared == null ? undefined : new Set(declared);

    // The stamp identifies the path's current content cheaply. Unstattable
    // paths (vanished mid-scan) skip the cache and fail closed below.
    const info = await lstat(target).catch(() => null);
    const stamp = info == null ? null : `${info.mtimeMs}:${info.size}`;

    if (stamp != null) {
      const cached = this.recognitionCache.get(target);

      if (cached != null && cached.stamp === stamp && cached.expiresAt > Date.now()) {
        return cached.value;
      }
    }

    const remaining = state.recognitionDeadline - Date.now();

    if (remaining <= 0) {
      state.recognitionPartial = true;

      return null;
    }

    const entry: DirEntry = {
      filename: path.basename(target),
      fullPath: target,
      fsRoot: target,
    };

    let timer: NodeJS.Timeout | undefined;

    try {
      const matches = await Promise.race([
        dataSourcesRecognize(
          undefined,
          entry,
          {},
          {
            descend: true,
            maxDepth: RECOGNITION_MAX_DEPTH,
            maxEntriesPerDir: only == null ? 50 : 200,
            only,
          },
        ),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), Math.min(remaining, SCAN_RECOGNITION_TIMING.perCallMs));
          timer.unref?.();
        }),
      ]);

      if (matches == null) {
        // A timeout is NOT an answer — never cached, so the next scan tries
        // again with a fresh budget.
        state.recognitionPartial = true;
        this.logger.debug('Recognition timed out during inbox scan', {
          target: path.basename(target),
        });

        return null;
      }

      // One chip per data source, at its best confidence. The registry
      // deliberately keeps sibling matches (two files independently claimed
      // by one importer are two real matches — the parse stage needs both),
      // but as CHIPS a folder of thirty mboxes must read "Email", not
      // "Email ×30".
      const seen = new Set<string>();
      const value = matches
        .sort((a, b) => b.recognition.confidence - a.recognition.confidence)
        .filter((match) => {
          if (seen.has(match.data_source.name)) {
            return false;
          }

          seen.add(match.data_source.name);

          return true;
        })
        .map((match) => ({
          dataSource: match.data_source.name,
          title: match.data_source.title,
          confidence: match.recognition.confidence,
        }));

      if (stamp != null) {
        this.remember(target, stamp, value, info?.isDirectory() === true);
      }

      return value;
    } catch (err: unknown) {
      // Recognition is advisory on this surface; a parser that chokes on a
      // half-written file must not hide the unit from the listing.
      this.logger.debug('Recognition failed during inbox scan', {
        target: path.basename(target),
        error: (err as Error).message,
      });

      return [];
    } finally {
      if (timer != null) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Display titles for the importers a unit's location declares, importer
   * name standing in when the registry has no entry (a stub, or a test
   * without the registry loaded).
   */
  private declaredTitles(unitRelPath: string): string[] {
    const declared = declaredSourcesForInboxUnit(unitRelPath);

    if (declared == null) {
      return [];
    }

    const registered = allDataSources();

    return declared.map((name) => registered.find((source) => source.name === name)?.title ?? name);
  }

  /**
   * Store one recognition verdict, evicting oldest-inserted entries past the
   * cap — Map iteration order is insertion order, and a scan re-inserts what
   * it re-verifies, so the front of the map is the stalest.
   */
  private remember(target: string, stamp: string, value: InboxUnitRecognition[], isDirectory: boolean): void {
    const ttl =
      isDirectory && value.length === 0 ? SCAN_RECOGNITION_CACHE.emptyDirTtlMs : SCAN_RECOGNITION_CACHE.ttlMs;

    this.recognitionCache.delete(target);
    this.recognitionCache.set(target, {
      stamp,
      expiresAt: Date.now() + ttl,
      value,
    });

    while (this.recognitionCache.size > SCAN_RECOGNITION_CACHE.maxEntries) {
      const oldest = this.recognitionCache.keys().next().value;

      if (oldest == null) {
        break;
      }

      this.recognitionCache.delete(oldest);
    }
  }

  /**
   * Recursive size/count for ONE directory unit, bounded by its own entry
   * budget. Advisory: a unit bigger than the budget reports floor values —
   * never fewer units for the rest of the scan. What it cannot read it leaves
   * out of the figures and reports to `onUnreadable`.
   */
  private async aggregate(
    dir: string,
    budget: { entries: number; exhausted: boolean },
    onUnreadable: OnUnreadable = () => undefined,
  ): Promise<{ sizeBytes: number; fileCount: number }> {
    let sizeBytes = 0;
    let fileCount = 0;

    let entries: Dirent[];

    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err: unknown) {
      onUnreadable(dir, err);

      return { sizeBytes, fileCount };
    }

    const files: string[] = [];
    const directories: string[] = [];

    for (const entry of entries) {
      if (budget.entries >= MAX_UNIT_SIZING_ENTRIES) {
        budget.exhausted = true;
        break;
      }

      budget.entries += 1;

      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(dir, entry.name);

      if (entry.isFile()) {
        files.push(fullPath);
      } else if (entry.isDirectory()) {
        directories.push(fullPath);
      }
    }

    // A large recognized unit is still one unit, but its display metadata can
    // contain tens of thousands of files. The old serial lstat loop turned a
    // 25,000-file scan into a two-minute timeout on the local filesystem. Keep
    // the work bounded so this remains friendly to the appliance's file-descriptor
    // and thread-pool budgets while allowing independent files to progress in
    // parallel.
    for (let offset = 0; offset < files.length; offset += AGGREGATE_STAT_CONCURRENCY) {
      const batch = files.slice(offset, offset + AGGREGATE_STAT_CONCURRENCY);
      const sizes = await Promise.all(
        batch.map(async (fullPath) => {
          try {
            return (await lstat(fullPath)).size;
          } catch (err: unknown) {
            // Vanished mid-walk is fine, the aggregate is advisory. A folder
            // that lists but cannot be searched is the folder's problem.
            onUnreadable(dir, err);

            return null;
          }
        }),
      );

      for (const size of sizes) {
        if (size != null) {
          sizeBytes += size;
          fileCount += 1;
        }
      }
    }

    for (const nestedDir of directories) {
      const nested = await this.aggregate(nestedDir, budget, onUnreadable);

      sizeBytes += nested.sizeBytes;
      fileCount += nested.fileCount;
    }

    return { sizeBytes, fileCount };
  }
}
