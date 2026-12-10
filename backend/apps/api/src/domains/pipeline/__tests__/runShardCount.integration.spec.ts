import { randomUUID } from 'node:crypto';

import { DataSource, type QueryRunner } from 'typeorm';

import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';

import { PipelineRunService } from '../services/PipelineRunService';
import type { StageRegistry } from '../services/StageRegistry';

import { databaseAvailability, resolveConnection } from './harness/pipelineHarness';

/**
 * A run's `shardCount` is how many shards it has.
 *
 * The run projection tallies shards per status in an inner `GROUP BY status`
 * and totals them in the query around it. The total used to be `count(*)` over
 * those grouped rows, which is the number of DIFFERENT statuses: a finished run
 * with 40 shards done and 4 cancelled answered `shardCount: 2` next to a
 * `shards` list of 44. Only Postgres can say what that SQL counts, so this runs
 * against one.
 *
 * Everything runs in one transaction per test, always rolled back, through a
 * `DataSource` double that funnels every statement into it (the pattern of
 * `deadLetterOwnership.integration.spec.ts`). Opt-in like its neighbours:
 * `make test-db ARGS='src/domains/pipeline'` or `PIPELINE_TEST_DATABASE_URL`
 * pointed at a migrated database of your own.
 */

const availability = databaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[runShardCount.integration] SKIPPED — ${availability.reason}`);
}

const silentLogger = {
  setContext: () => undefined,
  log: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  verbose: () => undefined,
} as unknown as LoggerService;

describeWithDatabase('pipeline run shard count', () => {
  let dataSource: DataSource;
  let runner: QueryRunner;
  let service: PipelineRunService;

  /** No FK on `user_id`, so the account needs no `ci.users` row. */
  const userId = randomUUID();

  beforeAll(async () => {
    const connection = resolveConnection();

    if (connection == null) {
      throw new Error('databaseAvailability() said yes but no connection resolved');
    }

    dataSource = new DataSource({
      type: 'postgres',
      ...(connection.url != null
        ? { url: connection.url }
        : {
            host: connection.host,
            port: connection.port,
            username: connection.username,
            password: connection.password,
            database: connection.database,
          }),
      entities: [],
      synchronize: false,
      logging: false,
      extra: { max: 2 },
    });

    await dataSource.initialize();
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  beforeEach(async () => {
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();

    const funnel = {
      query: (sql: string, params?: unknown[]) => runner.query(sql, params),
    } as unknown as DataSource;

    service = new PipelineRunService(
      funnel,
      { send: jest.fn(async () => []) } as unknown as EventService,
      silentLogger,
      { has: () => false, get: () => undefined } as unknown as StageRegistry,
    );
  });

  afterEach(async () => {
    // ALWAYS a rollback. Nothing this suite writes is ever committed.
    await runner.rollbackTransaction();
    await runner.release();
  });

  /** A finished run holding `byStatus[status]` shards in each status. */
  async function seedRun(byStatus: Record<string, number>): Promise<string> {
    const runId = randomUUID();

    await runner.query(
      `INSERT INTO ci.pipeline_runs (id, user_id, kind, desired_state, status, finished_at)
       VALUES ($1::uuid, $2::uuid, 'reprocess', 'running', 'completed', now())`,
      [runId, userId],
    );

    let n = 0;

    for (const [status, count] of Object.entries(byStatus)) {
      for (let i = 0; i < count; i += 1) {
        n += 1;
        await runner.query(
          `INSERT INTO ci.pipeline_shards (run_id, stage, shard_key, status)
           VALUES ($1::uuid, 'index.embed', $2, $3)`,
          [runId, `shard-${n}`, status],
        );
      }
    }

    return runId;
  }

  it('counts every shard, not every status they are in', async () => {
    const runId = await seedRun({ done: 40, cancelled: 4 });

    const run = await service.getRun({ userId }, runId);

    expect(run.shardsByStatus).toEqual({ done: 40, cancelled: 4 });
    expect(run.shards).toHaveLength(44);
    expect(run.shardCount).toBe(44);
  });

  it('reads the same count in the run list', async () => {
    const runId = await seedRun({ done: 35 });

    const runs = await service.listRuns({ userId });

    expect(runs.find((run) => run.id === runId)?.shardCount).toBe(35);
  });

  it('reports a run with no shards as zero', async () => {
    const runId = await seedRun({});

    const run = await service.getRun({ userId }, runId);

    expect(run.shardCount).toBe(0);
    expect(run.shardsByStatus).toEqual({});
  });
});
