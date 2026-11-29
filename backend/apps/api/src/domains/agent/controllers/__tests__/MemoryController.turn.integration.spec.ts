import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { RequestContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import { ValidationPipe } from '@ci/common/pipes';
import type { EventService } from '@ci/domains/events';
import {
  BaseEntity,
  CommunicationBaseEntity,
  CommunicationEntity,
  CommunicationService,
  GraphDeltaWriter,
  type UserContextService,
} from '@ci/domains/memory';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import type { AgentMemoryService } from '../../services/AgentMemoryService';
import type { ForecastContextService } from '../../services/ForecastContextService';
import type { MemoryCompactionService } from '../../services/MemoryCompactionService';
import type { RecallService } from '../../services/RecallService';
import { turnSchema, type TurnDto } from '../../types';
import { MemoryController } from '../MemoryController';

/**
 * Which deliveries to `POST /memory/turn` become rows, in Postgres, where the
 * message's id and its source identity are both unique keys.
 *
 * Opt-in like the sibling integration specs: set AGENT_TEST_DATABASE_URL to a
 * migrated database of your OWN, or run `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'AGENT_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[agent/memoryTurn.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(120_000);

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

describeWithDb(`POST /memory/turn, in Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let controller: MemoryController;

  const userId = uuidv7();

  function deliver(body: unknown) {
    return controller.turn(
      { userId } as RequestContext,
      new ValidationPipe(turnSchema).transform(body) as TurnDto,
    );
  }

  const said = (content: string, messageId?: string) => ({
    platform: 'spatial-companion',
    sessionId: 'session-1',
    messages: [{ role: 'user', content, messageId }],
  });

  async function storedContents(): Promise<string[]> {
    const rows: Array<{ content: string }> = await dataSource.query(
      'SELECT content FROM ci.communications WHERE user_id = $1 ORDER BY time, id',
      [userId],
    );

    return rows.map((row) => row.content);
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [BaseEntity, UserEntity, CommunicationBaseEntity, CommunicationEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'agent/memoryTurn');
    await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'MemoryTurn', userId);

    const communications = new CommunicationService(
      dataSource.getRepository(CommunicationEntity),
      { send: jest.fn(async () => []) } as unknown as EventService,
      logger(),
      dataSource,
      new GraphDeltaWriter(dataSource, logger()),
    );

    controller = new MemoryController(
      undefined as unknown as UserContextService,
      undefined as unknown as RecallService,
      undefined as unknown as AgentMemoryService,
      communications,
      undefined as unknown as ForecastContextService,
      undefined as unknown as MemoryCompactionService,
      logger(),
    );
  });

  afterEach(async () => {
    for (const sql of [
      'DELETE FROM ci.graph_deltas WHERE owner_user_id = $1',
      'DELETE FROM ci.record_sources WHERE user_id = $1',
      'DELETE FROM ci.communications WHERE user_id = $1',
      'DELETE FROM ci.entities WHERE owner_user_id = $1',
    ]) {
      await dataSource.query(sql, [userId]);
    }
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [userId]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('stores a retried delivery once and a line said again twice', async () => {
    await expect(deliver(said('yes', 'turn-1'))).resolves.toEqual({ created: 1, skipped: 0 });
    await expect(deliver(said('yes', 'turn-1'))).resolves.toEqual({ created: 0, skipped: 1 });
    await expect(deliver(said('yes', 'turn-2'))).resolves.toEqual({ created: 1, skipped: 0 });

    await expect(storedContents()).resolves.toEqual(['yes', 'yes']);
  });

  it('still stores a repeat once for a caller that sends no messageId', async () => {
    await expect(deliver(said('yes'))).resolves.toEqual({ created: 1, skipped: 0 });
    await expect(deliver(said('yes'))).resolves.toEqual({ created: 0, skipped: 1 });

    await expect(storedContents()).resolves.toEqual(['yes']);
  });
});
