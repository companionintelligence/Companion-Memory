import { DataSource, type QueryRunner } from 'typeorm';

import type { LoggerService } from '@ci/common/logging';

import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { CalibrationService } from '../CalibrationService';

const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[CalibrationService.integration] SKIPPED — ${availability.reason}`);
}

// Exercise PostgreSQL's family matching and ordering against synthetic rows.
// Only the schema qualifier changes. Neither test table can touch an appliance's logs.
describeWithDb('CalibrationService.getReport', () => {
  let db: DataSource;
  let runner: QueryRunner;
  let service: CalibrationService;
  const owner = { userId: '00000000-0000-0000-0000-000000000001' };
  const other = '00000000-0000-0000-0000-000000000002';

  beforeAll(async () => {
    db = await new DataSource({ type: 'postgres', ...dataSourceConnection(ENV) }).initialize();
    runner = db.createQueryRunner();
    await runner.connect();
    await runner.query(`
      CREATE TEMP TABLE prediction_log (
        id serial, user_id uuid, model_version text, predicted_at int
      );
      CREATE TEMP TABLE prediction_score (
        id serial, user_id uuid, model_version text, scored_at timestamptz, l0_top1_acc float,
        brier float, l1_top3_acc float, ece float, coverage float, drift_flag boolean, n_buckets int, reliability_json jsonb
      )
    `);
    const query = (sql: string, params: unknown[]) =>
      runner.query(sql.replaceAll('hbpe.', 'pg_temp.'), params);
    service = new CalibrationService(
      { query } as DataSource,
      { setContext: jest.fn(), warn: jest.fn() } as unknown as LoggerService,
    );
  });

  afterAll(async () => {
    await runner?.release();
    await db?.destroy();
  });

  beforeEach(async () => {
    await runner.query('TRUNCATE pg_temp.prediction_log, pg_temp.prediction_score');
    await runner.query(
      `
      INSERT INTO pg_temp.prediction_score (user_id, model_version, scored_at, l0_top1_acc)
      VALUES ($1, 'hmt', '2026-03-01', .4), ($1, 'hmt-v2', '2026-03-02', .45),
             ($1, 'b0', '2026-03-03', .5), ($1, 'b1', '2026-03-04', .6), ($1, 'b2', '2026-03-05', .7),
             ($2, 'logit', '2026-03-06', .99)
    `,
      [owner.userId, other],
    );
    await runner.query(
      "INSERT INTO pg_temp.prediction_log (user_id, model_version, predicted_at) VALUES ($1, 'b2', 9)",
      [other],
    );
  });

  async function issue(model: string, at = 1) {
    await runner.query(
      'INSERT INTO pg_temp.prediction_log (user_id, model_version, predicted_at) VALUES ($1, $2, $3)',
      [owner.userId, model, at],
    );
  }

  it('withholds old scores without a known forecast family', async () => {
    await expect(service.getReport(owner)).resolves.toMatchObject({
      loggedFamily: null,
      latest: null,
      history: [],
    });
    await issue('unknown');
    await expect(service.getReport(owner)).resolves.toMatchObject({
      loggedFamily: null,
      latest: null,
      history: [],
    });
  });

  it('never substitutes a replay, old HMT score or another owner’s score for unscored logit', async () => {
    await issue('hmt');
    await issue('logit', 2);
    await expect(service.getReport(owner)).resolves.toMatchObject({
      loggedFamily: 'logit',
      latest: null,
      history: [],
    });
  });

  it('withholds baseline replays when the latest HMT forecast is unscored', async () => {
    await runner.query("DELETE FROM pg_temp.prediction_score WHERE model_version LIKE 'hmt%'");
    await issue('hmt');
    await expect(service.getReport(owner)).resolves.toMatchObject({
      loggedFamily: 'hmt',
      latest: null,
      history: [],
    });
  });

  it('uses the most recent logged family even with a newer score for another family', async () => {
    await issue('logit', 2);
    await issue('hmt');
    await runner.query(
      `
      INSERT INTO pg_temp.prediction_score (user_id, model_version, scored_at, l0_top1_acc)
      VALUES ($1, 'logit', '2026-02-01', .3), ($1, 'logit', '2026-02-02', .32)
    `,
      [owner.userId],
    );
    const report = await service.getReport(owner, 1);
    expect(report.latest).toMatchObject({ modelVersion: 'logit', l0Top1Acc: 0.32 });
    expect(report.history).toEqual([report.latest]);
  });

  it.each(['hmt_int8.onnx@1700000000', 'calibrated.pt@123', 'HMT-v2'])(
    'normalizes legacy %s',
    async (version) => {
      await issue(version);
      const report = await service.getReport(owner);
      expect(report.loggedFamily).toBe('hmt');
      expect(report.latest?.l0Top1Acc).toBe(0.45);
      expect(report.history.map((score) => score.l0Top1Acc)).toEqual([0.45, 0.4]);
    },
  );

  it.each<[string, string | null, number, number | null, number | null]>([
    ['logit', 'first-eligible-utc-day-completion-v1', 5, 0.8, 0.8],
    ['hmt', 'first-eligible-utc-day-completion-v1', 5, 0, 0],
    ['b1', 'first-eligible-utc-day-completion-v1', 5, 0.8, null],
    ['hmt', 'first-eligible-utc-day-completion-v2', 5, 0.8, null],
    ['logit', null, 5, 0.8, null],
    ['logit', 'first-eligible-utc-day-completion-v1', 6, 0.8, null],
    ['logit', 'first-eligible-utc-day-completion-v1', 0, null, null],
    ['logit', 'first-eligible-utc-day-completion-v1', 4, 1.5, null],
  ])(
    'checks evidence for %s %s with %s choices and %s accuracy',
    async (model, method, n, accuracy, expected) => {
      await issue(model);
      await runner.query(
        `INSERT INTO pg_temp.prediction_score
        (user_id, model_version, scored_at, n_buckets, reliability_json, l0_top1_acc)
       VALUES ($1, $2, '2026-07-01', 5, $3, .4)`,
        [owner.userId, model, { scoring_method: method, issued_decision: { n, accuracy } }],
      );
      const report = await service.getReport(owner);
      expect(report.latest).toMatchObject({
        l0Top1Acc: 0.4,
        scoringMethod: method,
        issuedDecisionCount: expected == null && n !== 0 ? null : n,
        issuedDecisionAgreement: expected,
      });
    },
  );

  it('shows a baseline replay only for the matching logged baseline', async () => {
    await issue('b1');
    const report = await service.getReport(owner);
    expect(report.latest).toMatchObject({ modelVersion: 'b1', l0Top1Acc: 0.6 });
  });
});
