import { BadRequestException } from '@nestjs/common';

import type { UserServiceContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import type { EntityIdentifierService, NodeService, RelationshipService } from '@ci/domains/graph';
import type { Person, PersonService } from '@ci/domains/memory';
import type { UserService } from '@ci/domains/user';

import { PromoteService } from '../PromoteService';

const CONTEXT = { userId: 'user-1' } as UserServiceContext;
const USER_NODE = { entityId: 'user-1-entity' };
const USER = { id: 'user-1', email: 'me@example.com', entityId: 'user-1-entity' };

function makePerson(overrides: Partial<Person> = {}): Person {
  return {
    id: 'person-generated',
    name: 'Someone',
    email: null,
    properties: {},
    ...overrides,
  } as unknown as Person;
}

function buildService(
  overrides: {
    personService?: Partial<PersonService>;
    userService?: Partial<UserService>;
    nodeService?: Partial<NodeService>;
    entityIdentifierService?: Partial<EntityIdentifierService>;
  } = {},
) {
  let createCounter = 0;
  const personService = {
    findById: jest.fn().mockResolvedValue(makePerson({ id: USER_NODE.entityId })),
    findByEmails: jest.fn().mockResolvedValue([]),
    findByIds: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation(async (_ctx, dto) => {
      createCounter += 1;

      // The service mints a uuid per new person; the double names them in
      // creation order so the assertions can tell them apart.
      return makePerson({
        id: `created-${createCounter}`,
        name: dto.name,
        email: dto.properties?.email ?? null,
        properties: dto.properties,
      });
    }),
    ...overrides.personService,
  } as unknown as PersonService;

  const userService = {
    findById: jest.fn().mockResolvedValue(USER),
    ...overrides.userService,
  } as unknown as UserService;

  const nodeService = {
    findNodeByUserId: jest.fn().mockResolvedValue(USER_NODE),
    ...overrides.nodeService,
  } as unknown as NodeService;

  const relationshipService = {
    createMany: jest.fn(async () => []),
  } as unknown as RelationshipService;

  // Nobody was forgotten, unless a test says so.
  const entityIdentifierService = {
    findForgottenIdentifiers: jest.fn().mockResolvedValue(new Set()),
    findEntityIdsByIdentifiers: jest.fn().mockResolvedValue(new Map()),
    ...overrides.entityIdentifierService,
  } as unknown as EntityIdentifierService;
  const logger = { setContext() {}, log() {}, warn() {}, error() {} } as unknown as LoggerService;

  const service = new PromoteService(
    personService,
    userService,
    nodeService,
    relationshipService,
    entityIdentifierService,
    logger,
  );

  return { service, personService, userService, nodeService, relationshipService, entityIdentifierService };
}

describe('PromoteService.upsertPeopleFromParticipants', () => {
  it("resolves the caller's own Person node by email match instead of creating a duplicate", async () => {
    const { service, personService } = buildService();

    const { entities, relationships } = await service.upsertPeopleFromParticipants(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      participants: [{ email: 'ME@Example.com', name: 'Me Myself' }],
    });

    expect(entities[0].id).toBe(USER_NODE.entityId);
    expect(relationships[0]).toBeNull();
    expect(personService.create).not.toHaveBeenCalled();
    // The owner's address is never looked up among contacts.
    expect(personService.findByEmails).toHaveBeenCalledWith(CONTEXT, []);
  });

  it('reuses an existing Person found by email instead of creating a new one', async () => {
    const existing = makePerson({
      id: 'existing-person',
      name: 'Alice Existing',
      email: 'alice@example.com',
    });
    const { service, personService } = buildService({
      personService: { findByEmails: jest.fn().mockResolvedValue([existing]) },
    });

    const { entities } = await service.upsertPeopleFromParticipants(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      participants: [{ email: 'Alice@Example.com', name: 'Alice' }],
    });

    expect(entities[0].id).toBe('existing-person');
    expect(personService.findByEmails).toHaveBeenCalledWith(CONTEXT, ['alice@example.com']);
    expect(personService.create).not.toHaveBeenCalled();
  });

  it('creates a new Person with a name split into first/last and source-stamped properties', async () => {
    const { service, personService } = buildService();

    await service.upsertPeopleFromParticipants(CONTEXT, {
      connectionId: 'conn-42',
      source: 'calendar',
      participants: [{ email: 'bob.jones@example.com', name: 'Bob Jones' }],
    });

    expect(personService.create).toHaveBeenCalledWith(
      CONTEXT,
      expect.objectContaining({
        name: 'Bob Jones',
        properties: expect.objectContaining({
          email: 'bob.jones@example.com',
          first_name: 'Bob',
          last_name: 'Jones',
          contact_type: 'calendar',
          owner_user_id: 'user-1',
          connection_id: 'conn-42',
        }),
      }),
    );
  });

  it('uses the full name as first_name and null last_name for a single-word name', async () => {
    const { service, personService } = buildService();

    await service.upsertPeopleFromParticipants(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      participants: [{ email: 'cher@example.com', name: 'Cher' }],
    });

    expect(personService.create).toHaveBeenCalledWith(
      CONTEXT,
      expect.objectContaining({
        properties: expect.objectContaining({ first_name: 'Cher', last_name: null }),
      }),
    );
  });

  /**
   * Regression coverage for a real dedup bug: two participants whose raw
   * email differed only by case — or the exact same raw email appearing twice
   * — used to miss the in-request cache and race their own
   * search-then-create, producing duplicate Person rows for one address in a
   * single call. Addresses are resolved once per page now, by lower-cased
   * key, so the second occurrence can only ever see the first's result.
   */
  it('dedupes participants that share an email but differ in case', async () => {
    const { service, personService } = buildService();

    const { entities } = await service.upsertPeopleFromParticipants(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      participants: [
        { email: 'Dana@Example.com', name: 'Dana One' },
        { email: 'dana@example.com', name: 'Dana Two' },
      ],
    });

    expect(personService.create).toHaveBeenCalledTimes(1);
    // The first participant to carry the address names it.
    expect(personService.create).toHaveBeenCalledWith(CONTEXT, expect.objectContaining({ name: 'Dana One' }));
    expect(entities[0].id).toBe(entities[1].id);
  });

  it('dedupes the exact same participant email appearing twice in one call', async () => {
    const { service, personService } = buildService();

    const { entities } = await service.upsertPeopleFromParticipants(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      participants: [
        { email: 'repeat@example.com', name: 'Repeat Person' },
        { email: 'repeat@example.com', name: 'Repeat Person' },
      ],
    });

    expect(personService.create).toHaveBeenCalledTimes(1);
    expect(entities[0].id).toBe(entities[1].id);
  });

  it('creates distinct people for distinct emails and keeps entities/relationships aligned by index', async () => {
    const { service } = buildService();

    const { entities, relationships } = await service.upsertPeopleFromParticipants(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      participants: [
        { email: 'ME@Example.com', name: 'Me' },
        { email: 'other@example.com', name: 'Other Person' },
      ],
    });

    expect(entities).toHaveLength(2);
    expect(entities[0].id).toBe(USER_NODE.entityId);
    expect(entities[1].id).not.toBe(USER_NODE.entityId);
    // relationships mirrors entities index-for-index, nulling out only the user.
    expect(relationships[0]).toBeNull();
    expect(relationships[1]).toEqual(entities[1]);
  });

  it("throws when the caller's own graph node cannot be resolved", async () => {
    const { service } = buildService({
      personService: { findById: jest.fn().mockResolvedValue(null) },
    });

    await expect(
      service.upsertPeopleFromParticipants(CONTEXT, {
        connectionId: 'conn-1',
        source: 'email',
        participants: [{ email: 'me@example.com', name: 'Me' }],
      }),
    ).rejects.toThrow('User graph node could not be obtained');
  });
});

describe('PromoteService.promoteParticipantGroups', () => {
  const alice = makePerson({ id: 'alice-id', name: 'Alice', email: 'alice@example.com' });

  it('resolves every group of a page with one owner lookup, one email lookup and one edge write', async () => {
    const { service, personService, userService, nodeService, relationshipService } = buildService({
      personService: { findByEmails: jest.fn().mockResolvedValue([alice]) },
    });

    const ids = await service.promoteParticipantGroups(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      groups: [
        // Message 1: from Alice, to me.
        {
          participants: [{ email: 'alice@example.com', name: 'Alice' }],
          relationshipType: 'RECEIVED_EMAIL_FROM',
        },
        { participants: [{ email: 'me@example.com', name: 'Me' }], relationshipType: 'EMAILED' },
        // Message 2: from me, to Alice and a newcomer.
        { participants: [{ email: 'me@example.com', name: 'Me' }], relationshipType: 'EMAILED' },
        {
          participants: [
            { email: 'Alice@example.com', name: 'Alice' },
            { email: 'new@example.com', name: 'New Person' },
          ],
          relationshipType: 'EMAILED',
        },
      ],
    });

    // Ids come back per group, aligned with each group's participants.
    expect(ids).toEqual([
      ['alice-id'],
      [USER_NODE.entityId],
      [USER_NODE.entityId],
      ['alice-id', 'created-1'],
    ]);

    expect(userService.findById).toHaveBeenCalledTimes(1);
    expect(nodeService.findNodeByUserId).toHaveBeenCalledTimes(1);
    expect(personService.findByEmails).toHaveBeenCalledTimes(1);
    expect(personService.findByEmails).toHaveBeenCalledWith(CONTEXT, [
      'alice@example.com',
      'new@example.com',
    ]);
    expect(personService.create).toHaveBeenCalledTimes(1);

    // One write for the page's edges, never one to the owner themselves.
    expect(relationshipService.createMany).toHaveBeenCalledTimes(1);
    const [, edges] = (relationshipService.createMany as jest.Mock).mock.calls[0];
    expect(edges.map((edge: { toNodeId: string; type: string }) => [edge.toNodeId, edge.type])).toEqual([
      ['alice-id', 'RECEIVED_EMAIL_FROM'],
      ['alice-id', 'EMAILED'],
      ['created-1', 'EMAILED'],
    ]);
    expect(edges[0]).toEqual(
      expect.objectContaining({
        fromNodeId: USER_NODE.entityId,
        fromNodeType: 'person',
        toNodeType: 'person',
        properties: expect.objectContaining({ source: 'email', connection_id: 'conn-1' }),
      }),
    );
  });

  describe('and a participant the owner asked Memory to forget', () => {
    const forgottenAlex = {
      findForgottenIdentifiers: jest.fn(async () => new Set(['email:alex@example.com'])),
    };
    const page = {
      connectionId: 'conn-1',
      source: 'email' as const,
      groups: [
        {
          participants: [{ email: 'Alex@Example.com', name: 'Alex' }],
          relationshipType: 'RECEIVED_EMAIL_FROM' as const,
        },
        {
          participants: [
            { email: 'alex@example.com', name: 'Alex' },
            { email: 'new@example.com', name: 'New Person' },
          ],
          relationshipType: 'EMAILED' as const,
        },
      ],
    };

    it('leaves them out of every group, and creates and links the others as before', async () => {
      const { service, personService, relationshipService } = buildService({
        entityIdentifierService: forgottenAlex,
      });

      expect(await service.promoteParticipantGroups(CONTEXT, page)).toEqual([[], ['created-1']]);
      expect(personService.create).toHaveBeenCalledTimes(1);
      expect(personService.create).toHaveBeenCalledWith(
        CONTEXT,
        expect.objectContaining({ properties: expect.objectContaining({ email: 'new@example.com' }) }),
      );

      const [, edges] = (relationshipService.createMany as jest.Mock).mock.calls[0];
      expect(edges.map((edge: { toNodeId: string }) => edge.toNodeId)).toEqual(['created-1']);
    });

    it('links the person who has the address now, when the owner added them again', async () => {
      const { service, personService } = buildService({
        personService: {
          findByIds: jest.fn(async (_ctx: unknown, ids: string[]) => ids.map((id) => makePerson({ id }))),
        },
        entityIdentifierService: {
          ...forgottenAlex,
          findEntityIdsByIdentifiers: jest.fn(
            async () => new Map([['email:alex@example.com', 'alex-again']]),
          ),
        },
      });

      expect(await service.promoteParticipantGroups(CONTEXT, page)).toEqual([
        ['alex-again'],
        ['alex-again', 'created-1'],
      ]);
      expect(personService.create).toHaveBeenCalledTimes(1);
    });

    it('asks about the addresses nobody has, once for the whole page', async () => {
      const { service, entityIdentifierService } = buildService({
        personService: { findByEmails: jest.fn().mockResolvedValue([alice]) },
      });

      await service.promoteParticipantGroups(CONTEXT, {
        ...page,
        groups: [
          ...page.groups,
          {
            participants: [
              { email: 'alice@example.com', name: 'Alice' },
              { email: 'me@example.com', name: 'Me' },
            ],
            relationshipType: 'EMAILED',
          },
        ],
      });

      expect(entityIdentifierService.findForgottenIdentifiers).toHaveBeenCalledTimes(1);
      expect(entityIdentifierService.findForgottenIdentifiers).toHaveBeenCalledWith('user-1', [
        { kind: 'email', valueNormalized: 'alex@example.com' },
        { kind: 'email', valueNormalized: 'new@example.com' },
      ]);
    });
  });

  it('does nothing for a page with no participants at all', async () => {
    const { service, userService, relationshipService } = buildService();

    const ids = await service.promoteParticipantGroups(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      groups: [
        { participants: [], relationshipType: 'EMAILED' },
        { participants: [], relationshipType: 'EMAILED' },
      ],
    });

    expect(ids).toEqual([[], []]);
    expect(userService.findById).not.toHaveBeenCalled();
    expect(relationshipService.createMany).not.toHaveBeenCalled();
  });

  it('still returns the ids when the edge write fails — the message is written against them', async () => {
    const { service, relationshipService } = buildService();
    (relationshipService.createMany as jest.Mock).mockRejectedValueOnce(new Error('edge write failed'));

    const ids = await service.promoteParticipantGroups(CONTEXT, {
      connectionId: 'conn-1',
      source: 'email',
      groups: [{ participants: [{ email: 'new@example.com', name: 'New' }], relationshipType: 'EMAILED' }],
    });

    expect(ids).toEqual([['created-1']]);
  });
});

describe('PromoteService.processParticipants', () => {
  it('is promoteParticipantGroups for one group', async () => {
    const { service, personService } = buildService();

    const ids = await service.processParticipants(
      [{ email: 'new@example.com', name: 'New' }],
      'user-1',
      'conn-1',
      'calendar',
      'MET_WITH',
      new Date('2026-01-01T00:00:00Z'),
    );

    expect(ids).toEqual(['created-1']);
    expect(personService.create).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      expect.objectContaining({ properties: expect.objectContaining({ contact_type: 'calendar' }) }),
    );
  });
});

describe('PromoteService.writeWithPeopleStillThere', () => {
  /** A double for `findByIds` that answers with the owner's people in `present` and null for the rest. */
  const findByIds = (...answers: Array<ReadonlySet<string>>) => {
    const ask = jest.fn();

    for (const present of answers) {
      ask.mockImplementationOnce(async (_ctx: unknown, ids: string[]) =>
        ids.map((id) => (present.has(id) ? makePerson({ id, userId: CONTEXT.userId }) : null)),
      );
    }

    return ask;
  };

  /** The write's answer for a link to a row that is gone. */
  const refused = () =>
    new BadRequestException(
      'from_entity_id x is not a row of ci.entities in this account, so the message was refused.',
    );

  const page = [
    { subject: 'From Bob', from_entity_id: 'bob', to_entity_ids: [USER_NODE.entityId, 'carol'] },
    { subject: 'From Carol', from_entity_id: 'carol', to_entity_ids: ['bob', USER_NODE.entityId] },
  ];
  const everyone = new Set(['bob', 'carol', USER_NODE.entityId]);

  it('asks once for the people the page links to and writes it as it is when they are all there', async () => {
    const ask = findByIds(everyone);
    const { service } = buildService({ personService: { findByIds: ask } });
    const write = jest.fn(async (messages: typeof page) => messages.length);

    await expect(service.writeWithPeopleStillThere(CONTEXT, page, write)).resolves.toBe(2);

    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(CONTEXT, ['bob', USER_NODE.entityId, 'carol']);
    expect(write).toHaveBeenCalledWith(page);
  });

  it('leaves a deleted person off as sender and as recipient and keeps everyone else', async () => {
    const { service } = buildService({
      personService: { findByIds: findByIds(new Set(['carol', USER_NODE.entityId])) },
    });
    const write = jest.fn(async (messages: typeof page) => messages);

    await service.writeWithPeopleStillThere(CONTEXT, page, write);

    expect(write.mock.calls[0][0]).toEqual([
      { subject: 'From Bob', from_entity_id: undefined, to_entity_ids: [USER_NODE.entityId, 'carol'] },
      { subject: 'From Carol', from_entity_id: 'carol', to_entity_ids: [USER_NODE.entityId] },
    ]);
  });

  it("does not take another account's row for one of the owner's people", async () => {
    const ask = jest.fn(async (_ctx: unknown, ids: string[]) =>
      ids.map((id) => makePerson({ id, userId: id === 'bob' ? 'user-2' : CONTEXT.userId })),
    );
    const { service } = buildService({ personService: { findByIds: ask } });
    const write = jest.fn(async (messages: typeof page) => messages);

    await service.writeWithPeopleStillThere(CONTEXT, page, write);

    expect(
      write.mock.calls[0][0].flatMap((message) => [message.from_entity_id, ...message.to_entity_ids]),
    ).not.toContain('bob');
  });

  it('writes the page again when somebody on it is deleted between the check and the write', async () => {
    const ask = findByIds(everyone, new Set(['bob', USER_NODE.entityId]));
    const { service } = buildService({ personService: { findByIds: ask } });
    const write = jest.fn(async (messages: typeof page) => messages).mockRejectedValueOnce(refused());

    await service.writeWithPeopleStillThere(CONTEXT, page, write);

    expect(ask).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][0]).toEqual([
      { subject: 'From Bob', from_entity_id: 'bob', to_entity_ids: [USER_NODE.entityId] },
      { subject: 'From Carol', from_entity_id: undefined, to_entity_ids: ['bob', USER_NODE.entityId] },
    ]);
  });

  it('lets a refusal out when nobody on the page has gone since', async () => {
    const ask = findByIds(everyone, everyone);
    const { service } = buildService({ personService: { findByIds: ask } });
    const error = refused();
    const write = jest.fn(async () => {
      throw error;
    });

    await expect(service.writeWithPeopleStillThere(CONTEXT, page, write)).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('lets any other error out without asking again', async () => {
    const ask = findByIds(everyone);
    const { service } = buildService({ personService: { findByIds: ask } });
    const error = new Error('Connection terminated unexpectedly');

    await expect(
      service.writeWithPeopleStillThere(CONTEXT, page, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('gives up after three writes when people keep being deleted under the page', async () => {
    const ask = findByIds(everyone, new Set(['bob', 'carol']), new Set(['bob']));
    const { service } = buildService({ personService: { findByIds: ask } });
    const write = jest.fn(async () => {
      throw refused();
    });

    await expect(service.writeWithPeopleStillThere(CONTEXT, page, write)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('does not ask about a page that links to nobody', async () => {
    const ask = jest.fn();
    const { service } = buildService({ personService: { findByIds: ask } });
    const unlinked = [{ subject: 'No one resolved', to_entity_ids: [] }];
    const write = jest.fn(async (messages: typeof unlinked) => messages);

    await service.writeWithPeopleStillThere(CONTEXT, unlinked, write);

    expect(ask).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith([
      { subject: 'No one resolved', from_entity_id: undefined, to_entity_ids: [] },
    ]);
  });
});
