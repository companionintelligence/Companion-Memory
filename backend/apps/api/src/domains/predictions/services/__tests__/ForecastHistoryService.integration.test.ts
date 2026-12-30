import { DataSource, type QueryRunner } from 'typeorm';

import type { LoggerService } from '@ci/common/logging';

import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { ForecastHistoryService } from '../ForecastHistoryService';

const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[ForecastHistoryService.integration] SKIPPED — ${availability.reason}`);
}

describeWithDb('ForecastHistoryService', () => {
  let db: DataSource;
  let runner: QueryRunner;
  let service: ForecastHistoryService;
  const owner = { userId: '00000000-0000-0000-0000-000000000001' };
  const other = '00000000-0000-0000-0000-000000000002';
  const receipt = 'b9f21965-300a-4609-aa20-8c489d86f37f';

  beforeAll(async () => {
    db = await new DataSource({ type: 'postgres', ...dataSourceConnection(ENV) }).initialize();
    runner = db.createQueryRunner();
    await runner.connect();
    await runner.query("SET TIME ZONE 'America/Los_Angeles'");
    const query = (sql: string, params: unknown[]) =>
      runner.query(sql.replaceAll('hbpe.', 'pg_temp.'), params);
    service = new ForecastHistoryService(
      { query } as DataSource,
      { setContext: jest.fn(), warn: jest.fn() } as unknown as LoggerService,
    );
  });

  afterAll(async () => {
    await runner?.release();
    await db?.destroy();
  });

  beforeEach(async () => {
    await runner.startTransaction();
    await runner.query(`CREATE TEMP TABLE reserialize_days (
      user_id uuid, date date, PRIMARY KEY (user_id, date)
    )`);
    await runner.query(`CREATE TEMP TABLE prediction_log (
      id serial, user_id uuid, model_version text, predicted_at timestamptz,
      horizon_start timestamptz, bucket_index int, l0_probs jsonb, actual_l0 text
    )`);
  });

  afterEach(async () => {
    await runner.rollbackTransaction();
  });

  async function migrate() {
    await runner.query(`ALTER TABLE pg_temp.prediction_log
      ADD COLUMN forecast_id uuid, ADD COLUMN predicted_l0 text, ADD COLUMN decision_policy text`);
  }

  it('reads old schemas, keeps the first unlabeled row and scopes both sides of midnight to UTC', async () => {
    await runner.query(
      `INSERT INTO pg_temp.prediction_log
      (user_id, model_version, horizon_start, bucket_index, predicted_at, l0_probs, actual_l0)
      VALUES
      ($2,'logit','2026-01-10 00:00Z',0,'2026-01-09 00:00Z','{"SLEEP":1}','SLEEP'),
      ($1,'logit','2026-01-10 00:00Z',0,'2026-01-08 23:59Z','{"SOCIAL":1}','WORK'),
      ($1,'logit','2026-01-10 00:00Z',0,'2026-01-09 00:00Z','{"WORK":1}',null),
      ($1,'logit','2026-01-10 00:00Z',0,'2026-01-09 00:00Z','{"SLEEP":1}','SLEEP'),
      ($1,'logit','2026-01-10 00:00Z',1,'2026-01-10 00:00Z','{"WORK":1}','WORK')`,
      [owner.userId, other],
    );
    expect(await service.getHistory(owner, '2026-01-10')).toEqual([
      {
        bucketIndex: 0,
        modelFamily: 'logit',
        predictedL0: [{ label: 'WORK', probability: 1 }],
        actualL0: null,
        issuedAt: '2026-01-09T00:00:00.000Z',
        forecastId: null,
        issuedL0: null,
        decisionPolicy: null,
      },
    ]);
  });

  it('hides a queued legacy outcome on its UTC date without removing the forecast', async () => {
    await runner.query(
      `INSERT INTO pg_temp.prediction_log
       (user_id, model_version, horizon_start, bucket_index, predicted_at, l0_probs, actual_l0)
       VALUES ($1,'logit','2026-01-10 00:00Z',0,'2026-01-09 01:00Z','{"WORK":1}','WORK')`,
      [owner.userId],
    );
    const lookup = () => service.getHistory(owner, '2026-01-10');
    const [original] = await lookup();
    expect(original).toMatchObject({ actualL0: 'WORK', forecastId: null, issuedL0: null });
    await runner.query(`INSERT INTO pg_temp.reserialize_days VALUES ($1,'2026-01-09'), ($2,'2026-01-10')`, [
      owner.userId,
      other,
    ]);
    expect(await lookup()).toEqual([original]);
    await runner.query(`INSERT INTO pg_temp.reserialize_days VALUES ($1,'2026-01-10')`, [owner.userId]);
    expect(await lookup()).toEqual([{ ...original, actualL0: null }]);
  });

  it('retains the receipt and withholds outcomes on a schema without the queue', async () => {
    await migrate();
    await runner.query('DROP TABLE pg_temp.reserialize_days');
    await runner.query(
      `INSERT INTO pg_temp.prediction_log
       (user_id, model_version, horizon_start, bucket_index, predicted_at, l0_probs,
        actual_l0, forecast_id, predicted_l0, decision_policy)
       VALUES ($1,'logit','2026-01-10 00:00Z',0,'2026-01-09 01:00Z','{"WORK":1}',
               'WORK',$2,'WORK','argmax-v1')`,
      [owner.userId, receipt],
    );
    expect(await service.getHistory(owner, '2026-01-10')).toMatchObject([
      { actualL0: null, forecastId: receipt, issuedL0: 'WORK', predictedL0: [{ label: 'WORK' }] },
    ]);
    // The reader must not abort the surrounding transaction or mutate stored labels.
    expect(await runner.query('SELECT actual_l0 FROM pg_temp.prediction_log')).toEqual([
      { actual_l0: 'WORK' },
    ]);
  });

  it('chooses one first eligible forecast per family before inspecting receipts or outcomes', async () => {
    await migrate();
    await runner.query(
      `WITH d AS (
      SELECT ((now() AT TIME ZONE 'UTC')::date - 1)::timestamp AT TIME ZONE 'UTC' AS target
    )
    INSERT INTO pg_temp.prediction_log
      (user_id, model_version, horizon_start, bucket_index, predicted_at, l0_probs,
       actual_l0, forecast_id, predicted_l0, decision_policy)
    SELECT uid::uuid, model, target, idx, target - hours * interval '1 hour',
      '{"SLEEP":0.7,"WORK":0.3}', actual, fid::uuid, choice, policy
    FROM d CROSS JOIN (VALUES
      ($2, 'logit', 0, 24, 'SLEEP', $3, 'SLEEP', 'argmax-v1'),
      ($1, 'hmt_int8.onnx@123', 0, 23, 'SLEEP', $3, 'SLEEP', 'argmax-v1'),
      ($1, 'logit', 0, 22, 'WORK', $3, 'WORK', 'prior-corrected-v1'),
      ($1, 'logit', 0, 17, 'SLEEP', $3, 'SLEEP', 'argmax-v1'),
      ($1, 'logit', 1, 22, null, null, null, null),
      ($1, 'logit', 1, 17, 'SLEEP', $3, 'SLEEP', 'argmax-v1'),
      ($1, 'logit', 2, 22, 'SLEEP', $3, 'SLEEP', 'future-policy'),
      ($1, 'logit', 3, 22, 'SLEEP', null, 'SLEEP', 'argmax-v1'),
      ($1, 'logit', 4, 22, 'SLEEP', $3, 'EXERCISE', 'argmax-v1'),
      ($1, 'logit', 5, 22, 'UNSUPPORTED', $3, 'WORK', 'prior-corrected-v1')
    ) x(uid, model, idx, hours, actual, fid, choice, policy)`,
      [owner.userId, other, receipt],
    );
    const days = await service.getRecentDays(owner, 1, 'logit');
    expect(days).toHaveLength(1);
    expect(days[0].buckets).toMatchObject([
      {
        modelFamily: 'logit',
        forecastId: receipt,
        issuedL0: 'WORK',
        decisionPolicy: 'prior-corrected-v1',
        actualL0: 'WORK',
        predictedL0: [
          { label: 'SLEEP', probability: 0.7 },
          { label: 'WORK', probability: 0.3 },
        ],
      },
      { issuedL0: null, forecastId: null, actualL0: null },
      { issuedL0: null, decisionPolicy: 'future-policy' },
      { issuedL0: null, forecastId: null },
      { issuedL0: null },
      { issuedL0: 'WORK', actualL0: null },
    ]);
    expect(await service.getRecentDays(owner, 1, 'hmt')).toMatchObject([
      { buckets: [{ modelFamily: 'hmt', issuedL0: 'SLEEP' }] },
    ]);
    expect(await service.getRecentDays(owner, 1, 'unknown')).toEqual([]);
    // Invalidate only the caller's UTC target. Do not replace the first issue
    // with a later refresh, hide the slot or lose a prior-corrected decision.
    await runner.query('INSERT INTO pg_temp.reserialize_days VALUES ($1, $2)', [owner.userId, days[0].date]);
    expect(await service.getRecentDays(owner, 1, 'logit')).toEqual([
      { date: days[0].date, buckets: days[0].buckets.map((bucket) => ({ ...bucket, actualL0: null })) },
    ]);
    expect(await service.getRecentDays(owner, 1, 'hmt')).toMatchObject([
      { buckets: [{ issuedL0: 'SLEEP', actualL0: null }] },
    ]);
    expect(await service.getRecentDays({ userId: other }, 1, 'logit')).toMatchObject([
      { buckets: [{ issuedL0: 'SLEEP', actualL0: 'SLEEP' }] },
    ]);
    await runner.query('DELETE FROM pg_temp.reserialize_days WHERE user_id = $1', [owner.userId]);
    await runner.query(
      "UPDATE pg_temp.prediction_log SET actual_l0 = 'SOCIAL' WHERE user_id = $1 AND bucket_index = 0",
      [owner.userId],
    );
    const [corrected] = await service.getRecentDays(owner, 1, 'logit');
    expect(corrected.buckets[0]).toEqual({ ...days[0].buckets[0], actualL0: 'SOCIAL' });
  });
});
