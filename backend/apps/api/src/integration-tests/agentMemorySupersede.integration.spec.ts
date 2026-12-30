/**
 * Two accounts, one database: what a write carrying `supersedesId` may touch.
 *
 * The memory service, the search-index listeners and the tables are the real
 * ones. The queue between the service and its listener is a direct call, and the
 * embedding model is a fixed vector.
 */
import { randomUUID } from 'node:crypto';

import { DataSource } from 'typeorm';

import { SYSTEM_USER, type UserServiceContext } from '@ci/common/context';
import type { EmbeddingGenerationService } from '@ci/common/embeddings';
import type { LoggerService } from '@ci/common/logging';
import { AgentMemoryEntity } from '@ci/domains/agent/entities/AgentMemoryEntity';
import { AgentMemoryCreatedEvent, AgentMemoryRemovedEvent } from '@ci/domains/agent/events';
import { AgentMemoryService } from '@ci/domains/agent/services/AgentMemoryService';
import type { EventService } from '@ci/domains/events';
import { EmbeddingEntity } from '@ci/domains/search-ingress/entities/EmbeddingEntity';
import { CommunicationSearchIndexListener } from '@ci/domains/search-ingress/listeners/CommunicationSearchIndexListener';
import { MessageSearchIndexListener } from '@ci/domains/search-ingress/listeners/MessageSearchIndexListener';
import { EmbeddingService } from '@ci/domains/search-ingress/services/EmbeddingService';

import { createSyntheticTestUser } from '../domains/__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../domains/__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../domains/__tests__/support/schemaLock';

const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[agentMemorySupersede.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const logger = {
  setContext: () => undefined,
  log: () => undefined,
  debug: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as LoggerService;

const vector = Array.from({ length: 768 }, (_, i) => ((i % 7) + 1) / 10);
const model = { generateEmbedding: async () => vector } as unknown as EmbeddingGenerationService;

describeWithDb(`supersedesId stays inside the writer's account (${availability.target})`, () => {
  const owner = { userId: randomUUID() } as UserServiceContext;
  const other = { userId: randomUUID() } as UserServiceContext;
  const accounts = [owner.userId, other.userId];

  let dataSource: DataSource;
  let lock: SchemaLock | null = null;
  let embeddings: EmbeddingService;
  let index: MessageSearchIndexListener;
  let memories: AgentMemoryService;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(ENV),
      entities: [AgentMemoryEntity, EmbeddingEntity],
    });
    await dataSource.initialize();
    lock = await acquireSchemaWriteLock(dataSource, 'agentMemorySupersede');

    for (const userId of accounts) {
      await createSyntheticTestUser(
        (sql, params) => dataSource.query(sql, params),
        'AgentMemorySupersede',
        userId,
      );
    }

    embeddings = new EmbeddingService(dataSource.getRepository(EmbeddingEntity));
    index = new MessageSearchIndexListener(model, embeddings, logger);

    const queue = {
      send: async (name: string, payload: never) => {
        if (name === AgentMemoryCreatedEvent) {
          await index.indexMessage(payload);
        }

        if (name === AgentMemoryRemovedEvent) {
          await index.removeMessage(payload);
        }

        return [];
      },
    } as unknown as EventService;

    memories = new AgentMemoryService(dataSource.getRepository(AgentMemoryEntity), queue, logger);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci_search.embeddings WHERE user_id = ANY($1::uuid[])', [accounts]);
      await dataSource.query('DELETE FROM ci.agent_memories WHERE user_id = ANY($1::uuid[])', [accounts]);
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [accounts]);
      await lock?.release();
      await dataSource.destroy();
    }
  });

  /** The ids an account's recall can reach: the rows `SearchService.searchMessages` reads for 'message'. */
  const indexed = async (account: UserServiceContext, entityType = 'message') => {
    const rows = await dataSource.query<Array<{ entity_id: string }>>(
      'SELECT entity_id FROM ci_search.embeddings WHERE user_id = $1 AND entity_type = $2',
      [account.userId, entityType],
    );

    return rows.map((row) => row.entity_id);
  };

  const stored = (id: string) => dataSource.getRepository(AgentMemoryEntity).findOneByOrFail({ id });

  it("leaves another account's note searchable and unchanged", async () => {
    const theirs = await memories.create(owner, {
      content: 'The spare key is under the third flowerpot by the back door.',
    });

    const mine = await memories.create(other, {
      content: 'Dentist appointment on Thursday afternoon at four.',
      supersedesId: theirs.id,
    });

    expect(await indexed(owner)).toContain(theirs.id);
    expect(await indexed(other)).toContain(mine.id);
    expect(await stored(theirs.id)).toMatchObject({ status: 'active', supersededById: null });
  });

  it('removes from the index only for the account the removal event names', async () => {
    const theirs = await memories.create(owner, {
      content: 'Bicycle lock combination is kept in the diary.',
    });

    await index.removeMessage({ memoryId: theirs.id, userId: other.userId });
    expect(await indexed(owner)).toContain(theirs.id);

    await index.removeMessage({ memoryId: theirs.id, userId: owner.userId });
    expect(await indexed(owner)).not.toContain(theirs.id);
  });

  it('still lets an account supersede and delete its own notes', async () => {
    const first = await memories.create(owner, { content: 'Passport sits in the blue folder in the study.' });
    const second = await memories.create(owner, {
      content: 'Travel documents live inside the upstairs safe.',
      supersedesId: first.id,
    });

    expect(await indexed(owner)).toContain(second.id);
    expect(await indexed(owner)).not.toContain(first.id);
    expect(await stored(first.id)).toMatchObject({ status: 'superseded', supersededById: second.id });

    // The retention sweep deletes as SYSTEM_USER; the event still names the owner.
    await expect(memories.remove({ userId: SYSTEM_USER }, second.id)).resolves.toBe(true);
    expect(await indexed(owner)).not.toContain(second.id);
  });

  it("cannot reach an imported message, which is indexed as a 'communication'", async () => {
    const messageId = randomUUID();
    const imported = { id: messageId, userId: owner.userId, content: 'Meet me at the north gate at nine.' };
    const imports = new CommunicationSearchIndexListener(
      { findById: async () => imported } as never,
      model,
      embeddings,
      { recordSkip: async () => undefined, clearSkip: async () => undefined } as never,
      { upsert: async () => undefined } as never,
      logger,
    );
    await imports.indexCreate({ communicationId: messageId });
    expect(await indexed(owner, 'communication')).toEqual([messageId]);

    await memories.create(other, { content: 'Water the tomato plants on Sunday.', supersedesId: messageId });
    await memories.create(owner, { content: 'Renew the library card in March.', supersedesId: messageId });

    expect(await indexed(owner, 'communication')).toEqual([messageId]);
  });
});
