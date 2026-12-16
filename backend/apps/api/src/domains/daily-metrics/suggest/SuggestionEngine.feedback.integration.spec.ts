import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { LoggerService } from '@ci/common/logging';

import { databaseAvailability, dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../__tests__/support/schemaLock';
import { CorrelationEngine } from '../correlation/CorrelationEngine';
import { MetricCorrelationEntity } from '../entities/MetricCorrelationEntity';
import { MetricSuggestionEntity } from '../entities/MetricSuggestionEntity';
import { SuggestionArmEntity } from '../entities/SuggestionArmEntity';

import { SuggestionEngine } from './SuggestionEngine';

const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[daily-metrics/SuggestionEngine.feedback.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

// Use separate connections for rival responses. A mocked repository cannot
// exercise the row lock, the unique arm key or rollback of a failed response.
describeWithDb(`Suggestion feedback (${availability.target})`, () => {
  let db: DataSource;
  let lock: SchemaLock | undefined;
  let engine: SuggestionEngine;
  let correlations: CorrelationEngine;
  const userId = uuidv7();
  const context = { userId };
  const logger = { setContext: jest.fn() } as unknown as LoggerService;

  beforeAll(async () => {
    db = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [MetricSuggestionEntity, SuggestionArmEntity, MetricCorrelationEntity],
      synchronize: false,
    });
    await db.initialize();
    lock = await acquireSchemaWriteLock(db, 'daily-metrics/SuggestionEngine.feedback.integration');
    await db.query('INSERT INTO ci.users (id, name, email) VALUES ($1, $2, $3)', [
      userId,
      'Suggestion feedback fixture',
      `feedback.${userId}@example.invalid`,
    ]);
    correlations = new CorrelationEngine(db.getRepository(MetricCorrelationEntity), {} as never, logger);
    engine = new SuggestionEngine(
      db.getRepository(MetricSuggestionEntity),
      db.getRepository(SuggestionArmEntity),
      {} as never,
      correlations,
      {} as never,
      {} as never,
      logger,
    );
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query('DELETE FROM ci.users WHERE id = $1', [userId]);
      await lock?.release();
      await db.destroy();
    }
  });

  async function fixture(key: string, metric: string) {
    const correlationId = uuidv7();
    const id = uuidv7();
    await db.query(
      `INSERT INTO ci_derived.metric_correlations (id, user_id, metric_a, metric_b, lag_days, window_days, n)
       VALUES ($1, $2, $3, 'spend_total', 0, 30, 30)`,
      [correlationId, userId, metric],
    );
    await db.query(
      `INSERT INTO ci_derived.metric_suggestions (id, user_id, key, title, text, correlation_id, evidence)
       VALUES ($1, $2, $3, 'Fixture', 'Synthetic suggestion', $4, $5)`,
      [id, userId, key, correlationId, JSON.stringify({ metric })],
    );

    return {
      id,
      arm: () => db.getRepository(SuggestionArmEntity).findOneBy({ userId, key }),
      row: () => db.getRepository(MetricSuggestionEntity).findOneByOrFail({ userId, id }),
      correlation: () =>
        db.getRepository(MetricCorrelationEntity).findOneByOrFail({ userId, id: correlationId }),
    };
  }

  it('commits one decision and one observation across concurrent replies, then counts a new card', async () => {
    const first = await fixture('rel.conversations_low', 'n_conversations');
    expect(await engine.feedback({ userId: uuidv7() }, first.id, true)).toBeNull();
    const replies = await Promise.all(
      [true, false, true, false].map((vote) => engine.feedback(context, first.id, vote)),
    );
    const row = await first.row();
    const accepted = Boolean(row.acceptedAt);
    expect(Boolean(row.dismissedAt)).toBe(!accepted);
    for (const reply of replies) {
      expect(reply).toMatchObject({ acceptedAt: row.acceptedAt, dismissedAt: row.dismissedAt });
    }

    expect(await first.arm()).toMatchObject({ alpha: accepted ? 2 : 1, beta: accepted ? 1 : 2 });
    expect((await first.correlation()).novelty).toBe(accepted ? 1 : 0.5);

    const second = await fixture('rel.conversations_low', 'n_unique_contacts');
    await engine.feedback(context, second.id, !accepted);
    expect(await second.arm()).toMatchObject({ alpha: 2, beta: 2 });
  });

  it('rolls back feedback, counts and novelty together before allowing retry', async () => {
    const item = await fixture('attention.screen_spike', 'screen_minutes');
    const decay = correlations.decayNoveltyForMetric.bind(correlations);
    const failure = jest
      .spyOn(correlations, 'decayNoveltyForMetric')
      .mockImplementationOnce(async (...args) => {
        await decay(...args);
        throw new Error('simulated failure');
      });
    try {
      await expect(engine.feedback(context, item.id, false)).rejects.toThrow('simulated failure');
    } finally {
      failure.mockRestore();
    }

    expect(await item.row()).toMatchObject({ acceptedAt: null, dismissedAt: null });
    expect(await item.arm()).toBeNull();
    expect((await item.correlation()).novelty).toBe(1);
    await engine.feedback(context, item.id, false);
    expect(await item.arm()).toMatchObject({ alpha: 1, beta: 2 });
    expect((await item.correlation()).novelty).toBe(0.5);
  });
});
