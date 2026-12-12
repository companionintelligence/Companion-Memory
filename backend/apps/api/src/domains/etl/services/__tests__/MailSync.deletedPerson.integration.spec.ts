import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import type { HbpeNotifyService } from '@ci/common/hbpe';
import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import type { NodeService } from '@ci/domains/graph';
import { RelationshipEntity, RelationshipService } from '@ci/domains/graph';
import {
  BaseEntity,
  CommunicationBaseEntity,
  CommunicationEntity,
  CommunicationService,
  GraphDeltaWriter,
  PersonEntity,
  PersonService,
} from '@ci/domains/memory';
import type { UserService } from '@ci/domains/user';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { GmailTransformService } from '../Google/transform/TransformGmail';
import { OutlookMailTransformService } from '../Microsoft/transform/TransformOutlookMail';
import { PromoteService } from '../PromoteService';

/**
 * A person deleted while a Gmail or Outlook page is being written, in Postgres.
 *
 * The mail transforms look up every participant of a page (`findByEmails`),
 * create the new ones and write the owner's edges. Only then do they write the
 * page (`createManyDetailed`). That write takes only the owner's own rows as a
 * sender or recipient (`refuseForeignLinks`). A person deleted from the People
 * page in between no longer has a row, so the write used to refuse the whole
 * page for that one link. `SyncOrchestrator` then marks the job transformed with
 * the error and never runs it again. The fetch cursor has already moved past
 * the page, so every message on it was lost.
 *
 * Everything on the write path is real here: the transforms, PromoteService,
 * PersonService's lookups and delete, CommunicationService with its link check
 * and RelationshipService's edge write. The owner's user and graph node
 * lookups, tags and attachments are doubles: none of them decides whether the
 * page is written.
 *
 * Opt-in like its neighbours: set MEMORY_TEST_DATABASE_URL to a migrated
 * database of your own or run it under `make test-db`.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[etl/MailSync.deletedPerson.integration] SKIPPED - ${availability.reason}`);
}

jest.setTimeout(120_000);

const BOB = 'bob@example.invalid';
const CAROL = 'carol@example.invalid';

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

interface StoredMessage {
  subject: string;
  direction: string;
  from_entity_id: string | null;
  to_entity_ids: string[];
  participants_metadata: Record<string, Array<{ email: string }>>;
}

describeWithDb(`A person deleted while a mail sync page is written (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let people: PersonService;
  let communications: CommunicationService;
  let promote: PromoteService;
  let gmail: GmailTransformService;
  let outlook: OutlookMailTransformService;

  const ownerId = uuidv7();
  const otherOwnerId = uuidv7();
  const owner = { userId: ownerId } as UserServiceContext;
  const selfId = uuidv7();
  const connectionId = uuidv7();
  let ownerEmail: string;
  let bobId: string;
  let carolId: string;
  let otherBobId: string;

  async function person(userId: string, name: string, email: string, id = uuidv7()): Promise<string> {
    const repo = dataSource.getRepository(PersonEntity);

    return (await repo.save(repo.create({ id, name, userId, properties: { email } }))).id;
  }

  async function stored(): Promise<Map<string, StoredMessage>> {
    const rows: StoredMessage[] = await dataSource.query(
      `SELECT subject, direction, from_entity_id::text AS from_entity_id,
              COALESCE(to_entity_ids::text[], '{}') AS to_entity_ids, participants_metadata
         FROM ci.communications
        WHERE user_id = $1`,
      [ownerId],
    );

    return new Map(rows.map((row) => [row.subject, row]));
  }

  async function ownersPeopleAt(email: string): Promise<string[]> {
    const rows: Array<{ entity_id: string }> = await dataSource.query(
      `SELECT entity_id::text FROM ci.entities
        WHERE owner_user_id = $1 AND entity_type = 'Person' AND properties->>'email' = $2`,
      [ownerId, email],
    );

    return rows.map((row) => row.entity_id);
  }

  /** The owner's edges, as `from > to TYPE`, sorted. */
  async function edges(): Promise<string[]> {
    const rows: Array<{ from_id: string; to_id: string; type: string }> = await dataSource.query(
      `SELECT from_entity_id::text AS from_id, to_entity_id::text AS to_id, relationship_type AS type
         FROM ci.relationships
        WHERE owner_user_id = $1`,
      [ownerId],
    );

    return rows.map(({ from_id, to_id, type }) => `${from_id} > ${to_id} ${type}`).sort();
  }

  /** Deletes `id` from the People page as soon as the page's participants have been looked up. */
  function deleteAfterLookup(id: string): jest.SpyInstance {
    const findByEmails = people.findByEmails.bind(people);

    return jest.spyOn(people, 'findByEmails').mockImplementationOnce(async (context, emails) => {
      const found = await findByEmails(context, emails);

      expect(found.map((row) => row.id)).toContain(id);
      expect(await people.remove(owner, id)).toBe(true);

      return found;
    });
  }

  function gmailMessage(id: string, subject: string, headers: Record<string, string>, labelIds = ['INBOX']) {
    return {
      id,
      threadId: '18c1a2b3c4d5e6f7',
      snippet: subject,
      labelIds,
      payload: {
        mimeType: 'text/plain',
        headers: Object.entries({
          Subject: subject,
          Date: 'Tue, 18 Aug 2026 10:00:00 -0700',
          'Message-ID': `<${id}@mail.example.invalid>`,
          ...headers,
        }).map(([name, value]) => ({ name, value })),
        body: { data: Buffer.from(`${subject}, the body`).toString('base64url') },
      },
    };
  }

  async function syncGmail(messages: unknown[]): Promise<void> {
    await gmail.transformGmail({
      connection: { id: connectionId } as never,
      syncJob: { id: uuidv7(), userId: ownerId, connectionId, data: { messages } } as never,
    });
  }

  function outlookMessage(
    id: string,
    subject: string,
    from: string,
    to: string[],
    cc: string[] = [],
  ): Record<string, unknown> {
    const address = (email: string) => ({ emailAddress: { name: email.split('@')[0], address: email } });

    return {
      id,
      subject,
      bodyPreview: `${subject}, the body`,
      body: { contentType: 'text', content: `${subject}, the body` },
      from: address(from),
      sender: address(from),
      toRecipients: to.map(address),
      ccRecipients: cc.map(address),
      receivedDateTime: '2026-08-18T17:00:00Z',
      sentDateTime: '2026-08-18T16:59:58Z',
      internetMessageId: `<${id}@outlook.example.invalid>`,
      conversationId: 'conversation-1',
    };
  }

  async function syncOutlook(messages: unknown[]): Promise<void> {
    await outlook.transformOutlookMail({
      connection: { id: connectionId } as never,
      syncJob: { id: uuidv7(), userId: ownerId, connectionId, data: { messages } } as never,
    });
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [
        BaseEntity,
        UserEntity,
        PersonEntity,
        CommunicationBaseEntity,
        CommunicationEntity,
        RelationshipEntity,
      ],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'etl/MailSync.deletedPerson');

    const query = (sql: string, params?: unknown[]) => dataSource.query(sql, params);
    await createSyntheticTestUser(query, 'MailSync-deletedPerson-A', ownerId);
    await createSyntheticTestUser(query, 'MailSync-deletedPerson-B', otherOwnerId);
    [{ email: ownerEmail }] = await dataSource.query('SELECT email FROM ci.users WHERE id = $1', [ownerId]);

    const events = { send: jest.fn(async () => []) } as unknown as EventService;
    const stub = {} as never;

    people = new PersonService(dataSource.getRepository(PersonEntity), logger(), events);
    communications = new CommunicationService(
      dataSource.getRepository(CommunicationEntity),
      events,
      logger(),
      dataSource,
      new GraphDeltaWriter(dataSource, logger()),
      { notifyCommunications: jest.fn(async () => undefined) } as unknown as HbpeNotifyService,
    );
    promote = new PromoteService(
      {} as never, // the connection repository: nothing on this path reads it
      events,
      people,
      { findById: async () => ({ id: ownerId, email: ownerEmail }) } as unknown as UserService,
      { findNodeByUserId: async () => ({ entityId: selfId }) } as unknown as NodeService,
      // The edge write never looks an endpoint up, so every finder can be a stub.
      new RelationshipService(
        dataSource.getRepository(RelationshipEntity),
        stub,
        stub,
        stub,
        stub,
        stub,
        stub,
        stub,
        stub,
        stub,
        logger(),
      ),
      logger(),
    );

    const attachments = { ingest: jest.fn(async () => ({ refs: [], failures: [] })) };

    gmail = new GmailTransformService(
      communications,
      {} as never, // ConnectionService: the transform never calls it
      promote,
      { tagEntities: jest.fn(async () => undefined) } as never,
      logger(),
      attachments as never,
    );
    outlook = new OutlookMailTransformService(
      communications,
      {} as never,
      promote,
      logger(),
      attachments as never,
    );
  });

  beforeEach(async () => {
    await person(ownerId, 'Me', ownerEmail.toLowerCase(), selfId);
    bobId = await person(ownerId, 'Bob', BOB);
    carolId = await person(ownerId, 'Carol', CAROL);
    // Another account knows a Bob at the same address. Nothing this owner syncs may name him.
    otherBobId = await person(otherOwnerId, "B's Bob", BOB);
  });

  afterEach(async () => {
    jest.restoreAllMocks();

    for (const sql of [
      'DELETE FROM ci.graph_deltas WHERE owner_user_id = ANY($1::uuid[])',
      'DELETE FROM ci.relationships WHERE owner_user_id = ANY($1::uuid[])',
      'DELETE FROM ci.record_sources WHERE user_id = ANY($1::uuid[])',
      'DELETE FROM ci.communications WHERE user_id = ANY($1::uuid[])',
      'DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])',
    ]) {
      await dataSource.query(sql, [[ownerId, otherOwnerId]]);
    }
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [
        [ownerId, otherOwnerId],
      ]);
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [[ownerId, otherOwnerId]]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('writes the whole Gmail page and leaves the deleted person off the messages that named them', async () => {
    deleteAfterLookup(bobId);

    await syncGmail([
      gmailMessage('g-1', 'From Bob', { From: `Bob <${BOB}>`, To: ownerEmail, 'Delivered-To': ownerEmail }),
      gmailMessage('g-2', 'From Carol, Bob copied', {
        From: `Carol <${CAROL}>`,
        To: ownerEmail,
        Cc: `Bob <${BOB}>`,
        'Delivered-To': ownerEmail,
      }),
      gmailMessage('g-3', 'To Carol', { From: ownerEmail, To: `Carol <${CAROL}>` }, ['SENT']),
    ]);

    const messages = await stored();

    expect([...messages.keys()].sort()).toEqual(['From Bob', 'From Carol, Bob copied', 'To Carol']);

    // Bob's own message is kept with no sender and still names him by address.
    expect(messages.get('From Bob')).toMatchObject({
      direction: 'inbound',
      from_entity_id: null,
      to_entity_ids: [selfId],
    });
    expect(messages.get('From Bob')!.participants_metadata.from.map(({ email }) => email)).toEqual([BOB]);

    // Everyone else on the page stays linked.
    expect(messages.get('From Carol, Bob copied')).toMatchObject({
      from_entity_id: carolId,
      to_entity_ids: [selfId],
    });
    expect(messages.get('To Carol')).toMatchObject({
      direction: 'outbound',
      from_entity_id: selfId,
      to_entity_ids: [carolId],
    });

    // The delete stands. The other account's Bob was never taken in his place.
    expect(await ownersPeopleAt(BOB)).toEqual([]);
    for (const message of messages.values()) {
      expect([message.from_entity_id, ...message.to_entity_ids]).not.toContain(otherBobId);
      expect([message.from_entity_id, ...message.to_entity_ids]).not.toContain(bobId);
    }

    // Bob gets no edge from the page either, as sender or as cc. Carol's mail to
    // the owner and the owner's mail to her are both there.
    expect(await edges()).toEqual(
      [`${carolId} > ${selfId} EMAILED`, `${selfId} > ${carolId} EMAILED`].sort(),
    );
  });

  it('writes the whole Outlook page and leaves the deleted person off the messages that named them', async () => {
    deleteAfterLookup(bobId);

    await syncOutlook([
      outlookMessage('o-1', 'From Bob', BOB, [ownerEmail]),
      outlookMessage('o-2', 'From Carol, Bob copied', CAROL, [ownerEmail], [BOB]),
      outlookMessage('o-3', 'From Carol', CAROL, [ownerEmail]),
    ]);

    const messages = await stored();

    expect([...messages.keys()].sort()).toEqual(['From Bob', 'From Carol', 'From Carol, Bob copied']);
    expect(messages.get('From Bob')).toMatchObject({ from_entity_id: null, to_entity_ids: [selfId] });
    expect(messages.get('From Bob')!.participants_metadata.from.map(({ email }) => email)).toEqual([BOB]);
    expect(messages.get('From Carol, Bob copied')).toMatchObject({
      from_entity_id: carolId,
      to_entity_ids: [selfId],
    });
    expect(messages.get('From Carol')).toMatchObject({ from_entity_id: carolId, to_entity_ids: [selfId] });

    expect(await ownersPeopleAt(BOB)).toEqual([]);
    for (const message of messages.values()) {
      expect([message.from_entity_id, ...message.to_entity_ids]).not.toContain(otherBobId);
    }

    expect(await edges()).toEqual([`${carolId} > ${selfId} EMAILED`]);
  });

  it('writes the page again when the person is deleted just as the write starts', async () => {
    const createManyDetailed = communications.createManyDetailed.bind(communications);
    const write = jest
      .spyOn(communications, 'createManyDetailed')
      .mockImplementationOnce(async (context, rows, options) => {
        // The delete lands after every lookup the transform made and before the
        // write's own check of the senders and recipients.
        expect(await people.remove(owner, carolId)).toBe(true);

        return await createManyDetailed(context, rows, options);
      });

    await syncGmail([
      gmailMessage('g-4', 'From Carol', {
        From: `Carol <${CAROL}>`,
        To: ownerEmail,
        'Delivered-To': ownerEmail,
      }),
      gmailMessage('g-5', 'From Bob', { From: `Bob <${BOB}>`, To: ownerEmail, 'Delivered-To': ownerEmail }),
    ]);

    const messages = await stored();

    expect(write).toHaveBeenCalledTimes(2);
    expect(messages.get('From Carol')).toMatchObject({ from_entity_id: null, to_entity_ids: [selfId] });
    expect(messages.get('From Bob')).toMatchObject({ from_entity_id: bobId, to_entity_ids: [selfId] });
    expect(await ownersPeopleAt(CAROL)).toEqual([]);
  });
});
