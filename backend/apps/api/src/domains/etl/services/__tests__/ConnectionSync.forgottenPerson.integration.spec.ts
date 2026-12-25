import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import type { HbpeNotifyService } from '@ci/common/hbpe';
import { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import { GeocodeService } from '@ci/domains/geocode';
import {
  EntityIdentifierEntity,
  EntityIdentifierService,
  NodeService,
  RelationshipEntity,
  RelationshipService,
} from '@ci/domains/graph';
import {
  BaseEntity,
  CalendarEventService,
  CommunicationBaseEntity,
  CommunicationEntity,
  CommunicationService,
  EventBaseEntity,
  EventEntity,
  GraphDeltaWriter,
  PersonEntity,
  PersonService,
} from '@ci/domains/memory';
import { TagService } from '@ci/domains/search-next';
import { UserEntity, UserService } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { GmailTransformService } from '../Google/transform/TransformGmail';
import { GoogleCalendarTransformService } from '../Google/transform/TransformGoogleCalendar';
import { GoogleContactsTransformService } from '../Google/transform/TransformGoogleContacts';
import { MailAttachmentService } from '../MailAttachmentService';
import { OutlookCalendarTransformService } from '../Microsoft/transform/TransformOutlookCalendar';
import { OutlookMailTransformService } from '../Microsoft/transform/TransformOutlookMail';
import { PromoteService } from '../PromoteService';
import { SignalContactsTransformService } from '../Signal/transform/TransformContacts';
import { SteamFriendsTransformService } from '../Steam/transform/TransformFriends';

/**
 * A person the owner asked `memory.forget` to erase, and the next sync that names them, in Postgres.
 *
 * A connected account creates a Person for every address it has not seen. Forgetting somebody deletes their
 * row, so their address is one it has not seen again, and the next message or meeting that names them used to
 * bring them back. Two things have to hold for it not to: the forget records the address of a person a sync
 * created, whose address is only on their own row and not in `ci.entity_identifiers`, and the sync asks for
 * the recorded addresses before it creates anybody.
 *
 * So each case here lets a sync create the person, runs the real purge, and syncs again. The transforms,
 * PromoteService, PersonService, EntityIdentifierService and the message, event and edge writes are the real
 * ones. The owner's user and graph node lookups, tags, attachments and geocoding are doubles: none of them
 * decides who is created.
 *
 * Opt-in like its neighbours: set MEMORY_TEST_DATABASE_URL to a migrated database of your own or run it under
 * `make test-db`.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[etl/ConnectionSync.forgottenPerson.integration] SKIPPED - ${availability.reason}`);
}

jest.setTimeout(120_000);

const ALEX = 'alex@example.invalid';
const ALEX_AT_WORK = 'a.doe@work.example.invalid';
const CAROL = 'carol@example.invalid';
const DANA = 'dana@example.invalid';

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

describeWithDb(`A forgotten person and the next connection sync (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let people: PersonService;
  let identifiers: EntityIdentifierService;
  let gmail: GmailTransformService;
  let outlook: OutlookMailTransformService;
  let googleCalendar: GoogleCalendarTransformService;
  let outlookCalendar: OutlookCalendarTransformService;
  let googleContacts: GoogleContactsTransformService;
  let signalContacts: SignalContactsTransformService;
  let steamFriends: SteamFriendsTransformService;

  const ownerId = uuidv7();
  const strangerId = uuidv7();
  const owner = { userId: ownerId } as UserServiceContext;
  const connectionId = uuidv7();
  /** Each account's own address and own Person. */
  const accounts = new Map([
    [ownerId, { email: '', selfId: uuidv7() }],
    [strangerId, { email: '', selfId: uuidv7() }],
  ]);
  const self = accounts.get(ownerId)!;

  // ── What the services send ────────────────────────────────────────────────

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
          // What tells received mail from sent mail: the server that delivered it stamps it.
          ...(labelIds.includes('INBOX') ? { 'Delivered-To': self.email } : {}),
          ...headers,
        }).map(([name, value]) => ({ name, value })),
        body: { data: Buffer.from(`${subject}, the body`).toString('base64url') },
      },
    };
  }

  const outlookPerson = (email: string, name = email.split('@')[0]) => ({
    emailAddress: { name, address: email },
  });

  function outlookMessage(id: string, subject: string, from: string, to: string[], cc: string[] = []) {
    return {
      id,
      subject,
      bodyPreview: `${subject}, the body`,
      body: { contentType: 'text', content: `${subject}, the body` },
      from: outlookPerson(from),
      sender: outlookPerson(from),
      toRecipients: to.map((email) => outlookPerson(email)),
      ccRecipients: cc.map((email) => outlookPerson(email)),
      receivedDateTime: '2026-08-18T17:00:00Z',
      sentDateTime: '2026-08-18T16:59:58Z',
      internetMessageId: `<${id}@outlook.example.invalid>`,
      conversationId: 'conversation-1',
    };
  }

  function googleEvent(
    id: string,
    summary: string,
    attendees: Array<{ email: string; organizer?: boolean }>,
  ) {
    return {
      kind: 'calendar#event',
      id,
      iCalUID: `${id}@google.example.invalid`,
      status: 'confirmed',
      summary,
      start: { dateTime: '2026-09-23T12:00:00-07:00' },
      end: { dateTime: '2026-09-23T13:00:00-07:00' },
      attendees: attendees.map((attendee) => ({ responseStatus: 'accepted', ...attendee })),
    };
  }

  function outlookEvent(id: string, subject: string, organizer: string, attendees: string[]) {
    return {
      id,
      iCalUId: `${id}-uid`,
      subject,
      start: { dateTime: '2026-09-23T19:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-09-23T20:00:00.0000000', timeZone: 'UTC' },
      organizer: outlookPerson(organizer),
      attendees: attendees.map((email) => ({ ...outlookPerson(email), status: { response: 'accepted' } })),
      isAllDay: false,
      isCancelled: false,
    };
  }

  const card = (displayName: string, emails: string[], phones: string[] = []) => ({
    resourceName: `people/${displayName}`,
    names: [{ displayName }],
    emailAddresses: emails.map((value) => ({ value, type: 'home' })),
    phoneNumbers: phones.map((value) => ({ value, type: 'mobile' })),
  });

  const steamFriend = (steamid: string, personaname: string) => ({
    steamid,
    personaname,
    profileurl: `https://steamcommunity.com/profiles/${steamid}`,
    avatar: '',
    avatarmedium: '',
    avatarfull: '',
    friend_since: 1_700_000_000,
  });

  const job = (data: Record<string, unknown>, userId = ownerId) => ({
    connection: { id: connectionId } as never,
    syncJob: { id: uuidv7(), userId, connectionId, data } as never,
  });
  const syncGmail = (messages: unknown[], userId?: string) => gmail.transformGmail(job({ messages }, userId));
  const syncOutlook = (messages: unknown[]) => outlook.transformOutlookMail(job({ messages }));
  const syncGoogleCalendar = (items: unknown[]) => googleCalendar.transformGoogleCalendar(job({ items }));
  const syncOutlookCalendar = (events: unknown[]) =>
    outlookCalendar.transformOutlookCalendar(job({ calendars: [{ id: 'calendar-1', events }] }));
  const syncGoogleContacts = (contacts: unknown[]) =>
    googleContacts.transformGoogleContacts(job({ contacts }));
  const syncSignal = (contacts: unknown[]) => signalContacts.transform(job({ contacts }));
  const syncSteam = (friends: unknown[]) => steamFriends.transform(job({ friends }));

  // ── What is stored ────────────────────────────────────────────────────────

  /** The people of an account whose own row has this address, however it is spelled. */
  async function peopleAt(email: string, userId = ownerId): Promise<string[]> {
    const rows: Array<{ id: string }> = await dataSource.query(
      `SELECT entity_id::text AS id FROM ci.entities
        WHERE owner_user_id = $1 AND entity_type = 'Person'
          AND (lower(properties->>'email') = $2 OR lower((properties->'emails')::text) LIKE '%"' || $2 || '"%')
        ORDER BY entity_id`,
      [userId, email],
    );

    return rows.map((row) => row.id);
  }

  async function names(): Promise<string[]> {
    const rows: Array<{ name: string }> = await dataSource.query(
      `SELECT name FROM ci.entities
        WHERE owner_user_id = $1 AND entity_type = 'Person' AND entity_id <> $2
        ORDER BY name`,
      [ownerId, self.selfId],
    );

    return rows.map((row) => row.name);
  }

  async function messages(): Promise<Map<string, StoredMessage>> {
    const rows: StoredMessage[] = await dataSource.query(
      `SELECT subject, direction, from_entity_id::text AS from_entity_id,
              COALESCE(to_entity_ids::text[], '{}') AS to_entity_ids, participants_metadata
         FROM ci.communications
        WHERE user_id = $1`,
      [ownerId],
    );

    return new Map(rows.map((row) => [row.subject, row]));
  }

  async function eventTitles(): Promise<string[]> {
    const rows: Array<{ title: string }> = await dataSource.query(
      `SELECT n.name AS title FROM ci.events e JOIN ci.entities n ON n.entity_id = e.event_id
        WHERE e.user_id = $1 ORDER BY n.name`,
      [ownerId],
    );

    return rows.map((row) => row.title);
  }

  /** Everybody the owner's own Person has an edge with, each once. */
  async function linkedToOwner(): Promise<string[]> {
    const rows: Array<{ id: string }> = await dataSource.query(
      `SELECT DISTINCT CASE WHEN from_entity_id = $2 THEN to_entity_id ELSE from_entity_id END::text AS id
         FROM ci.relationships WHERE owner_user_id = $1`,
      [ownerId, self.selfId],
    );

    return rows.map((row) => row.id).sort();
  }

  /** The one person at this address, whom a sync just created. */
  async function theOneAt(email: string): Promise<string> {
    const ids = await peopleAt(email);

    expect(ids).toHaveLength(1);

    return ids[0];
  }

  /** The one person of this name, whom a sync just created. */
  async function theOneNamed(name: string): Promise<string> {
    const rows: Array<{ id: string }> = await dataSource.query(
      `SELECT entity_id::text AS id FROM ci.entities
        WHERE owner_user_id = $1 AND entity_type = 'Person' AND name = $2`,
      [ownerId, name],
    );

    expect(rows).toHaveLength(1);

    return rows[0].id;
  }

  const forget = (personId: string) => people.purge(owner, [personId]);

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
        EventBaseEntity,
        EventEntity,
        RelationshipEntity,
        EntityIdentifierEntity,
      ],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'etl/ConnectionSync.forgottenPerson');

    for (const [userId, account] of accounts) {
      await createSyntheticTestUser(
        (sql, params) => dataSource.query(sql, params),
        'ConnectionSync-forgottenPerson',
        userId,
      );
      [{ email: account.email }] = await dataSource.query('SELECT email FROM ci.users WHERE id = $1', [
        userId,
      ]);
    }

    const signalling = { send: jest.fn(async () => []) } as unknown as EventService;
    const deltas = new GraphDeltaWriter(dataSource, logger());
    const stub = {} as never;

    people = new PersonService(dataSource.getRepository(PersonEntity), logger(), signalling);
    identifiers = new EntityIdentifierService(dataSource.getRepository(EntityIdentifierEntity), logger());

    const module = await Test.createTestingModule({
      providers: [
        PromoteService,
        GmailTransformService,
        OutlookMailTransformService,
        GoogleCalendarTransformService,
        OutlookCalendarTransformService,
        GoogleContactsTransformService,
        SignalContactsTransformService,
        SteamFriendsTransformService,
        { provide: LoggerService, useFactory: logger },
        { provide: PersonService, useValue: people },
        { provide: EntityIdentifierService, useValue: identifiers },
        {
          provide: CommunicationService,
          useValue: new CommunicationService(
            dataSource.getRepository(CommunicationEntity),
            signalling,
            logger(),
            dataSource,
            deltas,
            { notifyCommunications: jest.fn(async () => undefined) } as unknown as HbpeNotifyService,
          ),
        },
        {
          provide: CalendarEventService,
          useValue: new CalendarEventService(
            dataSource.getRepository(EventEntity),
            dataSource.getRepository(EventBaseEntity),
            signalling,
            dataSource,
            deltas,
          ),
        },
        {
          provide: RelationshipService,
          useValue: new RelationshipService(
            dataSource.getRepository(RelationshipEntity),
            stub,
            stub,
            stub,
            stub,
            stub,
            stub,
            people,
            stub,
            stub,
            logger(),
          ),
        },
        {
          provide: UserService,
          useValue: { findById: async (_: unknown, id: string) => ({ id, email: accounts.get(id)!.email }) },
        },
        {
          provide: NodeService,
          useValue: {
            findNodeByUserId: async (_: unknown, id: string) => ({ entityId: accounts.get(id)!.selfId }),
          },
        },
        { provide: TagService, useValue: { tagEntities: jest.fn(async () => undefined) } },
        { provide: MailAttachmentService, useValue: { ingest: async () => ({ refs: [], failures: [] }) } },
        {
          provide: GeocodeService,
          useValue: { geocode: async () => ({ status: 'ZERO_RESULTS', point: null, confidence: null }) },
        },
      ],
    }).compile();

    gmail = module.get(GmailTransformService);
    outlook = module.get(OutlookMailTransformService);
    googleCalendar = module.get(GoogleCalendarTransformService);
    outlookCalendar = module.get(OutlookCalendarTransformService);
    googleContacts = module.get(GoogleContactsTransformService);
    signalContacts = module.get(SignalContactsTransformService);
    steamFriends = module.get(SteamFriendsTransformService);
  });

  beforeEach(async () => {
    const repo = dataSource.getRepository(PersonEntity);

    for (const [userId, account] of accounts) {
      await repo.save(
        repo.create({
          id: account.selfId,
          name: 'Me',
          userId,
          properties: { email: account.email.toLowerCase() },
        }),
      );
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();

    const users = [[ownerId, strangerId]];

    for (const sql of [
      'DELETE FROM ci.graph_deltas WHERE owner_user_id = ANY($1::uuid[])',
      'DELETE FROM ci.relationships WHERE owner_user_id = ANY($1::uuid[])',
      'DELETE FROM ci.record_sources WHERE user_id = ANY($1::uuid[])',
      'DELETE FROM ci.communications WHERE user_id = ANY($1::uuid[])',
      'DELETE FROM ci.events WHERE user_id = ANY($1::uuid[])',
      'DELETE FROM ci.entity_identifiers WHERE owner_user_id = ANY($1::uuid[])',
      'DELETE FROM ci.forgotten_identifiers WHERE owner_user_id = ANY($1::uuid[])',
      'DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])',
    ]) {
      await dataSource.query(sql, users);
    }
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [[ownerId, strangerId]]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  // ── Mail ──────────────────────────────────────────────────────────────────

  it('leaves a forgotten person out of the next Gmail page and keeps everyone and everything else on it', async () => {
    await syncGmail([
      gmailMessage('g-1', 'Before', { From: `Alex Doe <${ALEX}>`, To: self.email, Cc: `Carol <${CAROL}>` }),
    ]);

    const carol = await theOneAt(CAROL);

    await forget(await theOneAt(ALEX));

    await syncGmail([
      // The same address as before, in another spelling.
      gmailMessage('g-2', 'From Alex', {
        From: 'Alex Doe <Alex@Example.INVALID>',
        To: self.email,
        Cc: `Carol <${CAROL}>`,
      }),
      gmailMessage('g-3', 'From Carol', {
        From: `Carol <${CAROL}>`,
        To: `Alex Doe <${ALEX}>, ${self.email}`,
      }),
      gmailMessage(
        'g-4',
        'To Alex and Dana',
        { From: self.email, To: `Alex Doe <${ALEX}>, Dana <${DANA}>` },
        ['SENT'],
      ),
    ]);

    expect(await peopleAt(ALEX)).toEqual([]);
    expect(await names()).toEqual(['Carol', 'Dana']);

    const dana = await theOneAt(DANA);
    const stored = await messages();

    // Nothing is missing, the message from before the forget included.
    expect([...stored.keys()].sort()).toEqual(['Before', 'From Alex', 'From Carol', 'To Alex and Dana']);

    // Alex's own message is kept as received mail. It still shows the address and is linked to nobody for it.
    expect(stored.get('From Alex')).toMatchObject({
      direction: 'inbound',
      from_entity_id: null,
      to_entity_ids: [self.selfId, carol],
    });
    expect(
      stored.get('From Alex')!.participants_metadata.from.map(({ email }) => email.toLowerCase()),
    ).toEqual([ALEX]);

    // The others on a message with Alex are linked as they always were.
    expect(stored.get('From Carol')).toMatchObject({ from_entity_id: carol, to_entity_ids: [self.selfId] });
    expect(stored.get('To Alex and Dana')).toMatchObject({
      direction: 'outbound',
      from_entity_id: self.selfId,
      to_entity_ids: [dana],
    });
    expect(await linkedToOwner()).toEqual([carol, dana].sort());
  });

  it('leaves a forgotten person out of the next Outlook page and keeps everyone else on it', async () => {
    await syncOutlook([outlookMessage('o-1', 'Before', ALEX, [self.email], [CAROL])]);

    const carol = await theOneAt(CAROL);

    await forget(await theOneAt(ALEX));

    await syncOutlook([
      outlookMessage('o-2', 'From Alex', 'Alex@Example.INVALID', [self.email], [CAROL]),
      outlookMessage('o-3', 'From Carol', CAROL, [self.email, ALEX]),
    ]);

    expect(await peopleAt(ALEX)).toEqual([]);

    const stored = await messages();

    expect([...stored.keys()].sort()).toEqual(['Before', 'From Alex', 'From Carol']);
    expect(stored.get('From Alex')).toMatchObject({
      direction: 'inbound',
      from_entity_id: null,
      to_entity_ids: [self.selfId, carol],
    });
    expect(stored.get('From Carol')).toMatchObject({ from_entity_id: carol, to_entity_ids: [self.selfId] });
    expect(await linkedToOwner()).toEqual([carol]);
  });

  // ── Calendars ─────────────────────────────────────────────────────────────

  it('leaves a forgotten person out of the next Google Calendar sync and keeps the event and the others', async () => {
    await syncGoogleCalendar([googleEvent('e1', 'Before', [{ email: ALEX }, { email: CAROL }])]);

    const carol = await theOneAt(CAROL);

    await forget(await theOneAt(ALEX));

    // The event from before is delivered again, and there are two new ones: one Alex attends, one Alex runs.
    await syncGoogleCalendar([
      googleEvent('e1', 'Before', [{ email: ALEX }, { email: CAROL }]),
      googleEvent('e2', 'With Alex', [{ email: ALEX }, { email: CAROL }]),
      googleEvent('e3', 'Alex invites', [{ email: ALEX, organizer: true }, { email: CAROL }]),
    ]);

    expect(await peopleAt(ALEX)).toEqual([]);
    expect(await eventTitles()).toEqual(['Alex invites', 'Before', 'With Alex']);
    expect(await linkedToOwner()).toEqual([carol]);
  });

  it('leaves a forgotten person out of the next Outlook Calendar sync and keeps the event and the others', async () => {
    await syncOutlookCalendar([outlookEvent('e1', 'Before', ALEX, [self.email, CAROL])]);

    const carol = await theOneAt(CAROL);

    await forget(await theOneAt(ALEX));

    await syncOutlookCalendar([
      outlookEvent('e1', 'Before', ALEX, [self.email, CAROL]),
      outlookEvent('e2', 'With Alex', CAROL, [self.email, ALEX]),
    ]);

    expect(await peopleAt(ALEX)).toEqual([]);
    expect(await eventTitles()).toEqual(['Before', 'With Alex']);
    expect(await linkedToOwner()).toEqual([carol]);
  });

  // ── Who counts as the same person ─────────────────────────────────────────

  it('leaves them out under every address their entry had, whichever service it came from', async () => {
    const { id } = await people.create(owner, {
      name: 'Alex Doe',
      properties: { email: ALEX, emails: [{ value: ALEX }, { value: 'A.Doe@Work.example.invalid' }] },
    });

    await forget(id);
    await syncGmail([gmailMessage('g-1', 'From work', { From: `Alex <${ALEX_AT_WORK}>`, To: self.email })]);

    expect(await names()).toEqual([]);
    expect((await messages()).get('From work')).toMatchObject({ from_entity_id: null });
  });

  it('leaves out a person whose address only the identifier index had', async () => {
    const { id } = await people.create(owner, { name: 'Alex Doe', properties: {} });

    await identifiers.upsertForEntity(ownerId, id, { emails: [ALEX] });
    await forget(id);
    await syncGmail([gmailMessage('g-1', 'From Alex', { From: `Alex Doe <${ALEX}>`, To: self.email })]);

    expect(await names()).toEqual([]);
  });

  it('links the mail to a person the owner added again by hand', async () => {
    await syncGmail([gmailMessage('g-1', 'Before', { From: `Alex Doe <${ALEX}>`, To: self.email })]);
    await forget(await theOneAt(ALEX));

    // As the People page adds somebody: a list on the row, and the address registered for them.
    const { id: again } = await people.create(owner, { name: 'Alex', properties: { emails: [ALEX] } });

    await identifiers.replaceForEntity(ownerId, again, ['email', 'phone'], [{ kind: 'email', value: ALEX }]);
    await syncGmail([gmailMessage('g-2', 'After', { From: `Alex Doe <${ALEX}>`, To: self.email })]);

    expect(await peopleAt(ALEX)).toEqual([again]);
    expect((await messages()).get('After')).toMatchObject({ from_entity_id: again });
    expect(await linkedToOwner()).toEqual([again]);
  });

  it('creates the person for another account, which never asked to forget them', async () => {
    await syncGmail([gmailMessage('g-1', 'Before', { From: `Alex Doe <${ALEX}>`, To: self.email })]);
    await forget(await theOneAt(ALEX));

    await syncGmail(
      [gmailMessage('g-2', 'To them', { From: `Alex Doe <${ALEX}>`, To: accounts.get(strangerId)!.email })],
      strangerId,
    );

    expect(await peopleAt(ALEX, strangerId)).toHaveLength(1);
    expect(await peopleAt(ALEX)).toEqual([]);
  });

  it('comes back once when the forget did not record the address, and stays away after the next one', async () => {
    await syncGmail([gmailMessage('g-1', 'Before', { From: `Alex Doe <${ALEX}>`, To: self.email })]);
    await forget(await theOneAt(ALEX));
    // What a forget before this recorded for a person a sync had created: nothing.
    await dataSource.query('DELETE FROM ci.forgotten_identifiers WHERE owner_user_id = $1', [ownerId]);

    await syncGmail([gmailMessage('g-2', 'Again', { From: `Alex Doe <${ALEX}>`, To: self.email })]);
    await forget(await theOneAt(ALEX));
    await syncGmail([gmailMessage('g-3', 'After', { From: `Alex Doe <${ALEX}>`, To: self.email })]);

    expect(await peopleAt(ALEX)).toEqual([]);
  });

  // ── Contacts and friends ──────────────────────────────────────────────────

  it('leaves a forgotten person out when Google sends all contacts again, and keeps the others', async () => {
    const alex = card('Alex Doe', [ALEX, ALEX_AT_WORK], ['+1 202 555 0142']);
    const carol = card('Carol', [CAROL], ['+1 202 555 0143']);

    await syncGoogleContacts([alex, carol]);
    await forget(await theOneNamed('Alex Doe'));

    const kept = await theOneNamed('Carol');

    // Alex's card is there once as it was, and once with a new address first. Dana is new.
    await syncGoogleContacts([
      card('Alex Doe', ['alex.new@example.invalid', 'A.Doe@Work.example.invalid']),
      alex,
      carol,
      card('Dana', [DANA]),
    ]);

    expect(await names()).toEqual(['Carol', 'Dana']);
    expect(await theOneNamed('Carol')).toBe(kept);
    expect(await linkedToOwner()).toEqual([kept, await theOneNamed('Dana')].sort());
  });

  it('leaves a contact out who was forgotten when only their mail was known', async () => {
    await syncGmail([gmailMessage('g-1', 'Before', { From: `Alex Doe <${ALEX}>`, To: self.email })]);
    await forget(await theOneAt(ALEX));
    await syncGoogleContacts([card('Alex Doe', [ALEX_AT_WORK, ALEX], ['+1 202 555 0142'])]);

    expect(await names()).toEqual([]);
  });

  it('knows a contact without an address by the number, and not by a number others share', async () => {
    const mobile = '+1 202 555 0142';
    const landline = '+1 202 555 0100';

    await syncGoogleContacts([card('Alex Doe', [], [mobile, landline])]);
    await forget(await theOneNamed('Alex Doe'));
    await syncGoogleContacts([
      card('Alex', [], ['(202) 555-0142']),
      // They live with Alex. One has an address of their own, the other a mobile of their own.
      card('Carol', [CAROL], [landline]),
      card('Dana', [], ['+1 202 555 0144', landline]),
    ]);

    expect(await names()).toEqual(['Carol', 'Dana']);
  });

  it('leaves a forgotten person out of the next Signal sync, by number or by account', async () => {
    const byNumber = { name: 'Alex', number: '+12025550142', uuid: '9b2c7f10-0000-4000-8000-0000000000aa' };
    const byAccount = { name: 'Bo', uuid: '9b2c7f10-0000-4000-8000-0000000000bb' };
    const carol = { name: 'Carol', number: '+12025550143' };

    await syncSignal([byNumber, byAccount, carol]);
    await forget(await theOneNamed('Alex'));
    await forget(await theOneNamed('Bo'));
    await syncSignal([
      byNumber,
      // Signal can stop showing a number, and the account stays the same.
      { ...byNumber, number: undefined },
      byAccount,
      carol,
      { name: 'Dana', number: '+12025550144' },
    ]);

    expect(await names()).toEqual(['Carol', 'Dana']);
  });

  it('leaves a forgotten person out of the next Steam sync', async () => {
    const alex = steamFriend('76561190000000001', 'alexd');
    const carol = steamFriend('76561190000000002', 'carol');

    await syncSteam([alex, carol]);
    await forget(await theOneNamed('alexd'));
    await syncSteam([alex, carol, steamFriend('76561190000000003', 'dana')]);

    expect(await names()).toEqual(['carol', 'dana']);
  });

  it.each([
    ['Google Contacts', () => syncGoogleContacts([card('Carol', [CAROL]), card('Alex', [ALEX])])],
    [
      'Signal',
      () =>
        syncSignal([
          { name: 'Carol', number: '+12025550143' },
          { name: 'Alex', number: '+12025550142' },
        ]),
    ],
    [
      'Steam',
      () => syncSteam([steamFriend('76561190000000002', 'Carol'), steamFriend('76561190000000001', 'Alex')]),
    ],
  ])('leaves out somebody who is forgotten while %s is syncing', async (_service, sync) => {
    await sync();

    const alex = await theOneNamed('Alex');
    const search = people.search.bind(people);
    let forgetting: Promise<unknown> | undefined;

    // The sync has begun, and the forget is through before it looks for anybody.
    jest.spyOn(people, 'search').mockImplementation(async (...args) => {
      await (forgetting ??= forget(alex));

      return search(...args);
    });
    await sync();

    expect(await names()).toEqual(['Carol']);
  });

  // ── What it costs ─────────────────────────────────────────────────────────

  it('asks for the forgotten addresses once for a whole page, and not at all when everyone is known', async () => {
    await syncGmail([gmailMessage('g-0', 'Before', { From: `Alex Doe <${ALEX}>`, To: self.email })]);
    await forget(await theOneAt(ALEX));

    const page = Array.from({ length: 40 }, (_, index) =>
      gmailMessage(`g-${index + 1}`, `Message ${index + 1}`, {
        From: `Person ${index} <person${index}@example.invalid>`,
        To: self.email,
        ...(index % 2 === 0 ? { Cc: `Alex Doe <${ALEX}>` } : {}),
      }),
    );
    const asked = jest.spyOn(identifiers, 'findForgottenIdentifiers');
    const holders = jest.spyOn(identifiers, 'findEntityIdsByIdentifiers');

    await syncGmail(page);

    expect(asked).toHaveBeenCalledTimes(1);
    expect(holders).toHaveBeenCalledTimes(1);
    expect(await peopleAt(ALEX)).toEqual([]);
    expect(await names()).toHaveLength(40);

    asked.mockClear();
    holders.mockClear();

    const query = jest.spyOn(dataSource.manager, 'query');

    await syncGmail([
      gmailMessage('g-100', 'Everyone known', {
        From: 'Person 1 <person1@example.invalid>',
        To: self.email,
        Cc: 'Person 2 <person2@example.invalid>',
      }),
    ]);

    expect(query.mock.calls.filter(([sql]) => /forgotten_identifiers|entity_identifiers/.test(sql))).toEqual(
      [],
    );
  });

  it('asks about the contacts who are not there yet, and about nobody when all of them are', async () => {
    const sync = async () => {
      await syncGoogleContacts([card('Carol', [CAROL]), card('Dana', [DANA])]);
      await syncSignal([
        { name: 'Ed', number: '+12025550145' },
        { name: 'Flo', number: '+12025550146' },
      ]);
      await syncSteam([steamFriend('76561190000000004', 'gus'), steamFriend('76561190000000005', 'hal')]);
    };

    const asked = jest.spyOn(identifiers, 'findForgottenIdentifiers');

    await sync();

    expect(await names()).toHaveLength(6);
    expect(asked).toHaveBeenCalledTimes(6);

    asked.mockClear();
    await sync();

    expect(await names()).toHaveLength(6);
    expect(asked).not.toHaveBeenCalled();
  });
});
