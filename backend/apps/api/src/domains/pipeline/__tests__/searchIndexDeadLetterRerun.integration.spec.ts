import { randomUUID } from 'node:crypto';

import { DataSource, type QueryRunner } from 'typeorm';

import type { EmbeddingGenerationService, EmbedderCheck } from '@ci/common/embeddings';
import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import { SEARCH_INDEX_QUEUE } from '@ci/domains/search-ingress/constants';

import { DEAD_LETTER_QUEUE, SEARCH_INDEX_RERUN_LIMIT } from '../constants';
import { DeadLetterReaperListener } from '../listeners/DeadLetterReaperListener';
import { SearchIndexDeadLetterRerunCron } from '../listeners/SearchIndexDeadLetterRerunCron';
import { DEAD_LETTER_REPLAY_KEY_PREFIX, PipelineRunService } from '../services/PipelineRunService';
import type { StageRegistry } from '../services/StageRegistry';

import { databaseAvailability, resolveConnection } from './harness/pipelineHarness';

/**
 * Search-index dead letters go back to their queue once the embedding model
 * answers, a few times at most. Nothing else does. In Postgres, because
 * the selection (queue, replay count, record and account still there) and the
 * replay chain the reaper follows are SQL whose meaning a mock cannot check.
 *
 * Each test runs in one transaction that is always rolled back, through a
 * `DataSource` double that sends every statement into it (the pattern of
 * `deadLetterOwnership.integration.spec.ts`). The bus is a mock. So is the
 * embedder: `modelAnswers` decides what `checkEmbedder` says.
 *
 * Opt-in like its neighbours: `make test-db ARGS='src/domains/pipeline'`, or
 * `PIPELINE_TEST_DATABASE_URL` pointed at a migrated database that pg-boss
 * has booted against once.
 */

const availability = databaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[searchIndexDeadLetterRerun.integration] SKIPPED: ${availability.reason}`);
}

const silentLogger = {
  setContext: () => undefined,
  log: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  verbose: () => undefined,
} as unknown as LoggerService;

describeWithDatabase('automatic rerun of search-index dead letters', () => {
  let dataSource: DataSource;
  let runner: QueryRunner;
  let cron: SearchIndexDeadLetterRerunCron;
  let reaper: DeadLetterReaperListener;
  let send: jest.Mock;
  let checkEmbedder: jest.Mock<Promise<EmbedderCheck>, []>;
  let modelAnswers: boolean;
  let clock = 0;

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

    const [present] = await dataSource.query<Array<{ job: string | null; replayCount: boolean }>>(
      `SELECT to_regclass('pgboss.job')::text AS job,
              EXISTS (SELECT 1 FROM pg_attribute
                       WHERE attrelid = to_regclass('ci.pipeline_dead_letters')
                         AND attname = 'replay_count' AND NOT attisdropped) AS "replayCount"`,
    );

    if (!present.replayCount) {
      throw new Error(
        'ci.pipeline_dead_letters.replay_count is missing. Run `yarn workspace @ci/be-api migrate` and re-run this suite.',
      );
    }

    if (present.job == null) {
      throw new Error(
        'pgboss.job is missing. Run `yarn workspace @ci/be-api pgboss:ensure` (make test-db does) and re-run this suite.',
      );
    }
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  beforeEach(async () => {
    runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();

    // A database somebody else uses may hold search-index letters of its own.
    // Marked replayed inside this transaction, they are out of every pass. The
    // rollback puts them back.
    await runner.query(
      `UPDATE ci.pipeline_dead_letters SET replayed_at = now() WHERE queue = $1 AND replayed_at IS NULL`,
      [SEARCH_INDEX_QUEUE],
    );

    const funnel = {
      query: (sql: string, params?: unknown[]) => runner.query(sql, params),
    } as unknown as DataSource;

    let job = 0;
    send = jest.fn(async () => [`job-${++job}`]);
    modelAnswers = true;
    checkEmbedder = jest.fn(async () =>
      modelAnswers ? { ok: true as const } : { ok: false as const, reason: 'fetch failed' },
    );

    const runService = new PipelineRunService(funnel, { send } as unknown as EventService, silentLogger, {
      has: () => false,
      get: () => undefined,
    } as unknown as StageRegistry);

    cron = new SearchIndexDeadLetterRerunCron(
      funnel,
      runService,
      { checkEmbedder } as unknown as EmbeddingGenerationService,
      silentLogger,
    );
    reaper = new DeadLetterReaperListener(funnel, silentLogger);
  });

  afterEach(async () => {
    // ALWAYS a rollback. Nothing this suite writes is ever committed.
    await runner.rollbackTransaction();
    await runner.release();
  });

  async function seedAccount(fields: { deleted?: boolean } = {}): Promise<string> {
    const id = randomUUID();

    await runner.query(`INSERT INTO ci.users (id, deleted_at) VALUES ($1::uuid, $2::timestamptz)`, [
      id,
      fields.deleted === true ? new Date().toISOString() : null,
    ]);

    return id;
  }

  async function seedPerson(ownerId: string): Promise<string> {
    const id = randomUUID();

    await runner.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, owner_user_id) VALUES ($1::uuid, 'Person', $2, $3::uuid)`,
      [id, `Rerun test ${id.slice(0, 8)}`, ownerId],
    );

    return id;
  }

  /**
   * One harvested letter. Defaults to a `person.updated` index job for a
   * person that exists, on the search-index queue, never replayed. `failed_at`
   * counts up from 2000 so "oldest first" is the seed order.
   */
  async function seedLetter(fields: {
    personId?: string;
    queue?: string;
    eventName?: string;
    userId?: string;
    payload?: Record<string, unknown>;
    replayCount?: number;
  }): Promise<string> {
    const id = randomUUID();
    const eventName = fields.eventName ?? 'person.updated';
    const payload = fields.payload ?? { name: eventName, personId: fields.personId };

    await runner.query(
      `INSERT INTO ci.pipeline_dead_letters
              (id, queue, event_name, user_id, payload, error, failed_at, replay_count)
       VALUES ($1::uuid, $2, $3, $4::uuid, $5::jsonb, 'fetch failed', $6::timestamptz, $7)`,
      [
        id,
        fields.queue ?? SEARCH_INDEX_QUEUE,
        eventName,
        fields.userId ?? null,
        JSON.stringify(payload),
        new Date(Date.UTC(2000, 0, 1) + clock++ * 1_000).toISOString(),
        fields.replayCount ?? 0,
      ],
    );

    return id;
  }

  async function replayedAt(id: string): Promise<Date | null> {
    const rows = (await runner.query(`SELECT replayed_at FROM ci.pipeline_dead_letters WHERE id = $1::uuid`, [
      id,
    ])) as Array<{ replayed_at: Date | null }>;

    return rows[0]?.replayed_at ?? null;
  }

  /**
   * The letters sent again so far, read from the singleton key each `send()`
   * carried, sorted: one claim statement takes the batch. The order its
   * rows come back in is not the order they were picked.
   */
  function rerunLetters(): string[] {
    return send.mock.calls
      .map(([, , options]) =>
        String((options as { singletonKey: string }).singletonKey).slice(
          DEAD_LETTER_REPLAY_KEY_PREFIX.length,
        ),
      )
      .sort();
  }

  it('waits while the model does not answer and reruns the letter once it does', async () => {
    const person = await seedPerson(await seedAccount());
    const letter = await seedLetter({ personId: person });

    modelAnswers = false;

    await expect(cron.rerun()).resolves.toEqual({
      due: 1,
      modelAnswered: false,
      rerun: 0,
      failed: 0,
      notSent: 0,
    });
    expect(send).not.toHaveBeenCalled();
    expect(await replayedAt(letter)).toBeNull();

    modelAnswers = true;

    await expect(cron.rerun()).resolves.toEqual({
      due: 1,
      modelAnswered: true,
      rerun: 1,
      failed: 0,
      notSent: 0,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('person.updated');
    expect(send.mock.calls[0][1]).toEqual({ name: 'person.updated', personId: person });
    expect(rerunLetters()).toEqual([letter]);
    expect(await replayedAt(letter)).not.toBeNull();

    // Stamped, so the next pass has nothing to do and does not ask the model.
    checkEmbedder.mockClear();
    await expect(cron.rerun()).resolves.toEqual({
      due: 0,
      modelAnswered: null,
      rerun: 0,
      failed: 0,
      notSent: 0,
    });
    expect(checkEmbedder).not.toHaveBeenCalled();
  });

  it('does not ask the model when no letter is due', async () => {
    await expect(cron.rerun()).resolves.toEqual({
      due: 0,
      modelAnswered: null,
      rerun: 0,
      failed: 0,
      notSent: 0,
    });
    expect(checkEmbedder).not.toHaveBeenCalled();
  });

  it('has an index that holds only the letters a pass can pick', async () => {
    // The index names the limit as a number. If SEARCH_INDEX_RERUN_LIMIT moves
    // and the index does not, the planner can no longer use it and every pass
    // walks all the queue's letters again.
    const rows = (await runner.query(
      `SELECT pg_get_indexdef(to_regclass('ci.pipeline_dead_letters_rerun_due_idx')) AS definition`,
    )) as Array<{ definition: string | null }>;
    const definition = rows[0]?.definition ?? '';

    expect(definition).toContain('(queue, failed_at)');
    expect(definition).toContain('(replayed_at IS NULL)');
    expect(definition).toContain(`(replay_count < ${SEARCH_INDEX_RERUN_LIMIT})`);
  });

  it('leaves every other dead letter alone', async () => {
    const account = await seedAccount();
    const person = await seedPerson(account);
    const indexLetter = await seedLetter({ personId: person });
    // The same event on another queue, an LLM job and a pipeline slice.
    const otherQueue = await seedLetter({ personId: person, queue: 'graph-sync' });
    const llm = await seedLetter({
      queue: 'llm-background',
      eventName: 'infer.question.answer',
      userId: account,
      payload: { name: 'infer.question.answer', userId: account },
    });
    const slice = await seedLetter({
      queue: 'pipeline-enrich',
      eventName: 'pipeline.slice',
      userId: account,
      payload: { name: 'pipeline.slice', stage: 'enrich.geocode', userId: account, ids: [person] },
    });

    await cron.rerun();

    expect(rerunLetters()).toEqual([indexLetter]);
    expect(await replayedAt(otherQueue)).toBeNull();
    expect(await replayedAt(llm)).toBeNull();
    expect(await replayedAt(slice)).toBeNull();
  });

  it('leaves a letter alone once its work has been rerun the limit', async () => {
    const person = await seedPerson(await seedAccount());
    const spent = await seedLetter({ personId: person, replayCount: SEARCH_INDEX_RERUN_LIMIT });
    const lastTry = await seedLetter({ personId: person, replayCount: SEARCH_INDEX_RERUN_LIMIT - 1 });

    await cron.rerun();

    expect(rerunLetters()).toEqual([lastTry]);
    expect(await replayedAt(spent)).toBeNull();
  });

  it('reruns at most one batch per pass, oldest first', async () => {
    const person = await seedPerson(await seedAccount());
    const letters: string[] = [];

    for (let i = 0; i < 5; i += 1) {
      letters.push(await seedLetter({ personId: person }));
    }

    await expect(cron.rerun(2)).resolves.toEqual({
      due: 2,
      modelAnswered: true,
      rerun: 2,
      failed: 0,
      notSent: 0,
    });
    expect(rerunLetters()).toEqual(letters.slice(0, 2).sort());

    await cron.rerun(2);
    expect(rerunLetters()).toEqual(letters.slice(0, 4).sort());

    for (const letter of letters.slice(4)) {
      expect(await replayedAt(letter)).toBeNull();
    }
  });

  it('stops at the first letter it cannot send and leaves every letter due', async () => {
    // A search-index queue set to Off or suppressed: send() enqueues nothing.
    const person = await seedPerson(await seedAccount());
    const letters: string[] = [];

    for (let i = 0; i < 3; i += 1) {
      letters.push(await seedLetter({ personId: person }));
    }

    send.mockResolvedValue([]);

    await expect(cron.rerun()).resolves.toEqual({
      due: 3,
      modelAnswered: true,
      rerun: 0,
      failed: 1,
      notSent: 2,
    });
    // One send, for whichever claimed row came back first.
    expect(send).toHaveBeenCalledTimes(1);
    expect(letters).toContain(rerunLetters()[0]);

    for (const letter of letters) {
      expect(await replayedAt(letter)).toBeNull();
    }

    // Once the queue takes work again, the next pass sends all three.
    send.mockImplementation(async () => ['job-after']);
    send.mockClear();

    await expect(cron.rerun()).resolves.toMatchObject({ due: 3, rerun: 3, failed: 0, notSent: 0 });
  });

  it('leaves a letter alone when its record or its account is gone', async () => {
    const live = await seedAccount();
    const deletedAccount = await seedAccount({ deleted: true });
    const person = await seedPerson(live);

    const recordGone = await seedLetter({ personId: randomUUID() });
    const ownerGone = await seedLetter({ personId: await seedPerson(deletedAccount) });
    const letterAccountGone = await seedLetter({ personId: person, userId: deletedAccount });
    const malformedId = await seedLetter({ payload: { name: 'person.updated', personId: 'not-a-uuid' } });
    // A removal names a record that is gone on purpose and never calls the model.
    const removal = await seedLetter({
      eventName: 'person.deleted',
      payload: { name: 'person.deleted', personId: person },
    });
    const due = await seedLetter({ personId: person, userId: live });

    await expect(cron.rerun()).resolves.toEqual({
      due: 1,
      modelAnswered: true,
      rerun: 1,
      failed: 0,
      notSent: 0,
    });
    expect(rerunLetters()).toEqual([due]);

    for (const letter of [recordGone, ownerGone, letterAccountGone, malformedId, removal]) {
      expect(await replayedAt(letter)).toBeNull();
    }
  });

  it('counts each failed rerun along the chain and stops at the limit', async () => {
    // The whole loop against real SQL: rerun, the rerun dies again (pg-boss
    // copies its singleton key onto the dead-letter copy), the reaper harvests
    // that copy and the next pass picks it up, until the count reaches the
    // limit.
    const person = await seedPerson(await seedAccount());
    let letter = await seedLetter({ personId: person });
    const chain = [letter];

    for (let attempt = 1; attempt <= SEARCH_INDEX_RERUN_LIMIT; attempt += 1) {
      send.mockClear();
      await expect(cron.rerun()).resolves.toMatchObject({ rerun: 1 });

      const [eventName, payload, options] = send.mock.calls[0] as [string, unknown, { singletonKey: string }];

      expect(options.singletonKey).toBe(`${DEAD_LETTER_REPLAY_KEY_PREFIX}${letter}`);

      // pg-boss's dead-letter copy of the rerun job, as failJobs writes it.
      const copy = randomUUID();

      await runner.query(
        `INSERT INTO pgboss.job (id, name, data, singleton_key, source_name, source_output, created_on, keep_until)
         VALUES ($1::uuid, $2, $3::jsonb, $4, $5, $6::jsonb, $7::timestamptz, $7::timestamptz + interval '30 days')`,
        [
          copy,
          DEAD_LETTER_QUEUE,
          JSON.stringify({ ...(payload as object), name: eventName }),
          options.singletonKey,
          SEARCH_INDEX_QUEUE,
          JSON.stringify({ message: 'fetch failed', queue: SEARCH_INDEX_QUEUE }),
          new Date(Date.UTC(2000, 0, 2) + attempt * 1_000).toISOString(),
        ],
      );

      // One row: the copy above, dated 2000, is the oldest job waiting. A full
      // reap would also harvest any real dead letters a shared database has not
      // reaped yet. The next pass could then pick those up as well.
      await reaper.reap(1);

      const [harvested] = (await runner.query(
        `SELECT queue, replay_count FROM ci.pipeline_dead_letters WHERE id = $1::uuid`,
        [copy],
      )) as Array<{ queue: string; replay_count: number }>;

      expect(harvested).toEqual({ queue: SEARCH_INDEX_QUEUE, replay_count: attempt });

      letter = copy;
      chain.push(copy);
    }

    // The last copy has used its reruns: it stays a dead letter.
    send.mockClear();
    await expect(cron.rerun()).resolves.toEqual({
      due: 0,
      modelAnswered: null,
      rerun: 0,
      failed: 0,
      notSent: 0,
    });
    expect(send).not.toHaveBeenCalled();
    expect(await replayedAt(letter)).toBeNull();
    expect(chain).toHaveLength(SEARCH_INDEX_RERUN_LIMIT + 1);
  });

  it('files a dead letter that no replay produced at a count of 0', async () => {
    const copy = randomUUID();

    await runner.query(
      `INSERT INTO pgboss.job (id, name, data, singleton_key, source_name, created_on, keep_until)
       VALUES ($1::uuid, $2, '{"name":"person.updated"}'::jsonb, 'person-index:abc', $3,
               '2000-01-03T00:00:00Z', '2000-02-03T00:00:00Z')`,
      [copy, DEAD_LETTER_QUEUE, SEARCH_INDEX_QUEUE],
    );

    await reaper.reap();

    const rows = (await runner.query(
      `SELECT replay_count FROM ci.pipeline_dead_letters WHERE id = $1::uuid`,
      [copy],
    )) as Array<{ replay_count: number }>;

    expect(rows).toEqual([{ replay_count: 0 }]);
  });
});
