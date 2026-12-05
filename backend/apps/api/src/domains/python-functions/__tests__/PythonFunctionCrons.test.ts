import type { DataSource } from 'typeorm';

import type { FeatureService } from '@ci/common/feature';
import type { LoggerService } from '@ci/common/logging';
import { CronRunStore } from '@ci/common/schedule';

import { PythonFunctionCrons } from '../cron/PythonFunctionCrons';
import type { PythonFunctionService } from '../services/PythonFunctionService';

const logger = { setContext() {}, log() {}, warn() {}, error() {} } as unknown as LoggerService;

/**
 * @param userIds onboarded users (`SELECT id FROM ci.users …`).
 * @param usersWithSummaries users the dossier precondition query returns;
 *   defaults to every onboarded user so the un-gated crons are unaffected.
 * @param usersWithLiveRun users with a prediction run still waiting or going.
 *   `dispatchUnlessRunning` skips them and hands everyone else to `dispatch`,
 *   as the real one does.
 * @param hbpeNightly the `hbpe.nightly` switch. On by default, as it ships.
 */
function makeCrons(
  userIds: string[],
  smartRotation = false,
  usersWithSummaries = userIds,
  usersWithLiveRun: string[] = [],
  hbpeNightly = true,
) {
  const rows = (ids: string[]) => ids.map((id) => ({ id }));
  // Untyped on purpose: assertions read the bound parameters (calls[n][1]),
  // which a one-argument signature would type away.
  const query: jest.Mock = jest.fn(async (sql: string) =>
    sql.includes('ci.summaries') ? rows(usersWithSummaries) : rows(userIds),
  );
  const dataSource = { query } as unknown as DataSource;
  const dispatch = jest.fn().mockResolvedValue(true);
  const pythonFunctionService = {
    dispatch,
    dispatchUnlessRunning: jest.fn(async (...args: unknown[]) =>
      usersWithLiveRun.includes(args[2] as string) ? false : dispatch(...args),
    ),
  } as unknown as PythonFunctionService;
  const featureService = {
    // Each flag answers for itself: the HBPE switch is not the smart-rotation flag.
    isFeatureEnabled: jest.fn(async (name: string) =>
      name === 'hbpe.nightly' ? hbpeNightly : smartRotation,
    ),
  } as unknown as FeatureService;

  return {
    crons: new PythonFunctionCrons(dataSource, pythonFunctionService, logger, featureService),
    pythonFunctionService,
    query,
  };
}

describe('PythonFunctionCrons', () => {
  it('fans hourly summaries out per onboarded user with an hour-window singleton key', async () => {
    const { crons, pythonFunctionService } = makeCrons(['user-1', 'user-2']);

    await crons.hourlySummaries();

    expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(2);

    const hourKey = new Date(Date.now() - 60 * 60 * 1000).toISOString().slice(0, 13);
    const window = expect.objectContaining({ start_time: expect.any(String), end_time: expect.any(String) });

    expect(pythonFunctionService.dispatch).toHaveBeenCalledWith(
      'summary',
      'hourly_summary',
      'user-1',
      window,
      { singletonKey: `fn:hourly_summary:user-1:${hourKey}` },
    );
    expect(pythonFunctionService.dispatch).toHaveBeenCalledWith(
      'summary',
      'hourly_summary',
      'user-2',
      window,
      { singletonKey: `fn:hourly_summary:user-2:${hourKey}` },
    );
  });

  it('names the hour in the job, so one that waits in the queue still summarizes that hour', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-02T14:05:00.000Z') });

    try {
      const { crons, pythonFunctionService } = makeCrons(['user-1']);

      await crons.hourlySummaries();

      expect(pythonFunctionService.dispatch).toHaveBeenCalledWith(
        'summary',
        'hourly_summary',
        'user-1',
        { start_time: '2026-11-02T13:00:00.000Z', end_time: '2026-11-02T14:00:00.000Z' },
        // The key SummaryBackfillService gives this same hour, so the two dedupe.
        { singletonKey: 'fn:hourly_summary:user-1:2026-11-02T13' },
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps one waiting copy per user of work that names no window', async () => {
    const { crons, pythonFunctionService } = makeCrons(['user-1']);

    await crons.actions();
    await crons.insights();

    expect(pythonFunctionService.dispatch).toHaveBeenCalledWith(
      'summary',
      'actions_generation',
      'user-1',
      { lookback_days: 7 },
      { singletonKey: 'fn:actions_generation:user-1:current' },
    );
    expect(pythonFunctionService.dispatch).toHaveBeenCalledWith(
      'summary',
      'insights_generation',
      'user-1',
      { lookback_hours: 72 },
      { singletonKey: 'fn:insights_generation:user-1:current' },
    );
  });

  it('scopes nightly and ensure_bootstrap to one HBPE pipeline key per UTC day', async () => {
    const { crons, pythonFunctionService } = makeCrons(['user-1']);

    await crons.hbpeNightly();
    await crons.hbpeBootstrapSweep();

    const dayKey = new Date().toISOString().slice(0, 10);

    expect(pythonFunctionService.dispatch).toHaveBeenNthCalledWith(
      1,
      'hbpe',
      'nightly',
      'user-1',
      {},
      { singletonKey: `fn:hbpe:user-1:${dayKey}` },
    );
    expect(pythonFunctionService.dispatch).toHaveBeenNthCalledWith(
      2,
      'hbpe',
      'ensure_bootstrap',
      'user-1',
      {},
      { singletonKey: `fn:hbpe:user-1:${dayKey}` },
    );
  });

  // Predict, the 02:30 nightly and the start-up sweep each use their own key
  // and the queue refuses only an identical one that has not started. A
  // restart, or a Predict shortly before 02:30, queued a second whole pipeline.
  it.each([['hbpeNightly'], ['hbpeBootstrapSweep']] as const)(
    '%s skips a user whose prediction run is still waiting or going',
    async (method) => {
      const { crons, pythonFunctionService } = makeCrons(['user-1', 'user-2'], false, undefined, ['user-1']);

      await crons[method]();

      expect(pythonFunctionService.dispatchUnlessRunning).toHaveBeenCalledTimes(2);
      expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(1);
      expect(pythonFunctionService.dispatch).toHaveBeenCalledWith(
        'hbpe',
        expect.any(String),
        'user-2',
        {},
        expect.anything(),
      );
    },
  );

  it('leaves the summary crons on plain dispatch', async () => {
    const { crons, pythonFunctionService } = makeCrons(['user-1'], false, undefined, ['user-1']);

    await crons.dailySummaries();

    expect(pythonFunctionService.dispatchUnlessRunning).not.toHaveBeenCalled();
    expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(1);
  });

  it('keeps fanning out when one user fails to enqueue', async () => {
    const { crons, pythonFunctionService } = makeCrons(['user-1', 'user-2']);

    (pythonFunctionService.dispatch as jest.Mock)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(true);

    await expect(crons.insights()).resolves.toBeUndefined();
    expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(2);
  });

  it('does nothing when no users are onboarded', async () => {
    const { crons, pythonFunctionService } = makeCrons([]);

    await crons.dailySummaries();

    expect(pythonFunctionService.dispatch).not.toHaveBeenCalled();
  });

  /**
   * dossier_refresh reads the last 30 days of hourly/daily summaries and has
   * nothing to build without them. Hourly summaries run at :05 and this cron
   * at :12, so on a quiet appliance the un-gated fan-out enqueued a job per
   * user per hour whose only possible outcome was "no summaries" — 19 dead
   * letters on the QA box before the Python side stopped raising.
   *
   * Past that skip the function regenerates unconditionally, so the audience
   * also asks whether anything is NEWER than the stored dossier. That half is
   * asserted here as SQL shape only; which users Postgres actually returns is
   * executed against the live schema in
   * PythonFunctionCrons.dossierGate.integration.spec.ts, because a mocked
   * DataSource cannot tell a correct comparison from an inverted one.
   */
  describe('dossier refresh precondition', () => {
    it('does not enqueue for a user with no summaries in the lookback window', async () => {
      const { crons, pythonFunctionService, query } = makeCrons(['user-1'], false, []);

      await crons.dossierRefresh();

      expect(pythonFunctionService.dispatch).not.toHaveBeenCalled();
      expect(query.mock.calls[0][0]).toContain('ci.summaries');
      expect(query.mock.calls[0][1]).toEqual([30]);
    });

    // `smart.rotation` is false in config/default.json and no environment
    // overrides it, so SmartRotationListener's copy of this gate never runs on
    // the shipped configuration — this cron is the only dossier scheduler
    // there is, and a gate that lives only in the listener is a gate nobody
    // runs.
    it('gates on the dossier payload stamp rather than the entity row timestamp', async () => {
      const { crons, query } = makeCrons(['user-1'], false, ['user-1']);

      await crons.dossierRefresh();

      const flattened = (query.mock.calls[0][0] as string).replace(/\s+/g, ' ');

      // store_dossier_activity stamps the payload it writes. entities.updated_at
      // is bumped by unrelated entity writes (imports, merges, enrichment), any
      // one of which would read as "the dossier is current" and suppress a
      // rebuild that is owed — under ANY alias, hence the word boundary rather
      // than one spelling of the qualified column.
      expect(flattened).toContain("JSON_VALUE(e.dossier, '$.lastUpdatedAt'");
      expect(flattened).not.toMatch(/\bupdated_at\b/);
      // A bare ::timestamp cast throws on a malformed stamp and would take the
      // whole fan-out down; ON ERROR turns it into "unknown", and unknown is
      // stale.
      expect(flattened).toContain('DEFAULT NULL ON ERROR');
      expect(flattened).toContain('built.built_at IS NULL');
      // fetch_summaries_for_dossier_activity reads hourly + daily only. An
      // `insight` row shares the table and is written hourly, so counting one
      // would restore the every-hour rebuild through the back door.
      expect(flattened).toContain("fresh.period_type IN ('hourly', 'daily')");
      // Compared in naive UTC, because the sidecar stamps datetime.utcnow()
      // and the API pool pins no session TimeZone.
      expect(flattened).toContain("fresh.created_at AT TIME ZONE 'UTC' > built.built_at");
    });

    it('enqueues only the users that have new summaries to build from', async () => {
      const { crons, pythonFunctionService } = makeCrons(['user-1', 'user-2'], false, ['user-2']);

      await crons.dossierRefresh();

      expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(1);
      expect(pythonFunctionService.dispatch).toHaveBeenCalledWith(
        'summary',
        'dossier_refresh',
        'user-2',
        { lookback_days: 30 },
        { singletonKey: 'fn:dossier_refresh:user-2:current' },
      );
    });

    it('leaves the other crons on the full onboarded population', async () => {
      const { crons, pythonFunctionService } = makeCrons(['user-1'], false, []);

      await crons.hourlySummaries();
      await crons.actions();

      expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(2);
    });
  });

  /**
   * These crons are the reason `ci.cron_runs` exists: `monthlySummaries` fires
   * once on the 1st, so without a durable stamp the Jobs dashboard reports it
   * as never run for up to a month after every deploy — the in-memory
   * `lastDate()` fallback only survives while the process does. The stamp comes
   * from the `@ci/common/schedule` wrapper, so a cron decorated with the raw
   * `@nestjs/schedule` import writes nothing.
   */
  describe('durable last-run stamp', () => {
    const stamp = jest.fn().mockResolvedValue([]);

    beforeEach(() => {
      stamp.mockClear();
      // Deliberately not the DataSource the crons query through: a stamp landing
      // in that mock would reorder the call assertions above.
      CronRunStore.configure({ query: stamp } as unknown as DataSource);
    });

    afterEach(() => {
      CronRunStore.configure(null as unknown as DataSource);
    });

    it.each([
      ['hourlySummaries'],
      ['dailySummaries'],
      ['weeklySummaries'],
      ['monthlySummaries'],
      ['dossierRefresh'],
      ['insights'],
      ['actions'],
      ['hbpeNightly'],
      ['hbpeBootstrapSweep'],
    ] as const)('records a run of %s under its registry name', async (method) => {
      const { crons, pythonFunctionService } = makeCrons(['user-1']);

      await crons[method]();

      expect(stamp).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO ci.cron_runs'), [
        `PythonFunctionCrons.${method}`,
        expect.any(Date),
      ]);
      expect(pythonFunctionService.dispatch).toHaveBeenCalled();
    });
  });

  describe('under smart.rotation', () => {
    it.each([['insights'], ['hourlySummaries'], ['dossierRefresh']] as const)(
      'cedes %s to SmartRotationListener instead of double-enqueuing',
      async (method) => {
        const { crons, pythonFunctionService } = makeCrons(['user-1'], true);

        await crons[method]();

        expect(pythonFunctionService.dispatch).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['dailySummaries'],
      ['weeklySummaries'],
      ['monthlySummaries'],
      ['actions'],
      ['hbpeNightly'],
    ] as const)('still runs %s, which smart rotation has no equivalent for', async (method) => {
      const { crons, pythonFunctionService } = makeCrons(['user-1'], true);

      await crons[method]();

      expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('under hbpe.nightly off', () => {
    it.each([['hbpeNightly'], ['hbpeBootstrapSweep']] as const)(
      'lets %s drop out before it reads the audience or fans out to any user',
      async (method) => {
        const { crons, pythonFunctionService, query } = makeCrons(
          ['user-1', 'user-2'],
          false,
          undefined,
          [],
          false,
        );

        await crons[method]();

        expect(query).not.toHaveBeenCalled();
        expect(pythonFunctionService.dispatch).not.toHaveBeenCalled();
        expect(pythonFunctionService.dispatchUnlessRunning).not.toHaveBeenCalled();
      },
    );

    it('still fans out the other crons, which the HBPE switch does not gate', async () => {
      const { crons, pythonFunctionService } = makeCrons(['user-1'], false, undefined, [], false);

      await crons.dailySummaries();

      expect(pythonFunctionService.dispatch).toHaveBeenCalledTimes(1);
    });
  });
});
