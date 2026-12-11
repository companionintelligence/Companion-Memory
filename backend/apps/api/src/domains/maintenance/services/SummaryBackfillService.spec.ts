import { SummaryBackfillService } from './SummaryBackfillService';

const USER = '00000000-0000-0000-0000-0000000000aa';

type PeriodType = 'hourly' | 'daily' | 'weekly' | 'monthly';

const FUNCTION_TO_PERIOD: Record<string, PeriodType> = {
  hourly_summary: 'hourly',
  daily_summary: 'daily',
  weekly_summary: 'weekly',
  monthly_summary: 'monthly',
};

interface DispatchCall {
  functionName: string;
  startTime: string;
  endTime: string;
  singletonKey: string;
}

interface FakeOptions {
  /** Pre-existing summary period_starts (epoch ms), per period type. */
  existing?: Partial<Record<PeriodType, number[]>>;
  /** UTC day-starts whose every hour the activity pre-check should report as non-empty. */
  activityDays?: Date[];
  /** Single UTC hour-starts the activity pre-check should report as non-empty. */
  activityHours?: Date[];
  /** MIN/MAX(time) the auto-range query should answer when no explicit bounds are given. */
  minMax?: { min: Date; max: Date } | null;
  /** Dispatches that should be reported as "already pending" (dedup) instead of newly enqueued. */
  dedupeKeys?: Set<string>;
  /**
   * Dispatches whose job finishes without a summary row: the summary service
   * found nothing in the window or the job ran out of retries.
   */
  neverLandKeys?: Set<string>;
  /** Dispatches whose job stays waiting or running and never lands a row. */
  stuckKeys?: Set<string>;
}

const HOUR_MS = 60 * 60 * 1000;

function makeService(opts: FakeOptions = {}) {
  const store: Record<PeriodType, Set<number>> = {
    hourly: new Set(opts.existing?.hourly ?? []),
    daily: new Set(opts.existing?.daily ?? []),
    weekly: new Set(opts.existing?.weekly ?? []),
    monthly: new Set(opts.existing?.monthly ?? []),
  };
  const activityDays = opts.activityDays ?? [];
  const activityHourStarts = [
    ...new Set([
      ...activityDays.flatMap((day) => Array.from({ length: 24 }, (_, h) => day.getTime() + h * HOUR_MS)),
      ...(opts.activityHours ?? []).map((hour) => hour.getTime()),
    ]),
  ].sort((a, b) => a - b);
  const minMax = opts.minMax ?? null;
  const dedupeKeys = opts.dedupeKeys ?? new Set<string>();
  const neverLandKeys = opts.neverLandKeys ?? new Set<string>();
  const stuckKeys = opts.stuckKeys ?? new Set<string>();
  const dispatched: DispatchCall[] = [];

  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('MIN(t)')) {
      return [{ min_t: minMax?.min ?? null, max_t: minMax?.max ?? null }];
    }

    // The pre-check's own bounds, as the SQL applies them: [start, end).
    const [, from, to] = params as [string, Date, Date];
    const inRange = activityHourStarts.filter((t) => t >= from.getTime() && t < to.getTime());

    if (sql.includes("date_trunc('hour'")) {
      return inRange.map((t) => ({ hour: new Date(t) }));
    }

    if (sql.includes("date_trunc('day'")) {
      const days = new Set(inRange.map((t) => t - (t % (24 * HOUR_MS))));

      return [...days].map((t) => ({ day: new Date(t) }));
    }

    return [];
  });

  interface FakeQueryBuilder {
    select: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    getRawMany: jest.Mock;
  }

  const getRepository = jest.fn(() => ({
    createQueryBuilder: jest.fn((): FakeQueryBuilder => {
      let periodType: PeriodType | null = null;
      const qb: FakeQueryBuilder = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn((condition: string, params: Record<string, unknown>) => {
          if (condition.includes('periodType')) {
            periodType = params.periodType as PeriodType;
          }

          return qb;
        }),
        getRawMany: jest.fn(async () => {
          if (periodType == null) {
            return [];
          }

          return [...store[periodType]].map((t) => ({ periodStart: new Date(t) }));
        }),
      };

      return qb;
    }),
  }));

  const dataSource = { query, getRepository };

  const dispatch = jest.fn(
    async (
      _target: string,
      functionName: string,
      _userId: string,
      args: Record<string, unknown>,
      options: { singletonKey?: string },
    ) => {
      const singletonKey = options.singletonKey ?? '';
      dispatched.push({
        functionName,
        startTime: args.start_time as string,
        endTime: args.end_time as string,
        singletonKey,
      });

      // A dedup (singletonKey collision) means a job is ALREADY pending for
      // this window — it still lands its row on its own, just not as a NEW
      // enqueue from this call. `neverLandKeys` and `stuckKeys` are the jobs
      // that never write one.
      if (!neverLandKeys.has(singletonKey) && !stuckKeys.has(singletonKey)) {
        const periodType = FUNCTION_TO_PERIOD[functionName];
        store[periodType].add(new Date(args.start_time as string).getTime());
      }

      return !dedupeKeys.has(singletonKey);
    },
  );

  // Every job but a stuck one has finished by the time anything asks.
  const pendingKeys = jest.fn(
    async (_target: string, keys: readonly string[]) => new Set(keys.filter((key) => stuckKeys.has(key))),
  );

  const pythonFunctionService = { dispatch, pendingKeys };
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  const service = new SummaryBackfillService(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dataSource as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pythonFunctionService as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    logger as any,
  );

  return { service, dispatched, store };
}

describe('SummaryBackfillService.backfill', () => {
  it('returns an empty, range:null result when there is no activity and no explicit range', async () => {
    const { service, dispatched } = makeService({ minMax: null });

    const result = await service.backfill(USER);

    expect(result.range).toBeNull();
    expect(dispatched).toHaveLength(0);
  });

  it('cascades hourly -> daily -> weekly -> monthly over a 2-day window with no pre-existing summaries', async () => {
    // Two consecutive Mondays-in-the-same-week days, same month, so exactly
    // one weekly and one monthly window is expected alongside 2 daily / 48 hourly.
    const day1 = new Date('2023-01-16T00:00:00.000Z'); // Monday
    const day2 = new Date('2023-01-17T00:00:00.000Z'); // Tuesday
    const start = day1;
    const end = new Date('2023-01-18T00:00:00.000Z');

    const { service, dispatched, store } = makeService({ activityDays: [day1, day2] });

    const result = await service.backfill(USER, { startTime: start, endTime: end });

    expect(result.range).toEqual({ start: start.toISOString(), end: end.toISOString() });
    expect(result.daysWithActivity).toBe(2);
    expect(result.daysAlreadySummarized).toBe(0);
    expect(result.daysWithoutLandedHourly).toEqual([]);

    expect(result.hourly).toMatchObject({
      enqueued: 48,
      deduped: 0,
      landed: 48,
      expected: 48,
      drained: true,
    });
    expect(result.daily).toMatchObject({ enqueued: 2, deduped: 0, landed: 2, expected: 2, drained: true });
    expect(result.weekly).toMatchObject({ enqueued: 1, deduped: 0, landed: 1, expected: 1, drained: true });
    expect(result.monthly).toMatchObject({ enqueued: 1, deduped: 0, landed: 1, expected: 1, drained: true });

    // Every hourly dispatch carries the same singletonKey shape the live cron uses.
    const hourlyKeys = dispatched
      .filter((d) => d.functionName === 'hourly_summary')
      .map((d) => d.singletonKey);
    expect(hourlyKeys).toContain(`fn:hourly_summary:${USER}:2023-01-16T00`);
    expect(hourlyKeys).toContain(`fn:hourly_summary:${USER}:2023-01-17T23`);

    expect(store.daily.size).toBe(2);
    expect(store.weekly.size).toBe(1);
    expect(store.monthly.size).toBe(1);
  });

  it('skips a day entirely (no hourly, no daily dispatch) when it already has a daily summary', async () => {
    const day1 = new Date('2023-01-16T00:00:00.000Z');
    const start = day1;
    const end = new Date('2023-01-17T00:00:00.000Z');

    const { service, dispatched } = makeService({
      activityDays: [day1],
      existing: { daily: [day1.getTime()] },
    });

    const result = await service.backfill(USER, { startTime: start, endTime: end });

    expect(result.daysWithActivity).toBe(1);
    expect(result.daysAlreadySummarized).toBe(1);
    expect(result.hourly.enqueued).toBe(0);
    expect(result.daily.enqueued).toBe(0);
    expect(dispatched).toHaveLength(0);
  });

  it('clamps the range to maxDays and reports truncated:true', async () => {
    const start = new Date('2023-01-01T00:00:00.000Z');
    const end = new Date('2023-01-20T00:00:00.000Z'); // 19 days

    const { service } = makeService({ activityDays: [] });

    const result = await service.backfill(USER, { startTime: start, endTime: end, maxDays: 2 });

    expect(result.truncated).toBe(true);
    expect(result.range).toEqual({
      start: start.toISOString(),
      end: new Date(start.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
  });

  it('skips the daily rollup and reports the day when its hourly jobs never finish', async () => {
    const day1 = new Date('2023-01-16T00:00:00.000Z');
    const start = day1;
    const end = new Date('2023-01-17T00:00:00.000Z');

    // Every hourly window for this day is dispatched but its job stays queued
    // or running past the drain timeout.
    const stuckKeys = new Set<string>();
    for (let h = 0; h < 24; h += 1) {
      const hour = new Date(day1.getTime() + h * 60 * 60 * 1000);
      stuckKeys.add(`fn:hourly_summary:${USER}:${hour.toISOString().slice(0, 13)}`);
    }

    const { service, dispatched } = makeService({ activityDays: [day1], stuckKeys });

    const result = await service.backfill(USER, {
      startTime: start,
      endTime: end,
      drainTimeoutMs: 5,
      drainPollIntervalMs: 1,
    });

    expect(result.hourly.enqueued).toBe(24);
    expect(result.hourly.landed).toBe(0);
    expect(result.hourly.drained).toBe(false);
    expect(result.daysWithoutLandedHourly).toEqual(['2023-01-16']);
    expect(result.daily.enqueued).toBe(0);
    expect(dispatched.filter((d) => d.functionName === 'daily_summary')).toHaveLength(0);
  });

  it('counts a pg-boss singletonKey collision as deduped, not enqueued', async () => {
    const day1 = new Date('2023-01-16T00:00:00.000Z');
    const start = day1;
    const end = new Date('2023-01-16T01:00:00.000Z'); // one hour only

    const dedupeKeys = new Set([`fn:hourly_summary:${USER}:2023-01-16T00`]);
    const { service } = makeService({ activityDays: [day1], dedupeKeys });

    const result = await service.backfill(USER, {
      startTime: start,
      endTime: end,
      drainTimeoutMs: 1_000,
      drainPollIntervalMs: 1,
    });

    expect(result.hourly.enqueued).toBe(0);
    expect(result.hourly.deduped).toBe(1);
    expect(result.hourly.expected).toBe(1);
    // Deduped does not mean lost: the row still lands (another job owns it).
    expect(result.hourly.landed).toBe(1);
    expect(result.hourly.drained).toBe(true);
  });

  describe('imported history', () => {
    // An account whose history holds one imported event at 09:00 on its first day.
    const start = new Date('2026-12-07T00:00:00.000Z');
    const end = new Date('2026-12-09T00:00:00.000Z');
    const nine = new Date('2026-12-07T09:00:00.000Z');
    const nineKey = `fn:hourly_summary:${USER}:2026-12-07T09`;

    it('queues a job only for the hour that holds something', async () => {
      const { service, dispatched } = makeService({ activityHours: [nine] });

      const result = await service.backfill(USER, { startTime: start, endTime: end });

      expect(
        dispatched.filter((d) => d.functionName === 'hourly_summary').map((d) => d.singletonKey),
      ).toEqual([nineKey]);
      expect(result.daysWithActivity).toBe(1);
      expect(result.hourly).toMatchObject({ enqueued: 1, landed: 1, expected: 1, drained: true });
      expect(result.daily).toMatchObject({ enqueued: 1, landed: 1, drained: true });
    });

    it('stops waiting once a job has finished without storing a summary', async () => {
      // The summary service stored nothing for the hour. Nothing else is coming,
      // so the drain has no reason to sit out its timeout.
      const { service } = makeService({ activityHours: [nine], neverLandKeys: new Set([nineKey]) });

      const startedAt = Date.now();
      const result = await service.backfill(USER, {
        startTime: start,
        endTime: end,
        drainTimeoutMs: 3_000,
        drainPollIntervalMs: 1,
      });

      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(result.hourly).toMatchObject({ enqueued: 1, landed: 0, expected: 1, drained: true });
      expect(result.daysWithoutLandedHourly).toEqual(['2026-12-07']);
      expect(result.daily.enqueued).toBe(0);
    });

    it('queues only that hour again on a second call when the first stored nothing', async () => {
      const { service, dispatched } = makeService({
        activityHours: [nine],
        neverLandKeys: new Set([nineKey]),
      });
      const options = { startTime: start, endTime: end, drainTimeoutMs: 3_000, drainPollIntervalMs: 1 };

      await service.backfill(USER, options);
      await service.backfill(USER, options);

      expect(dispatched.map((d) => d.singletonKey)).toEqual([nineKey, nineKey]);
    });
  });
});
