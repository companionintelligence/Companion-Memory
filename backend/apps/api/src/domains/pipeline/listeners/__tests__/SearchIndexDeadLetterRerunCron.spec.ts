import type { DataSource } from 'typeorm';

import type { EmbeddingGenerationService } from '@ci/common/embeddings';
import type { LoggerService } from '@ci/common/logging';
import { SEARCH_INDEX_QUEUE } from '@ci/domains/search-ingress/constants';

import { SEARCH_INDEX_RERUN_BATCH, SEARCH_INDEX_RERUN_LIMIT } from '../../constants';
import type { PipelineRunService } from '../../services/PipelineRunService';
import { SearchIndexDeadLetterRerunCron } from '../SearchIndexDeadLetterRerunCron';

/**
 * The control flow of one pass, against doubles: when the model is asked, when
 * the replay path is called and with what cap and that a failed pass never
 * escapes the schedule. Which letters are due is SQL. It is tested against
 * Postgres in `__tests__/searchIndexDeadLetterRerun.integration.spec.ts`.
 */
describe('SearchIndexDeadLetterRerunCron', () => {
  const logger = {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };

  function replayed(id: string) {
    return {
      id,
      eventName: 'person.updated',
      queue: SEARCH_INDEX_QUEUE,
      jobIds: [`job-${id}`],
      replayedAt: new Date(),
    };
  }

  let query: jest.Mock;
  let checkEmbedder: jest.Mock;
  let replayDeadLettersForAppliance: jest.Mock;
  let cron: SearchIndexDeadLetterRerunCron;

  beforeEach(() => {
    jest.clearAllMocks();

    query = jest.fn(async () => [{ id: 'letter-1' }, { id: 'letter-2' }]);
    checkEmbedder = jest.fn(async () => ({ ok: true }));
    replayDeadLettersForAppliance = jest.fn(async (ids: string[]) => ({
      requested: ids.length,
      claimed: ids.length,
      limit: ids.length,
      replayed: ids.map((id) => replayed(id)),
      failed: [],
      skipped: [],
      notAttempted: [],
    }));

    cron = new SearchIndexDeadLetterRerunCron(
      { query } as unknown as DataSource,
      { replayDeadLettersForAppliance } as unknown as PipelineRunService,
      { checkEmbedder } as unknown as EmbeddingGenerationService,
      logger as unknown as LoggerService,
    );
  });

  it('picks from the search-index queue only, under the limit, one batch at a time', async () => {
    await cron.rerun();

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([
      SEARCH_INDEX_QUEUE,
      SEARCH_INDEX_RERUN_LIMIT,
      SEARCH_INDEX_RERUN_BATCH,
    ]);
  });

  it('replays the due letters through the shared replay path, capped at the limit', async () => {
    await expect(cron.rerun()).resolves.toEqual({
      due: 2,
      modelAnswered: true,
      rerun: 2,
      failed: 0,
      notSent: 0,
    });

    expect(replayDeadLettersForAppliance).toHaveBeenCalledWith(['letter-1', 'letter-2'], {
      maxReplayCount: SEARCH_INDEX_RERUN_LIMIT,
    });
  });

  it('does not ask the model when nothing is due', async () => {
    query.mockResolvedValueOnce([]);

    await expect(cron.rerun()).resolves.toEqual({
      due: 0,
      modelAnswered: null,
      rerun: 0,
      failed: 0,
      notSent: 0,
    });
    expect(checkEmbedder).not.toHaveBeenCalled();
    expect(replayDeadLettersForAppliance).not.toHaveBeenCalled();
  });

  it('replays nothing while the model does not answer and says why', async () => {
    checkEmbedder.mockResolvedValueOnce({ ok: false, reason: 'fetch failed' });

    await expect(cron.rerun()).resolves.toEqual({
      due: 2,
      modelAnswered: false,
      rerun: 0,
      failed: 0,
      notSent: 0,
    });
    expect(replayDeadLettersForAppliance).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.any(String), { due: 2, reason: 'fetch failed' });
  });

  it('counts letters the replay could not send as failed', async () => {
    replayDeadLettersForAppliance.mockResolvedValueOnce({
      requested: 2,
      claimed: 2,
      limit: 2,
      replayed: [replayed('letter-1')],
      failed: [{ id: 'letter-2', eventName: 'person.updated', reason: 'send failed' }],
      skipped: [],
      notAttempted: [],
    });

    await expect(cron.rerun()).resolves.toEqual({
      due: 2,
      modelAnswered: true,
      rerun: 1,
      failed: 1,
      notSent: 0,
    });
  });

  it('reports the letters released unsent after a failed send, in one log line', async () => {
    replayDeadLettersForAppliance.mockResolvedValueOnce({
      requested: 2,
      claimed: 2,
      limit: 2,
      replayed: [],
      failed: [{ id: 'letter-1', eventName: 'person.updated', reason: 'queue search-index is paused' }],
      skipped: [],
      notAttempted: ['letter-2'],
    });

    await expect(cron.rerun()).resolves.toEqual({
      due: 2,
      modelAnswered: true,
      rerun: 0,
      failed: 1,
      notSent: 1,
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ failed: 1, notSent: 1, sendFailure: 'queue search-index is paused' }),
    );
  });

  it('logs a failed pass on the schedule instead of throwing', async () => {
    query.mockRejectedValueOnce(new Error('connection terminated'));

    await expect(cron.rerunOnSchedule()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ message: 'connection terminated' }),
    );
  });
});
