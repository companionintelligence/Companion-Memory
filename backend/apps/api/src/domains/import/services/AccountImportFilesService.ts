import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { LoggerService } from '@ci/common/logging';
import { isUuidInput } from '@ci/common/persistence';
import config from '@ci/configuration';
import type { PurgeImportFiles } from '@ci/domains/user';

import { inboxRoot } from '../sources/importRoots';

/**
 * Deletes what an account has in the import folders, for the purge of that
 * account: the trees its runs unpacked and its inbox.
 *
 * Both are one folder named by the account's id (`ImportScratchService.dirFor`,
 * `userInboxDir`), so they are found without its rows. An upload is not: its
 * folder is named by the drop, and `StagedSourceService.sweepUploadOrphans`
 * deletes one whose row is gone.
 */
@Injectable()
export class AccountImportFilesService implements PurgeImportFiles {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(AccountImportFilesService.name);
  }

  async deleteFilesOf(userId: string): Promise<void> {
    // The id becomes a path that is deleted with everything in it.
    if (!isUuidInput(userId)) {
      throw new Error(`Not an account id: ${JSON.stringify(userId)}`);
    }

    for (const root of accountFolderRoots()) {
      await rm(path.join(root, userId), { recursive: true, force: true });
    }
  }

  /**
   * {@link deleteFilesOf} for accounts that are already gone: purged by a
   * version that did not know these folders, or while an import was still
   * writing to its own.
   *
   * Only for an account the purge has a record of. A folder whose account is
   * merely unknown stays: after a reinstall or a restored database it can hold
   * the only copy of somebody's export.
   *
   * @returns how many accounts it did this for.
   */
  async sweepPurgedAccounts(): Promise<number> {
    const names = await Promise.all(accountFolderRoots().map((root) => readdir(root).catch(() => [])));
    const ids = [...new Set(names.flat())].filter(isUuidInput);

    if (ids.length === 0) {
      return 0;
    }

    const purged = await this.dataSource.query<Array<{ id: string }>>(
      `SELECT p.user_id AS id FROM ci.account_purges p
        WHERE p.user_id = ANY($1::uuid[])
          AND NOT EXISTS (SELECT 1 FROM ci.users u WHERE u.id = p.user_id)`,
      [ids],
    );

    let swept = 0;

    for (const { id } of purged) {
      try {
        await this.deleteFilesOf(id);
        swept += 1;
      } catch (err: unknown) {
        this.logger.error('Could not delete the import folders of a deleted account; will retry next sweep', {
          err,
          userId: id,
        });
      }
    }

    if (swept > 0) {
      this.logger.log('Deleted import folders left of deleted accounts', { accounts: swept });
    }

    return swept;
  }
}

/** The folders that hold one folder per account. */
function accountFolderRoots(): string[] {
  const roots = [config.import.scratchDir, inboxRoot()];
  const previous = config.import.previousWorkDir.trim();

  // The Windows desktop's old scratch folder: see `leftBehindRunDir`.
  return previous === '' ? roots : [...roots, path.join(previous, 'scratch')];
}
