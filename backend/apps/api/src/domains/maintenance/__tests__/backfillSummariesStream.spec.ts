import { EventEmitter } from 'node:events';

import type { Request, Response } from 'express';

import type { RequestContext } from '@ci/common/context';

import { MaintenanceController } from '../controllers/MaintenanceController';
import type { SummaryBackfillResult } from '../services/SummaryBackfillService';

/**
 * The streamed summary backfill can wait on the model for many minutes with no
 * phase to report. The appliance gateway closes a response that says
 * nothing for 300 seconds. A tick line every ten seconds keeps it open.
 */

const USER = '00000000-0000-0000-0000-0000000000aa';

const RESULT: SummaryBackfillResult = {
  range: { start: '2026-12-07T00:00:00.000Z', end: '2026-12-09T00:00:00.000Z' },
  daysWithActivity: 1,
  daysAlreadySummarized: 0,
  daysWithoutLandedHourly: [],
  truncated: false,
  hourly: { enqueued: 1, deduped: 0, landed: 1, expected: 1, drained: true },
  daily: { enqueued: 1, deduped: 0, landed: 1, expected: 1, drained: true },
  weekly: { enqueued: 1, deduped: 0, landed: 1, expected: 1, drained: true },
  monthly: { enqueued: 1, deduped: 0, landed: 1, expected: 1, drained: true },
};

function streamedResponse() {
  const written: string[] = [];
  const res = {
    writableEnded: false,
    writeHead: jest.fn(),
    flushHeaders: jest.fn(),
    write: jest.fn((chunk: string) => {
      written.push(chunk);

      return true;
    }),
    end: jest.fn(() => {
      res.writableEnded = true;
    }),
  };
  const lines = () =>
    written
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  return { res, lines };
}

function controllerWith(summaryBackfillService: { backfill: jest.Mock }): MaintenanceController {
  // Only the summary backfill is reached on this route; every other
  // collaborator stays an empty stand-in.
  const args = Array.from({ length: MaintenanceController.length }, () => ({}));
  const controller = new MaintenanceController(
    ...(args as ConstructorParameters<typeof MaintenanceController>),
  );
  Object.assign(controller, { summaryBackfillService });

  return controller;
}

describe('POST /maintenance/backfill-summaries?stream=1', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('writes a tick every ten seconds while the backfill runs, then the result', async () => {
    jest.useFakeTimers();

    let finish: (result: SummaryBackfillResult) => void = () => undefined;
    const backfill = jest.fn(
      () =>
        new Promise<SummaryBackfillResult>((resolve) => {
          finish = resolve;
        }),
    );
    const controller = controllerWith({ backfill });
    const { res, lines } = streamedResponse();

    const streaming = controller.backfillSummaries(
      { userId: USER } as RequestContext,
      {},
      new EventEmitter() as unknown as Request,
      res as unknown as Response,
      '1',
      undefined,
    );

    await jest.advanceTimersByTimeAsync(25_000);
    expect(lines().map((line) => line.type)).toEqual(['tick', 'tick']);
    expect(lines()[0]).toEqual({ type: 'tick', at: expect.any(String) });

    finish(RESULT);
    await streaming;
    await jest.advanceTimersByTimeAsync(30_000);

    expect(lines().map((line) => line.type)).toEqual(['tick', 'tick', 'result']);
    expect(lines()[2]).toMatchObject({ type: 'result', hourly: RESULT.hourly });
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(backfill).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
  });
});
