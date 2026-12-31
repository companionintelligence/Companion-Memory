import { Injectable } from '@nestjs/common';

import { LoggerService } from '@ci/common/logging';
import { Cron } from '@ci/common/schedule';

import { DataDeletionService } from '../services/DataDeletionService';

/**
 * 02:45:02 daily, just before `OrphanCleanupCron` (02:50:35) removes from the
 * search index what no longer has a row. Second 2 is one that
 * common/schedule/__tests__/cronSecondOffsets.test.ts lists as free.
 */
export const DELETED_CONNECTION_SWEEP_CRON = '2 45 2 * * *';

/**
 * Schedule {@link DataDeletionService.purgeDeletedConnections}: the rows that a
 * sync job or an import left behind when its connection was deleted while it
 * ran and its worker stopped before it could remove them itself.
 *
 * Does not catch, for the reason `OrphanCleanupCron` gives: the schedule
 * wrapper logs a failure and records the run as failed.
 */
@Injectable()
export class DeletedConnectionSweepCron {
  constructor(
    private readonly dataDeletionService: DataDeletionService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(DeletedConnectionSweepCron.name);
  }

  // `exclusive`: a second sweep would only wait for the locks of the first.
  @Cron(DELETED_CONNECTION_SWEEP_CRON, {
    name: 'DeletedConnectionSweepCron.sweepOnSchedule',
    role: 'worker',
    exclusive: true,
  })
  async sweepOnSchedule(): Promise<void> {
    const deleted = await this.dataDeletionService.purgeDeletedConnections();

    this.logger.log('Nightly sweep of deleted connections complete', { deleted });
  }
}
