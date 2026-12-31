import { lstat, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { Injectable } from '@nestjs/common';

import { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';

import { REJECTED_DIR } from '../archive/unpack';
import { listFiles } from '../datasources/fsWalk';

/**
 * The working directory a run owns, from first byte to cleanup.
 *
 * A run's stages are separate jobs on separate workers, so the tree `unpack`
 * produces has to outlive the job that produced it and be findable by the job
 * that reads it. Deriving the path from the run id rather than minting a temp
 * directory is what makes that work across a restart: a worker that picks up
 * `parse` after a crash resolves the same directory `unpack` filled, and finds
 * the extracted tree still there.
 *
 * It is also the reason cleanup is explicit. Nothing here is reclaimed by the
 * OS — these directories hold tens of gigabytes, under `config.import.scratchDir`
 * rather than `/tmp`, which is tmpfs on a stock appliance and would consume RAM
 * until the machine died.
 */
@Injectable()
export class ImportScratchService {
  constructor(private readonly logger: LoggerService) {
    this.logger.setContext(ImportScratchService.name);
  }

  /**
   * The run's directory, created if absent.
   *
   * Scoped by user then run so a stray directory names its owner, and so the
   * whole of one person's importer scratch can be reclaimed with one path.
   */
  async ensureDir(userId: string, runId: string): Promise<string> {
    const dir = this.dirFor(userId, runId);

    await mkdir(dir, { recursive: true });

    return dir;
  }

  /** The run's directory path. Pure — makes nothing, touches nothing. */
  dirFor(userId: string, runId: string): string {
    return path.join(config.import.scratchDir, userId, runId);
  }

  /**
   * Whether the run still has a working folder: its own, or one an earlier
   * version left in the old scratch folder (see {@link leftBehindDir}).
   */
  async exists(userId: string, runId: string): Promise<boolean> {
    if (await isDirectory(this.dirFor(userId, runId))) {
      return true;
    }

    return (await this.leftBehindDir(userId, runId)) != null;
  }

  /**
   * Whether the run's own folder has anything in it. A stage that runs again
   * after the folder was deleted gets a new, empty one ({@link ensureDir}).
   */
  async holdsFiles(userId: string, runId: string): Promise<boolean> {
    const entries = await readdir(this.dirFor(userId, runId)).catch(() => []);

    return entries.length > 0;
  }

  /**
   * The archives still in the run's folder. The unpack deletes one as soon as
   * everything in it is out, and the media stage deletes what it stored, so
   * once a run is over these did not come out whole and are stored nowhere.
   */
  async archives(userId: string, runId: string): Promise<string[]> {
    return listFiles(this.dirFor(userId, runId), {
      maxDepth: Infinity,
      match: (name) => name.toLowerCase().endsWith('.zip'),
    });
  }

  /** {@link leftBehindRunDir} for this run. */
  async leftBehindDir(userId: string, runId: string): Promise<string | null> {
    return leftBehindRunDir(userId, runId, this.dirFor(userId, runId));
  }

  /**
   * Reclaim a run's directory, or all of it but the files in `except`.
   *
   * Best-effort: a failure here is disk left behind, never a failed import, so
   * it is logged rather than thrown. The alternative — failing a finished run
   * because its scratch could not be removed — reports a successful import as
   * broken, which is the worse of the two.
   */
  async reclaim(userId: string, runId: string, except: readonly string[] = []): Promise<boolean> {
    const dir = this.dirFor(userId, runId);

    try {
      await removeAllBut(except, dir);

      return true;
    } catch (err) {
      this.logger.warn('Failed to reclaim import scratch directory', {
        dir,
        runId,
        error: (err as Error).message,
      });

      return false;
    }
  }
}

/**
 * Delete `target`, but none of `files`. The folder the unpack sets archives
 * aside in stays whole, for the note beside each one that says why.
 */
async function removeAllBut(files: readonly string[], target: string): Promise<void> {
  if (!files.some((file) => file === target || file.startsWith(target + path.sep))) {
    await rm(target, { recursive: true, force: true });
  } else if (!files.includes(target) && path.basename(target) !== REJECTED_DIR) {
    for (const entry of await readdir(target)) {
      await removeAllBut(files, path.join(target, entry));
    }
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A run's folder where an earlier version kept scratch, when it is still there
 * and the run's own folder (`ownDir`) holds nothing. Null everywhere but the
 * Windows desktop (`import.previousWorkDir` unset).
 *
 * There scratch moved from the import folder on C: onto a Docker volume, and a
 * step at start moves each run's folder across. One it could not move (no room
 * on either disk, a copy that failed) stays at
 * `<previousWorkDir>/scratch/<user>/<run>`, and for an inbox import that can be
 * the only copy of the export. Nothing reads or writes the files there: this
 * only lets a run that has them be kept, and be told apart from one whose files
 * are gone. A link is not a folder here, as in the move.
 */
export async function leftBehindRunDir(
  userId: string,
  runId: string,
  ownDir: string,
): Promise<string | null> {
  const previous = config.import.previousWorkDir.trim();

  if (previous === '') {
    return null;
  }

  const dir = path.join(previous, 'scratch', userId, runId);

  try {
    if (!(await lstat(dir)).isDirectory() || (await lstat(path.dirname(dir))).isSymbolicLink()) {
      return null;
    }
  } catch {
    return null;
  }

  const own = await readdir(ownDir).catch(() => []);

  return own.length === 0 ? dir : null;
}
