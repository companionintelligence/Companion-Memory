import { DEFAULT_JOB_PRIORITY } from '@ci/domains/events';

import { DEFAULT_SLICE_SIZE, MAX_SLICE_SIZE, PIPELINE_QUEUES, STAGE_IDS } from '../../constants';
import { PipelineSliceEvent } from '../../events';
import {
  donorInWindowSql,
  ESTIMATE_LOCATION_VERSION,
  EstimateLocationStage,
  NO_DONOR_IN_WINDOW,
} from '../../stages/enrich/EstimateLocationStage';
import { DONOR_ARRIVAL_PAGE, LocationDonorArrivalService } from '../LocationDonorArrivalService';

/**
 * The paging, the ledger call and the dispatch, with a fake `DataSource`.
 * Which rows the page query finds is proven against Postgres in
 * `pipeline/__tests__/locationDonorArrival.integration.spec.ts`; this pins
 * what is done with them.
 */

const USER = '00000000-0000-4000-8000-00000000aaaa';
const FROM = '2024-03-10T09:00:00.000000Z';
const TO = '2024-03-10T11:00:00.000000Z';

function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function at(n: number): string {
  return `2024-03-10T10:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000000Z`;
}

function makeLogger() {
  return { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
}

/** The REAL stage, so the service reads its actual id, queue, version and predicate. */
const realStage = new EstimateLocationStage({} as never, makeLogger() as never);

/**
 * `pages` answers the page query in order; a page query past the last gets
 * nothing, as Postgres would.
 */
function make(
  pages: Array<Array<{ id: string; start_time: string }>>,
  grant = 1000,
  stage: unknown = realStage,
) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  let page = 0;
  const query = jest.fn(async (raw: string, params: unknown[] = []) => {
    statements.push({ sql: raw.replace(/\s+/g, ' ').trim(), params });

    return pages[page++] ?? [];
  });
  const reopen = jest.fn(async (_type: string, _stage: string, ids: string[]) => ids.length);
  const admissible = jest.fn(async () => grant);
  const sendMany = jest.fn(async () => undefined);
  const logger = makeLogger();
  const service = new LocationDonorArrivalService(
    { query } as never,
    { reopen } as never,
    { get: jest.fn(() => stage) } as never,
    { admissible } as never,
    { sendMany } as never,
    logger as never,
  );

  return { service, statements, reopen, admissible, sendMany, logger };
}

function rows(first: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: id(first + i), start_time: at(first + i) }));
}

describe('LocationDonorArrivalService.reopenNear', () => {
  it('re-opens and dispatches the rows the page finds, as slices of the stage', async () => {
    const h = make([rows(1, 3)]);

    const result = await h.service.reopenNear(USER, FROM, TO);

    expect(result).toEqual({ reopened: 3, dispatched: 3 });
    expect(h.reopen).toHaveBeenCalledWith('event', STAGE_IDS.ENRICH_ESTIMATE_LOCATION, [id(1), id(2), id(3)]);
    expect(h.admissible).toHaveBeenCalledWith(PIPELINE_QUEUES.ENRICH);
    expect(h.sendMany).toHaveBeenCalledTimes(1);
    expect(h.sendMany).toHaveBeenCalledWith(
      PIPELINE_QUEUES.ENRICH,
      [
        {
          name: PipelineSliceEvent,
          data: {
            stage: STAGE_IDS.ENRICH_ESTIMATE_LOCATION,
            entityType: 'event',
            userId: USER,
            ids: [id(1), id(2), id(3)],
            runId: null,
            shardId: null,
          },
        },
      ],
      { priority: DEFAULT_JOB_PRIORITY },
    );
  });

  it('asks only for this stage, this reason and the current version, with a donor now', async () => {
    const h = make([rows(1, 1)]);

    await h.service.reopenNear(USER, FROM, TO);

    const [{ sql, params }] = h.statements;

    expect(sql).toContain(`AND (${realStage.source.predicate!.replace(/\s+/g, ' ').trim()})`);
    expect(sql).toContain(
      donorInWindowSql('s', { user: '$1::uuid', gapSeconds: '$9::float8' }).replace(/\s+/g, ' ').trim(),
    );
    expect(sql).toContain("ps.status = 'skipped'");
    expect(sql).toContain('ps.stage_version >= $10::int');
    expect(sql).toContain('ORDER BY s.start_time, s.event_id');
    expect(params).toEqual([
      USER,
      FROM,
      TO,
      null,
      null,
      'event',
      STAGE_IDS.ENRICH_ESTIMATE_LOCATION,
      NO_DONOR_IN_WINDOW,
      24 * 3600,
      ESTIMATE_LOCATION_VERSION,
      DONOR_ARRIVAL_PAGE,
    ]);
    expect(DONOR_ARRIVAL_PAGE).toBe(MAX_SLICE_SIZE);
  });

  it('resumes each page after the last row of the one before', async () => {
    const h = make([rows(1, 2), rows(3, 2), rows(5, 1)]);

    const result = await h.service.reopenNear(USER, FROM, TO, 2);

    expect(result).toEqual({ reopened: 5, dispatched: 5 });
    expect(h.statements).toHaveLength(3);
    expect(h.statements.map(({ params }) => [params[3], params[4], params[10]])).toEqual([
      [null, null, 2],
      [at(2), id(2), 2],
      [at(4), id(4), 2],
    ]);
  });

  it('asks once more after a full last page and stops on the empty one', async () => {
    const h = make([rows(1, 2)]);

    const result = await h.service.reopenNear(USER, FROM, TO, 2);

    expect(result).toEqual({ reopened: 2, dispatched: 2 });
    expect(h.statements).toHaveLength(2);
    expect(h.reopen).toHaveBeenCalledTimes(1);
  });

  it('cuts a page into slices of the default slice size', async () => {
    const h = make([rows(1, DEFAULT_SLICE_SIZE * 2 + 5)]);

    await h.service.reopenNear(USER, FROM, TO);

    const [, jobs] = h.sendMany.mock.calls[0] as unknown as [string, Array<{ data: { ids: string[] } }>];

    expect(jobs.map((job) => job.data.ids.length)).toEqual([DEFAULT_SLICE_SIZE, DEFAULT_SLICE_SIZE, 5]);
  });

  it('dispatches no more slices than backpressure admits and leaves the rest re-opened', async () => {
    const h = make([rows(1, DEFAULT_SLICE_SIZE * 3)], 2);

    const result = await h.service.reopenNear(USER, FROM, TO);

    expect(result).toEqual({ reopened: DEFAULT_SLICE_SIZE * 3, dispatched: DEFAULT_SLICE_SIZE * 2 });
    expect((h.sendMany.mock.calls[0] as unknown as [string, unknown[]])[1]).toHaveLength(2);
  });

  it('spends the grant across pages, reading it once', async () => {
    const h = make([rows(1, 2), rows(3, 2), rows(5, 2)], 2);

    const result = await h.service.reopenNear(USER, FROM, TO, 2);

    // One slice per page, since each page is smaller than a slice.
    expect(result).toEqual({ reopened: 6, dispatched: 4 });
    expect(h.sendMany).toHaveBeenCalledTimes(2);
    expect(h.admissible).toHaveBeenCalledTimes(1);
  });

  it('re-opens without dispatching when the queue is full', async () => {
    const h = make([rows(1, 3)], 0);

    const result = await h.service.reopenNear(USER, FROM, TO);

    expect(result).toEqual({ reopened: 3, dispatched: 0 });
    expect(h.reopen).toHaveBeenCalledTimes(1);
    expect(h.sendMany).not.toHaveBeenCalled();
  });

  it('does nothing and logs nothing when no row has a donor now', async () => {
    const h = make([]);

    const result = await h.service.reopenNear(USER, FROM, TO);

    expect(result).toEqual({ reopened: 0, dispatched: 0 });
    expect(h.reopen).not.toHaveBeenCalled();
    expect(h.sendMany).not.toHaveBeenCalled();
    expect(h.logger.log).not.toHaveBeenCalled();
  });

  it('throws rather than page the same rows forever when the keyset does not advance', async () => {
    const same = rows(1, 2);
    const h = make([same, same]);

    await expect(h.service.reopenNear(USER, FROM, TO, 2)).rejects.toThrow(/advance its cursor/);
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a page size of %p', async (pageSize) => {
    const h = make([]);

    await expect(h.service.reopenNear(USER, FROM, TO, pageSize)).rejects.toThrow(/positive integer/);
    expect(h.statements).toHaveLength(0);
  });

  it('refuses a stage that records under more than one entity type', async () => {
    const twoTypes = Object.assign(Object.create(Object.getPrototypeOf(realStage)), realStage, {
      entityTypes: ['event', 'content'],
    });
    const h = make([], 1000, twoTypes);

    await expect(h.service.reopenNear(USER, FROM, TO)).rejects.toThrow(/exactly one/);
    expect(h.statements).toHaveLength(0);
  });
});
