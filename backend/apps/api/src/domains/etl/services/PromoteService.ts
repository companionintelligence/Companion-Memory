import { BadRequestException, Injectable } from '@nestjs/common';
import { v7 as uuid7 } from 'uuid';

import { toServiceContext, type UserServiceContext, type ServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { normalizeEmail } from '@ci/common/normalizeIdentifier';
import {
  type CreateRelationshipDto,
  EntityIdentifierService,
  NodeService,
  RelationshipService,
} from '@ci/domains/graph';
import { type CreateCommunicationDto, Person, PersonService } from '@ci/domains/memory';
import { UserService } from '@ci/domains/user';

export interface ParticipantInfo {
  email: string;
  name: string;
  type?: string; // 'organizer', 'attendee', 'from', 'to', 'cc', 'bcc'
  responseStatus?: string;
}

export type ParticipantSource = 'calendar' | 'email' | 'drive';

export type ParticipantRelationship =
  'MET_WITH' | 'EMAILED' | 'RECEIVED_EMAIL_FROM' | 'ORGANIZED_EVENT_WITH' | 'EDITED_WITH';

/**
 * One set of participants that share a relationship to the owner: a message's
 * From line, its To line, a meeting's organizers. A transform hands over every
 * group of a whole sync page at once (see {@link PromoteService.promoteParticipantGroups}).
 */
export interface ParticipantGroup {
  participants: ParticipantInfo[];
  relationshipType: ParticipantRelationship;
  startDate?: Date;
  endDate?: Date;
}

/** A message's links to people: its sender and its recipients. */
export type PersonLinks = Pick<CreateCommunicationDto, 'from_entity_id' | 'to_entity_ids'>;

/**
 * How many times {@link PromoteService.writeWithPeopleStillThere} writes a page
 * whose people are deleted under it before the write's refusal is let out.
 */
const PAGE_WRITE_ATTEMPTS = 3;

/** The people a page of messages links to, each once. */
function linkedPeople(messages: readonly PersonLinks[]): string[] {
  const ids = new Set<string>();

  for (const { from_entity_id, to_entity_ids } of messages) {
    if (from_entity_id) {
      ids.add(from_entity_id);
    }

    for (const id of to_entity_ids ?? []) {
      ids.add(id);
    }
  }

  return [...ids];
}

/** `message` with only the links to people in `present`. A sender or recipient who is not there is left off. */
function linkedOnlyTo<M extends PersonLinks>(message: M, present: ReadonlySet<string>): M {
  const { from_entity_id, to_entity_ids } = message;

  return {
    ...message,
    from_entity_id: from_entity_id && present.has(from_entity_id) ? from_entity_id : undefined,
    to_entity_ids: to_entity_ids?.filter((id) => present.has(id)),
  };
}

@Injectable()
export class PromoteService {
  constructor(
    private readonly personService: PersonService,
    private readonly userService: UserService,
    private readonly nodeService: NodeService,
    private readonly relationshipService: RelationshipService,
    private readonly entityIdentifierService: EntityIdentifierService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(PromoteService.name);
  }

  /**
   * Resolve every participant of a sync page to a Person and link each one to
   * the owner, with a constant number of round trips for the whole page.
   *
   * Returns the Person ids per group, aligned with `groups` and, within a
   * group, in the order of its `participants` — so a transform can read a
   * message's From id and To ids straight back out. A participant the owner
   * asked `memory.forget` to erase has no id and is left out of the group, so
   * the message is written with everybody else on it and names that one by
   * address only.
   *
   * ## Why a page at a time
   *
   * The Gmail and Outlook transforms used to call {@link processParticipants}
   * four times per message (from / to / cc / bcc) while processing every
   * message of the page in parallel. Each call fetched the owner's user row and
   * graph node, searched `ci.entities` once per participant, created misses one
   * at a time, and wrote each edge with two endpoint SELECTs, a `save()` and a
   * catch-23505 read-back: fifteen to twenty-five round trips per message, and
   * two messages naming the same new contact in one page raced their searches
   * and minted that contact twice (nothing is unique on an email).
   *
   * This is one owner lookup, one `findByEmails` for the page's distinct
   * addresses, one question to the list of forgotten people when some address
   * is new, one `create` per address the appliance has never seen, and one
   * multi-row relationship insert. The within-page race is gone by
   * construction: an address is resolved once and the result shared.
   */
  async promoteParticipantGroups(
    context: UserServiceContext,
    {
      connectionId,
      source,
      groups,
    }: {
      connectionId: string;
      source: ParticipantSource;
      groups: ParticipantGroup[];
    },
  ): Promise<string[][]> {
    if (groups.every((group) => group.participants.length === 0)) {
      return groups.map(() => []);
    }

    const { user, userNode } = await this.getUserAndEntity(context, context.userId);
    const people = await this.resolvePeople(context, {
      connectionId,
      source,
      participants: groups.flatMap((group) => group.participants),
      user,
      userNode,
    });

    const edges: CreateRelationshipDto[] = [];
    const ids = groups.map((group) => {
      const entities = group.participants.flatMap(
        (participant) => people.get(participant.email.toLowerCase()) ?? [],
      );

      for (const entity of entities) {
        // The owner is a participant like any other for the id list, but
        // never an edge to themselves.
        if (entity.id === userNode.entityId) {
          continue;
        }

        edges.push({
          fromNodeId: userNode.entityId,
          fromNodeType: 'person',
          toNodeId: entity.id,
          toNodeType: 'person',
          type: group.relationshipType,
          startDate: group.startDate,
          endDate: group.endDate,
          properties: {
            source,
            connection_id: connectionId,
            participant_type: (entity.properties?.type as string) ?? null,
            last_interaction: new Date().toISOString(),
          },
        });
      }

      return entities.map((entity) => entity.id);
    });

    try {
      // An edge to a person deleted since resolvePeople found them is left out
      // by createMany itself, which takes only the owner's own rows as ends.
      await this.relationshipService.createMany(context, edges);
    } catch (err) {
      // As the per-row path did: the people are resolved and the message will
      // still be written against them; a failed edge is logged, not fatal.
      this.logger.error('Error creating relationships', {
        error: err instanceof Error ? err.message : 'Unknown error',
        userId: context.userId,
        edges: edges.length,
      });
    }

    return ids;
  }

  /**
   * Write a page of messages linked to the people {@link promoteParticipantGroups}
   * resolved for it, leaving out any of them that has been deleted since.
   *
   * The page's people are looked up, the new ones created and the edges written
   * before the page is. A person deleted in that time (from the People page or
   * by `memory.forget`) has no row by the time the write checks the messages'
   * senders and recipients, which it takes only from the owner's own rows
   * (`refuseForeignLinks`). That one link refused the whole page. The sync job
   * then records the error as its `transformError` and is not transformed
   * again. The next sync starts after the page, so every message on it was
   * lost.
   *
   * So the page's people are asked for once more just before the write, scoped
   * to the owner as the write's own check is. A link to anyone no longer there
   * is left off: a message whose sender was deleted is written with no sender,
   * a deleted recipient is left out and everyone else on the page stays linked.
   * The messages still name the person by address in `participants_metadata`.
   * Nobody is looked up by address or created again here, so the delete stands
   * and no other account's row can take the deleted person's place.
   *
   * A delete can still land between that question and the write's own check.
   * When the write is refused and somebody on the page has gone since, the page
   * is asked for again and written again, {@link PAGE_WRITE_ATTEMPTS} times at
   * most. Any other refusal is let out as it was, as is every other error.
   */
  async writeWithPeopleStillThere<M extends PersonLinks, R>(
    context: UserServiceContext,
    messages: M[],
    write: (messages: M[]) => Promise<R>,
  ): Promise<R> {
    let present = await this.peopleStillThere(context, messages);

    for (let attempt = 1; ; attempt += 1) {
      try {
        return await write(messages.map((message) => linkedOnlyTo(message, present)));
      } catch (error) {
        if (!(error instanceof BadRequestException) || attempt >= PAGE_WRITE_ATTEMPTS) {
          throw error;
        }

        const now = await this.peopleStillThere(context, messages);

        if ([...present].every((id) => now.has(id))) {
          throw error;
        }

        present = now;
      }
    }
  }

  /** The people `messages` link to that are still the owner's, with a log line for the ones that are not. */
  private async peopleStillThere(
    context: UserServiceContext,
    messages: readonly PersonLinks[],
  ): Promise<Set<string>> {
    const linked = linkedPeople(messages);

    if (linked.length === 0) {
      return new Set();
    }

    const present = new Set(
      (await this.personService.findByIds(context, linked))
        .filter((person): person is Person => person != null && person.userId === context.userId)
        .map((person) => person.id),
    );

    if (present.size < linked.length) {
      // The ids go in the line: a link to a row the owner never had (not a
      // delete) is left off the same way, and only the ids tell the two apart.
      this.logger.log('Left out links to people the owner no longer has', {
        userId: context.userId,
        people: linked.length - present.size,
        personIds: linked.filter((id) => !present.has(id)),
      });
    }

    return present;
  }

  /**
   * Transforms a list of participant data into a list of Person entity ids. The
   * entity ids will correspond either to previously created Person entities
   * retrieved by email address or new Person entities created from the provided
   * participant data.
   *
   * Note that the returned list of entities can contain the user's
   * corresponding Person entity. For the purposes of building relationships
   * this method will return the list of entity ids and a filtered list
   * excluding the user's Person entity.
   *
   * A participant the user asked `memory.forget` to erase is in neither list.
   *
   * @param context
   * @param participants
   */
  async upsertPeopleFromParticipants(
    context: UserServiceContext,
    {
      connectionId,
      source,
      participants,
    }: {
      connectionId: string;
      source: string;
      participants: ParticipantInfo[];
    },
  ) {
    const { user, userNode } = await this.getUserAndEntity(context, context.userId);
    const people = await this.resolvePeople(context, { connectionId, source, participants, user, userNode });

    const entities = participants.flatMap((participant) => people.get(participant.email.toLowerCase()) ?? []);
    const relationships = entities.map((entity) => (entity.id === userNode.entityId ? null : entity));

    return {
      entities,
      relationships,
    };
  }

  /**
   * One Person per distinct (lower-cased) address: the owner's own node for
   * their address, an existing Person for an address the appliance has seen,
   * a new one otherwise. The first participant to carry an address names it.
   *
   * An address whose person the owner asked `memory.forget` to erase is not in
   * the answer: the mail and the meetings that name them are still there, and
   * would bring them back with the next sync.
   */
  private async resolvePeople(
    context: UserServiceContext,
    {
      connectionId,
      source,
      participants,
      user,
      userNode,
    }: {
      connectionId: string;
      source: string;
      participants: ParticipantInfo[];
      user: NonNullable<Awaited<ReturnType<UserService['findById']>>>;
      userNode: NonNullable<Awaited<ReturnType<NodeService['findNodeByUserId']>>>;
    },
  ): Promise<Map<string, Person>> {
    const firstSighting = new Map<string, ParticipantInfo>();

    for (const participant of participants) {
      const email = participant.email.toLowerCase();

      if (!firstSighting.has(email)) {
        firstSighting.set(email, participant);
      }
    }

    const resolved = new Map<string, Person>();
    const ownerEmail = user.email.toLowerCase();

    if (firstSighting.has(ownerEmail)) {
      const self = await this.personService.findById(context, userNode.entityId);

      if (self == null) {
        throw new Error('User graph node could not be obtained');
      }

      resolved.set(ownerEmail, self);
    }

    const toLookUp = [...firstSighting.keys()].filter((email) => email !== ownerEmail);

    for (const person of await this.personService.findByEmails(context, toLookUp)) {
      const email = person.email?.toLowerCase();

      // Oldest row wins (findByEmails orders by id), as `search(...)[0]` did.
      if (email != null && firstSighting.has(email) && !resolved.has(email)) {
        resolved.set(email, person);
      }
    }

    const misses = toLookUp.filter((email) => !resolved.has(email));
    const forgotten = await this.findForgotten(context, misses);

    // Misses are created one at a time through create(), not createMany: the
    // single-row path emits PersonCreatedEvent, which is what indexes a new
    // contact for search. They are the rare case — a page of mail is mostly
    // addresses the appliance already knows.
    for (const email of misses) {
      const person = forgotten.has(email)
        ? forgotten.get(email)
        : await this.createPerson(context, firstSighting.get(email)!, email, connectionId, source);

      if (person != null) {
        resolved.set(email, person);
      }
    }

    return resolved;
  }

  /**
   * The addresses among `emails` whose person the owner asked `memory.forget`
   * to erase, each with whoever has the address now: a person the owner has
   * added again since, or null. Somebody who is there wins over the list, as in
   * `CommunicationParticipantLinkListener`. `findByEmails` does not see a person
   * added by hand: their address is in the identifier index and not in
   * `properties.email`.
   *
   * One query for the whole page, and none when it names nobody new. The index
   * is read only when the page names somebody who was forgotten.
   */
  private async findForgotten(
    context: UserServiceContext,
    emails: string[],
  ): Promise<Map<string, Person | null>> {
    const keyOf = (email: string) => ({
      kind: 'email' as const,
      valueNormalized: normalizeEmail(email) ?? email,
    });
    const listed = await this.entityIdentifierService.findForgottenIdentifiers(
      context.userId,
      emails.map(keyOf),
    );
    const forgotten = emails.filter((email) => listed.has(`email:${keyOf(email).valueNormalized}`));
    const holders = await this.entityIdentifierService.findEntityIdsByIdentifiers(
      context.userId,
      forgotten.map(keyOf),
    );
    const people = await this.personService.findByIds(context, [...new Set(holders.values())]);

    return new Map(
      forgotten.map((email) => {
        const holderId = holders.get(`email:${keyOf(email).valueNormalized}`);

        return [email, people.find((person) => person != null && person.id === holderId) ?? null];
      }),
    );
  }

  private async createPerson(
    context: UserServiceContext,
    participant: ParticipantInfo,
    email: string,
    connectionId: string,
    source: string,
  ): Promise<Person> {
    const id = uuid7();
    const [firstName, ...restName] = participant.name.trim().split(/\s+/).filter(Boolean);
    const lastName = restName.length > 0 ? restName.join(' ') : null;

    const properties: Record<string, unknown> = {
      email,
      first_name: firstName || participant.name,
      last_name: lastName,
      contact_type: source,
      owner_user_id: context.userId,
      connection_id: connectionId,
    };

    return this.personService.create(context, {
      id,
      name: participant.name,
      description: `Contact from ${source}`,
      properties,
    });
  }

  /**
   * One group of participants, resolved and linked. The calendar transforms
   * still call this per event; it is {@link promoteParticipantGroups} for a
   * single group, so it costs the page-level path's fixed round trips once.
   */
  async processParticipants(
    participants: ParticipantInfo[],
    userId: string,
    connectionId: string,
    source: ParticipantSource,
    relationshipType: ParticipantRelationship,
    startDate?: Date,
    endDate?: Date,
  ): Promise<string[]> {
    const [ids] = await this.promoteParticipantGroups(toServiceContext({ userId }), {
      connectionId,
      source,
      groups: [{ participants, relationshipType, startDate, endDate }],
    });

    return ids;
  }

  /**
   * Gets a user entity and their corresponding graph node entity. If either of
   * these don't exist an error will be thrown.
   */
  async getUserAndEntity(context: ServiceContext, userId: string) {
    const user = await this.userService.findById(context, userId);

    if (user == null) {
      throw new Error('User could not be obtained');
    }

    const userNode = await this.nodeService.findNodeByUserId(context, userId);

    // This is a degenerate case resulting from an unlikely race condition. When
    // a user signs up we will asynchronously create a graph node for them. If
    // this work hasn't processed we cannot build relationships to the current
    // user so we should fail the job and retry.
    if (userNode == null) {
      throw new Error('User graph node could not be obtained');
    }

    return {
      user,
      userNode,
    };
  }
}
