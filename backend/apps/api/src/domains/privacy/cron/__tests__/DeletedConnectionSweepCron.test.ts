import { MODULE_METADATA } from '@nestjs/common/constants';

import { CronRunStore } from '@ci/common/schedule';

import { PrivacyModule } from '../..';
import { DeletedConnectionSweepCron } from '../DeletedConnectionSweepCron';

const cronOver = (purgeDeletedConnections: jest.Mock) =>
  new DeletedConnectionSweepCron(
    { purgeDeletedConnections } as never,
    { setContext: jest.fn(), log: jest.fn() } as never,
  );

/** What the sweep deletes is in `DataDeletionService.test.ts`; this is about it being run at all. */
describe('DeletedConnectionSweepCron', () => {
  const recordSuccess = jest.spyOn(CronRunStore, 'recordSuccess').mockImplementation(() => undefined);

  beforeEach(() => recordSuccess.mockClear());
  afterAll(() => recordSuccess.mockRestore());

  it('runs the sweep', async () => {
    const sweep = jest.fn().mockResolvedValue(3);

    await cronOver(sweep).sweepOnSchedule();

    expect(sweep).toHaveBeenCalledTimes(1);
    expect(recordSuccess).toHaveBeenCalledTimes(1);
  });

  it('never records a failed sweep as a success', async () => {
    await cronOver(jest.fn().mockRejectedValue(new Error('connection lost'))).sweepOnSchedule();

    expect(recordSuccess).not.toHaveBeenCalled();
  });

  it('is a provider of the privacy module, without which nothing would run it', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PrivacyModule)).toContain(
      DeletedConnectionSweepCron,
    );
  });
});
