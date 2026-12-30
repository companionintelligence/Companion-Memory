import { EventEmitter2 } from '@nestjs/event-emitter';
import { PgBoss } from 'pg-boss';
import type { PostgresDataSourceOptions } from 'typeorm/driver/postgres/PostgresDataSourceOptions';
import { v7 as uuidv7 } from 'uuid';

import type { LoggerService } from '@ci/common/logging';
import { PGBossEventService } from '@ci/domains/events';
import type { IngestCoalescePayload } from '@ci/domains/ingest/events';
import {
  INGEST_COALESCE_QUEUE,
  IngestCoalesceService,
} from '@ci/domains/ingest/services/IngestCoalesceService';
import type { MaintenanceOrchestratorService } from '@ci/domains/maintenance';
import { backfillPositions } from '@ci/domains/maintenance/services/positionBackfill';

import { createSyntheticTestUser } from '../domains/__tests__/support/applianceUser';
import { ScratchDatabase, scratchDatabaseAvailability } from '../domains/__tests__/support/scratchDatabase';

const availability = scratchDatabaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[positionCatchUp.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(300_000);

const logger = { setContext() {}, log() {}, warn() {}, error() {}, debug() {} } as unknown as LoggerService;

describeWithDatabase(`position catch-up through pg-boss (${availability.target})`, () => {
  let scratch: ScratchDatabase;
  let boss: PgBoss;
  let bossError: Error | undefined;

  beforeAll(async () => {
    scratch = await ScratchDatabase.create({ createdBy: 'positionCatchUp.integration.spec' });
    await scratch.assertOwn();

    const { host, port, username, password, database } = scratch.dataSource
      .options as PostgresDataSourceOptions;

    // No dispatcher or scheduler. The test advances the delayed job itself.
    boss = new PgBoss({
      host,
      port,
      user: username,
      password,
      database,
      schema: 'pgboss',
      schedule: false,
      supervise: false,
    });
    boss.on('error', (error: Error) => {
      bossError ??= error;
    });
    await boss.start();
  });

  afterAll(async () => {
    try {
      await boss?.stop({ graceful: false });
      if (bossError) {
        throw bossError;
      }
    } finally {
      await scratch?.drop();
    }
  });

  it('keeps an ordinary job runnable and recovers a late position on a new worker', async () => {
    // Use the real queue, database and position pager. Only the surrounding
    // enrichment stages and the reported duration are synthetic.
    const db = scratch.dataSource;
    const service = new PGBossEventService(new EventEmitter2(), logger, db);
    // Replace its unstarted client before any send. Only the scratch queue runs.
    (service as unknown as { boss: PgBoss }).boss = boss;
    const userId = await createSyntheticTestUser((sql, params) => db.query(sql, params), 'late-position');
    const queue = INGEST_COALESCE_QUEUE;
    await boss.createQueue(queue, { policy: 'short' });

    async function point(time: string) {
      const id = uuidv7();
      await db.query(
        `INSERT INTO ci.position (id, user_id, time, source, location, address)
         VALUES ($1, $2, $3, 'gps', ST_SetSRID(ST_MakePoint(1, 1), 4326), 'fixture')`,
        [id, userId, time],
      );

      return id;
    }

    const sweeps: string[][] = [];
    const orchestrator = {
      isRunning: () => false,
      async orchestrate(owner: string, body: Parameters<MaintenanceOrchestratorService['orchestrate']>[1]) {
        expect(owner).toBe(userId);
        const types = body.options?.searchIndex?.entityTypes;
        const perType: Record<string, number> = {};
        if (!types || types.includes('position')) {
          const ids: string[] = [];
          await backfillPositions(db, 10, owner, undefined, async (rows) => {
            ids.push(...rows.map(({ id }) => id));
          });
          perType.position = ids.length;
          sweeps.push(ids);
        }

        return {
          ok: true,
          legs: [{ leg: 'search_index', ok: true, durationMs: 45_000, result: { perType } }],
        };
      },
    };
    const worker = () =>
      new IngestCoalesceService(
        service,
        { isFeatureEnabled: async () => true } as never,
        orchestrator as never,
        logger,
      );
    const first = worker();
    const initial = await point('2024-11-03T11:00:00Z');
    await first.run({ userId });
    const late = await point('2024-11-01T10:00:00Z');
    await first.run({ userId });
    await first.run({ userId });
    expect(sweeps).toEqual([[initial]]);

    const pending = await db.query(
      `SELECT id, singleton_key, start_after > now() + interval '10 minutes' AS delayed
       FROM pgboss.job WHERE name = $1 AND state = 'created'`,
      [queue],
    );
    expect(pending).toEqual([{ id: expect.any(String), singleton_key: `position:${userId}`, delayed: true }]);
    const ordinary = await boss.send(queue, { userId }, { singletonKey: userId });
    expect(ordinary).toBeTruthy();
    const [now] = await boss.fetch(queue);
    expect(now.id).toBe(ordinary);
    await boss.complete(queue, now.id);

    // Advance only this job on the disposable database. A new service has no
    // in-process cooldown and no more uploads arrive to prompt a normal sweep.
    await db.query(
      "UPDATE pgboss.job SET start_after = now() - interval '1 second' WHERE name = $1 AND id = $2",
      [queue, pending[0].id],
    );
    const [job] = await boss.fetch<IngestCoalescePayload>(queue);
    expect(job.id).toBe(pending[0].id);
    expect(job.data).toMatchObject({ userId, positionCatchUp: true });
    await worker().run(job.data);
    await boss.complete(queue, job.id);
    expect(sweeps).toEqual([[initial], [late, initial]]);
  });
});
