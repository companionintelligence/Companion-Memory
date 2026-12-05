import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { FeatureService } from '@ci/common/feature';
import { utcDay } from '@ci/common/hbpe';
import { LoggerService } from '@ci/common/logging';
import { serves } from '@ci/common/roles';
import { Cron, fanOutPerUser } from '@ci/common/schedule';
import { listOnboardedUserIds } from '@ci/domains/user';

import { PythonFunctionService } from '../services/PythonFunctionService';
import type { PythonFunctionTarget } from '../types';

/** Window the dossier prompt reads back over. Mirrors the Python default. */
const DOSSIER_LOOKBACK_DAYS = 30;

/**
 * Singleton window for work that reads the user's current state instead of naming
 * a window. The queue keeps one waiting copy per user. With an hourly key, every
 * tick while the summary service has no model adds a job. Each one later runs the
 * same LLM pass over the same input.
 */
const CURRENT_STATE_KEY = 'current';

/**
 * Nightly (02:30) and ensure_bootstrap (boot+30s / 03:00) share one worker and
 * one pipeline. Manual Predict keeps `fn:nightly:<user>:manual` and is not this
 * path. The key alone does not stop a second run beside a live one (see
 * `fanOut`).
 */
function hbpePipelineSingleton(
  target: PythonFunctionTarget,
  functionName: string,
  userId: string,
  windowKey: string,
): string {
  if (target === 'hbpe' && (functionName === 'nightly' || functionName === 'ensure_bootstrap')) {
    return `fn:hbpe:${userId}:${windowKey}`;
  }

  return `fn:${functionName}:${userId}:${windowKey}`;
}

/**
 * The scheduler half of the Temporal replacement. These crons replicate the
 * former Temporal Schedules (summary system_schedules.py + HBPE schedule.py):
 * each tick enumerates onboarded users and enqueues ONE pg-boss job per user,
 * deduplicated by a window-scoped singleton key — so a slow run never stacks a
 * second copy of the same user+window, and per-user failures retry
 * independently instead of failing a whole fan-out batch.
 *
 * Cron layout (UTC, matching the old Temporal cadence — nightly HBPE at 02:30
 * deliberately lands after daily summaries at 00:10 and dossier refresh at :12):
 * - hourly summaries  :05 every hour
 * - daily summaries   00:10
 * - weekly summaries  00:15 Monday
 * - monthly summaries 00:20 on the 1st
 * - dossier refresh   :12 every hour
 * - insights          :30 every 3 hours
 * - actions           :45 every hour
 * - HBPE nightly      02:30
 * - HBPE bootstrap    app start + 03:00 daily sweep (no-op for warm users)
 *
 * Per-user window resolution (timezones) and personalization stay inside the
 * Python functions. The cron only sends the user id and a reference instant, or
 * the UTC hour for hourly summaries.
 *
 * Three of these crons stand down when `smart.rotation` is on, because
 * SmartRotationListener dispatches the same Python functions on its own cadence:
 * `insights` (rotation's `insights` work type) and `hourlySummaries` /
 * `dossierRefresh` (rotation's `summaries` work type dispatches both as
 * independent products). Their singleton keys do NOT collide. This class uses
 * `fn:<name>:<user>:<hourKey>` or `fn:<name>:<user>:current` and rotation uses
 * `fn:<name>:<user>:rotation`, so without the guard pg-boss treats them as
 * distinct jobs and both run. These are LLM-bound and take minutes per run.
 *
 * The rest stay unconditional: daily/weekly/monthly summaries, actions, and the
 * HBPE jobs have no smart-rotation equivalent, so gating them would simply stop
 * the work. This mirrors FeedQueueCron and AnswerInferenceCron, which already
 * return early under the same flag.
 */
@Injectable()
export class PythonFunctionCrons implements OnApplicationBootstrap {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly pythonFunctionService: PythonFunctionService,
    private readonly logger: LoggerService,
    private readonly featureService: FeatureService,
  ) {
    this.logger.setContext(PythonFunctionCrons.name);
  }

  /** True when SmartRotationListener owns this work type's cadence. */
  private async cededToSmartRotation(functionName: string): Promise<boolean> {
    if (!(await this.featureService.isFeatureEnabled('smart.rotation'))) {
      return false;
    }

    this.logger.log('Skipping fan-out — smart.rotation owns this cadence', { functionName });

    return true;
  }

  /** Sweep cold users into bootstrap shortly after the API comes up. */
  onApplicationBootstrap(): void {
    // Web-role work: the delayed HBPE bootstrap sweep fanned out twice is
    // duplicate jobs, not resilience.
    if (!serves('web')) {
      return;
    }

    // Fire-and-forget: pg-boss may still be initialising its queues during
    // bootstrap, and a failed sweep is retried by the daily cron anyway.
    setTimeout(() => {
      this.ensureHbpeBootstrap().catch((err) => {
        this.logger.warn('HBPE bootstrap sweep at startup failed', { err });
      });
    }, 30_000);
  }

  @Cron('0 5 * * * *', { name: 'PythonFunctionCrons.hourlySummaries' })
  async hourlySummaries(): Promise<void> {
    if (await this.cededToSmartRotation('hourly_summary')) {
      return;
    }

    const window = previousHourWindow();

    // Keyed by the hour the job names, not the hour this tick ran in. That is the key
    // SummaryBackfillService gives the same hour. Off by one, a job waiting in the queue
    // would make the backfill's insert for the NEXT hour a silent no-op.
    await this.fanOut('summary', 'hourly_summary', hourKey(new Date(window.start_time)), window);
  }

  @Cron('0 10 0 * * *', { name: 'PythonFunctionCrons.dailySummaries' })
  async dailySummaries(): Promise<void> {
    await this.fanOut('summary', 'daily_summary', utcDay(new Date()), {
      reference_time: new Date().toISOString(),
    });
  }

  @Cron('0 15 0 * * 1', { name: 'PythonFunctionCrons.weeklySummaries' })
  async weeklySummaries(): Promise<void> {
    await this.fanOut('summary', 'weekly_summary', utcDay(new Date()), {
      reference_time: new Date().toISOString(),
    });
  }

  @Cron('0 20 0 1 * *', { name: 'PythonFunctionCrons.monthlySummaries' })
  async monthlySummaries(): Promise<void> {
    await this.fanOut('summary', 'monthly_summary', utcDay(new Date()), {
      reference_time: new Date().toISOString(),
    });
  }

  @Cron('0 12 * * * *', { name: 'PythonFunctionCrons.dossierRefresh' })
  async dossierRefresh(): Promise<void> {
    if (await this.cededToSmartRotation('dossier_refresh')) {
      return;
    }

    // Narrower audience than every onboarded user, on two counts: has this
    // user any dossier input at all, and is any of it NEWER than the dossier
    // already stored. See listUsersWithStaleDossier — without the second half
    // this cron ran a full LLM pass per user per hour over inputs that had not
    // moved, which is the shipped-config behaviour because `smart.rotation`
    // (the only other dossier scheduler, and the only one that had a freshness
    // gate) is false in config/default.json.
    await this.fanOut(
      'summary',
      'dossier_refresh',
      CURRENT_STATE_KEY,
      { lookback_days: DOSSIER_LOOKBACK_DAYS },
      () => this.listUsersWithStaleDossier(DOSSIER_LOOKBACK_DAYS),
    );
  }

  @Cron('0 30 */3 * * *', { name: 'PythonFunctionCrons.insights' })
  async insights(): Promise<void> {
    if (await this.cededToSmartRotation('insights_generation')) {
      return;
    }

    await this.fanOut('summary', 'insights_generation', CURRENT_STATE_KEY, { lookback_hours: 72 });
  }

  @Cron('0 45 * * * *', { name: 'PythonFunctionCrons.actions' })
  async actions(): Promise<void> {
    await this.fanOut('summary', 'actions_generation', CURRENT_STATE_KEY, { lookback_days: 7 });
  }

  @Cron('0 30 2 * * *', { name: 'PythonFunctionCrons.hbpeNightly' })
  async hbpeNightly(): Promise<void> {
    if (await this.hbpeNightlySwitchedOff('nightly')) {
      return;
    }

    await this.fanOut('hbpe', 'nightly', utcDay(new Date()));
  }

  @Cron('0 0 3 * * *', { name: 'PythonFunctionCrons.hbpeBootstrapSweep' })
  async hbpeBootstrapSweep(): Promise<void> {
    await this.ensureHbpeBootstrap();
  }

  /** The 03:00 cron and the start-up sweep both come through here. */
  private async ensureHbpeBootstrap(): Promise<void> {
    if (await this.hbpeNightlySwitchedOff('ensure_bootstrap')) {
      return;
    }

    await this.fanOut('hbpe', 'ensure_bootstrap', utcDay(new Date()));
  }

  /**
   * The `hbpe.nightly` switch, on by default so the schedule is unchanged. Off stops
   * both HBPE fan-outs. It is separate from `hbpe`, which gates the HBPE read surfaces.
   */
  private async hbpeNightlySwitchedOff(functionName: string): Promise<boolean> {
    if (await this.featureService.isFeatureEnabled('hbpe.nightly')) {
      return false;
    }

    this.logger.log('Skipping fan-out — hbpe.nightly is off', { functionName });

    return true;
  }

  private async fanOut(
    target: PythonFunctionTarget,
    functionName: string,
    windowKey: string,
    args: Record<string, unknown> = {},
    // Defaults to every onboarded user. A function with a hard input
    // precondition passes a narrower audience so the cron does not enqueue
    // work that can only no-op (see dossierRefresh).
    audience: () => Promise<string[]> = () => this.listOnboardedUserIds(),
  ): Promise<void> {
    const userIds = await audience();

    if (userIds.length === 0) {
      return;
    }

    // One prediction run per person: a user whose run is still waiting or
    // going (a Predict, yesterday's nightly, the start-up sweep before a
    // restart) is skipped. The `short` key refused only an identical key that
    // had not started yet, so an API restart or a Predict at 02:00 queued a
    // second whole pipeline behind the first.
    const { enqueued } = await fanOutPerUser(
      userIds,
      (userId) => {
        const options = { singletonKey: hbpePipelineSingleton(target, functionName, userId, windowKey) };

        return target === 'hbpe'
          ? this.pythonFunctionService.dispatchUnlessRunning(target, functionName, userId, args, options)
          : this.pythonFunctionService.dispatch(target, functionName, userId, args, options);
      },
      { logger: this.logger, label: functionName },
    );

    this.logger.log('Python function fan-out enqueued', {
      target,
      functionName,
      users: userIds.length,
      enqueued,
    });
  }

  /** The same population every other fan-out on this appliance covers. */
  private listOnboardedUserIds(): Promise<string[]> {
    return listOnboardedUserIds(this.dataSource);
  }

  /**
   * Onboarded users `dossier_refresh` has something NEW to build from.
   *
   * ═══ TWO CONDITIONS, FOR TWO DIFFERENT WASTED DISPATCHES ═══
   *
   * The first is input existence: `dossier_refresh` reads the last
   * `lookbackDays` of hourly/daily summaries and has nothing to build without
   * them. Hourly summaries run at :05 and this cron at :12, so an appliance in
   * a quiet hour used to enqueue a job per user per hour whose only possible
   * outcome was "No summaries found for dossier generation" — 19 dead letters
   * on the QA box before the Python side downgraded that to a skip.
   *
   * The second is input freshness, and it is the expensive one. Past that
   * skip, `dossier_refresh` regenerates unconditionally: a full LLM pass over
   * 30 days of daily plus 24 hours of hourly summaries, once an hour, whether
   * or not a single summary was written in between. On a corpus that stopped
   * moving that is 24 identical rebuilds a day on the GPU the hourly digest
   * contends for.
   *
   * The freshness half is the same question `SmartRotationListener`'s
   * `hasSummaryNewerThanDossier` asks per user — was a summary STORED after
   * the dossier was BUILT — asked here set-wise for a fan-out. That listener
   * only runs when `smart.rotation` is enabled, and it is `false` in
   * `config/default.json` with no production override, so on the configuration
   * that actually ships this cron is the only dossier scheduler there is; a
   * gate that lives only in the listener is a gate nobody runs.
   *
   * ═══ WHAT IT READS, AND WHAT IT DELIBERATELY DOES NOT ═══
   *
   * The build time comes from the dossier payload's own `lastUpdatedAt`, which
   * `store_dossier_activity` stamps when it writes `ci.entities.dossier` — not
   * `entities.updated_at`, which every unrelated entity write (imports, merges,
   * enrichment) bumps and which would therefore read as "the dossier is
   * current" and suppress a rebuild that is genuinely owed. The stamp is naive
   * UTC (`datetime.utcnow().isoformat()`), hence the `AT TIME ZONE 'UTC'` on
   * the summary side rather than a session TimeZone the API pool does not pin.
   *
   * Only `hourly` and `daily` mark it stale, because those are the two period
   * types `fetch_summaries_for_dossier_activity` reads. An `insight` row shares
   * the table and is written hourly by `insights_generation`; counting one as
   * dossier input would put the hourly rebuild straight back.
   *
   * `created_at`, not `GREATEST(created_at, updated_at)`: a window
   * re-summarized in place keeps its `created_at`, so a rewrite waits for the
   * next new hour — a bounded miss on the quiet side — while `updated_at`
   * moves for `seen`/`dismissed` flips that are not new input at all.
   *
   * ═══ BOTH HALVES FAIL OPEN ═══
   *
   * The existence half is deliberately a superset of what the function
   * consumes (it takes daily summaries over the whole lookback but hourly ones
   * only from the last 24h), and the freshness half treats every unknown as
   * stale: no self entity, the `'{}'` default dossier, or a `lastUpdatedAt`
   * that will not parse (hence `DEFAULT NULL ON ERROR` rather than a bare cast,
   * which would throw and take the whole fan-out down). Over-selecting costs
   * one dispatch that returns skipped; under-selecting would silently stop
   * dossiers from ever refreshing again.
   */
  private async listUsersWithStaleDossier(lookbackDays: number): Promise<string[]> {
    type Row = { id: string };

    const rows = (await this.dataSource.query(
      `SELECT u.id
         FROM ci.users u
         -- Same resolution order as the sidecar's get_entity_id_activity: the
         -- users row first, the oldest owned Person second. Resolving it
         -- differently would gate on a different entity than the one
         -- dossier_refresh writes to, and the gate would never close.
         LEFT JOIN LATERAL (
           SELECT JSON_VALUE(e.dossier, '$.lastUpdatedAt' RETURNING timestamp DEFAULT NULL ON ERROR) AS built_at
             FROM ci.entities e
            WHERE e.entity_id = COALESCE(
                    u.entity_id,
                    (SELECT p.entity_id
                       FROM ci.entities p
                      WHERE p.owner_user_id = u.id
                        AND p.entity_type = 'Person'
                      ORDER BY p.created_at
                      LIMIT 1)
                  )
         ) built ON TRUE
        WHERE u.onboarded = true
          AND EXISTS (
                SELECT 1
                  FROM ci.summaries s
                 WHERE s.user_id = u.id
                   AND s.period_type IN ('hourly', 'daily')
                   AND s.period_start >= now() - make_interval(days => $1)
              )
          AND (
                built.built_at IS NULL
                OR EXISTS (
                     SELECT 1
                       FROM ci.summaries fresh
                      WHERE fresh.user_id = u.id
                        AND fresh.period_type IN ('hourly', 'daily')
                        AND fresh.created_at AT TIME ZONE 'UTC' > built.built_at
                   )
              )`,
      [lookbackDays],
    )) as Row[];

    return rows.map((row) => String(row.id));
  }
}

/** Window key for one UTC hour, named by the hour's start. */
function hourKey(hourStart: Date): string {
  return hourStart.toISOString().slice(0, 13);
}

/**
 * The hour this tick summarizes, named in the job. Left to the function it means
 * the hour before the job RUNS. A job can wait, because the queue holds them while
 * the summary service has no model. A day of held jobs would all summarize the same
 * last hour and lose the other 23.
 */
function previousHourWindow(now = new Date()): { start_time: string; end_time: string } {
  const end = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()),
  );
  const start = new Date(end.getTime() - 60 * 60 * 1000);

  return { start_time: start.toISOString(), end_time: end.toISOString() };
}
