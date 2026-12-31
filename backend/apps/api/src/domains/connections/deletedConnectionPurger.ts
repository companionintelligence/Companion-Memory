import type { ModuleRef } from '@nestjs/core';

import type { LoggerService } from '@ci/common/logging';

/**
 * Removes what a job stored for a connection that was deleted while the job ran. The privacy
 * domain's `DataDeletionService` implements it and `PrivacyModule` binds
 * {@link DELETED_CONNECTION_PURGER} to it.
 *
 * A token rather than the class, because the privacy domain depends on this one and on the import
 * domain, whose stages need it too: importing it there would close a cycle. The pattern is that of
 * `ACCOUNT_GRANT_REVOKER`.
 */
export const DELETED_CONNECTION_PURGER = 'DELETED_CONNECTION_PURGER';

export interface DeletedConnectionPurger {
  /**
   * If the connection is gone, stop its imports and delete its rows again, as its deletion did.
   * Waits for a deletion that has not finished, and does nothing while the connection exists.
   *
   * @returns how many rows were deleted.
   */
  purgeLateRows(userId: string, connectionId: string): Promise<number>;
}

/**
 * For a sync job or an import stage that has stopped writing. Deleting a connection removes what is
 * stored at that moment and does not wait for running work, so what the work stored afterwards is
 * removed here. Never rejects: `DeletedConnectionSweepCron` repeats every night what fails here.
 */
export async function purgeIfConnectionDeleted(
  moduleRef: ModuleRef | undefined,
  logger: LoggerService,
  { userId, connectionId }: { userId: string; connectionId: string },
): Promise<void> {
  try {
    await moduleRef
      ?.get<DeletedConnectionPurger>(DELETED_CONNECTION_PURGER, { strict: false })
      .purgeLateRows(userId, connectionId);
  } catch (err) {
    logger.error('Could not remove what a job stored for a deleted connection; the nightly sweep will', {
      err,
      connectionId,
    });
  }
}
