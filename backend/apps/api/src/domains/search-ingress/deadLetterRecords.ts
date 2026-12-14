import { AgentMemoryCreatedEvent } from '@ci/domains/agent/events';
import {
  BrowserActivityCreatedEvent,
  BrowserActivityUpdatedEvent,
} from '@ci/domains/browser-activity/events';
import {
  MessageCreatedEvent,
  MessageDeletedEvent,
  MessageUpdatedEvent,
  ThreadCreatedEvent,
  ThreadUpdatedEvent,
} from '@ci/domains/conversations/events';
import { Events } from '@ci/domains/events';
import { FileCreatedEvent, FileUpdatedEvent, FileUploadedEvent } from '@ci/domains/files/events';
import { AnswerCreatedEvent, AnswerUpdatedEvent } from '@ci/domains/intelligence/events';
import {
  CommunicationCreatedEvent,
  CommunicationUpdatedEvent,
  ConceptCreatedEvent,
  ConceptUpdatedEvent,
  ContentCreatedEvent,
  ContentUpdatedEvent,
  EventCreatedEvent,
  EventUpdatedEvent,
  ItemCreatedEvent,
  ItemUpdatedEvent,
  PersonCreatedEvent,
  PersonUpdatedEvent,
  PlaceCreatedEvent,
  PlaceUpdatedEvent,
  ProductCreatedEvent,
  ProductUpdatedEvent,
  ReceiptCreatedEvent,
  ReceiptUpdatedEvent,
} from '@ci/domains/memory/events';
import { NoteCreatedEvent, NoteUpdatedEvent } from '@ci/domains/notes/events';
import { DocumentParsedEvent } from '@ci/domains/parsing/events';
import { TaskCreatedEvent, TaskUpdatedEvent } from '@ci/domains/planning/events';
import { PositionCreatedEvent, PositionUpdatedEvent } from '@ci/domains/position/events';

import { ENTITY_SOURCE_MAP, type EntitySource } from './entitySourceMap';

/** The table a search-index job reads its record from and who owns a row there. */
export interface IndexedRecordSource extends Pick<
  EntitySource,
  'schema' | 'table' | 'idColumn' | 'discriminator'
> {
  /** The column naming the account that owns the row. `ci.entities` calls it `owner_user_id`. */
  ownerColumn: 'user_id' | 'owner_user_id';

  /**
   * SQL over the row (alias `s`) that is false once the row is deleted in all
   * but name: a soft-deleted file or event is gone for the person who deleted
   * it. Its listener would index nothing.
   */
  live?: string;
}

/** The record one group of search-index events indexes and where its id sits in the job payload. */
export interface SearchIndexJobRecord {
  events: readonly string[];
  idPath: readonly string[];
  source: IndexedRecordSource;
}

function fromSourceMap(
  entityType: keyof typeof ENTITY_SOURCE_MAP,
  ownerColumn: IndexedRecordSource['ownerColumn'] = 'user_id',
  live?: string,
): IndexedRecordSource {
  const { schema, table, idColumn, discriminator } = ENTITY_SOURCE_MAP[entityType];

  return { schema, table, idColumn, discriminator, ownerColumn, ...(live == null ? {} : { live }) };
}

/**
 * Which record each search-index job is about, for the automatic rerun of
 * search-index dead letters (`SearchIndexDeadLetterRerunCron`). A letter is
 * rerun only while its record still exists and the account that owns it is
 * still there; a letter whose event is not listed here is never rerun on its
 * own.
 *
 * Only the events whose listener indexes a record are listed. The removal
 * events (`*.deleted`, `agent-memory.deleted`) are left out on purpose: they
 * never call the model, so a model outage cannot be what killed them. The
 * record they name is gone by design. `message.deleted` is the exception
 * because it re-indexes the message's thread.
 *
 * The tables are the ones the orphan sweep checks (`ENTITY_SOURCE_MAP`),
 * plus `ci.messages` for the chat-message events, which re-index the
 * message's thread. A graph node is checked in `ci.entities` without a type.
 * `__tests__/deadLetterRecords.test.ts` fails when a search-index listener handles an
 * event that is neither listed here nor a removal.
 */
export const SEARCH_INDEX_JOB_RECORDS: readonly SearchIndexJobRecord[] = [
  { events: [AnswerCreatedEvent, AnswerUpdatedEvent], idPath: ['answerId'], source: fromSourceMap('answer') },
  {
    events: [BrowserActivityCreatedEvent, BrowserActivityUpdatedEvent],
    idPath: ['browserActivityId'],
    source: fromSourceMap('browser-activity'),
  },
  {
    events: [CommunicationCreatedEvent, CommunicationUpdatedEvent],
    idPath: ['communicationId'],
    source: fromSourceMap('communication'),
  },
  {
    events: [ConceptCreatedEvent, ConceptUpdatedEvent],
    idPath: ['conceptId'],
    source: fromSourceMap('concept', 'owner_user_id'),
  },
  {
    events: [ContentCreatedEvent, ContentUpdatedEvent],
    idPath: ['contentId'],
    source: fromSourceMap('content'),
  },
  {
    events: [EventCreatedEvent, EventUpdatedEvent],
    idPath: ['eventId'],
    source: fromSourceMap('event', 'user_id', 's.is_deleted IS NOT TRUE'),
  },
  {
    // `document.parsed` indexes the file's chunks; the file is what it names.
    events: [FileCreatedEvent, FileUploadedEvent, FileUpdatedEvent, DocumentParsedEvent],
    idPath: ['fileId'],
    source: fromSourceMap('file', 'user_id', 's.deleted_at IS NULL'),
  },
  {
    events: [Events.GRAPH_NODE_UPSERTED],
    idPath: ['node', 'entityId'],
    source: { schema: 'ci', table: 'entities', idColumn: 'entity_id', ownerColumn: 'owner_user_id' },
  },
  { events: [ItemCreatedEvent, ItemUpdatedEvent], idPath: ['itemId'], source: fromSourceMap('item') },
  { events: [AgentMemoryCreatedEvent], idPath: ['memoryId'], source: fromSourceMap('message') },
  { events: [NoteCreatedEvent, NoteUpdatedEvent], idPath: ['noteId'], source: fromSourceMap('note') },
  {
    events: [PersonCreatedEvent, PersonUpdatedEvent],
    idPath: ['personId'],
    source: fromSourceMap('person', 'owner_user_id'),
  },
  {
    events: [PlaceCreatedEvent, PlaceUpdatedEvent],
    idPath: ['placeId'],
    source: fromSourceMap('place', 'owner_user_id'),
  },
  {
    events: [PositionCreatedEvent, PositionUpdatedEvent],
    idPath: ['positionId'],
    source: fromSourceMap('position'),
  },
  {
    events: [ProductCreatedEvent, ProductUpdatedEvent],
    idPath: ['productId'],
    source: fromSourceMap('product'),
  },
  {
    events: [ReceiptCreatedEvent, ReceiptUpdatedEvent],
    idPath: ['receiptId'],
    source: fromSourceMap('receipt'),
  },
  { events: [TaskCreatedEvent, TaskUpdatedEvent], idPath: ['taskId'], source: fromSourceMap('task') },
  {
    events: [ThreadCreatedEvent, ThreadUpdatedEvent, MessageDeletedEvent],
    idPath: ['threadId'],
    source: fromSourceMap('thread'),
  },
  {
    events: [MessageCreatedEvent, MessageUpdatedEvent],
    idPath: ['messageId'],
    // A deleted message keeps its row (`is_deleted`, `canceled` on the entity),
    // and `MessageService.findById` filters it out, so its listener would
    // re-index nothing.
    source: {
      schema: 'ci',
      table: 'messages',
      idColumn: 'message_id',
      ownerColumn: 'user_id',
      live: 's.is_deleted IS NOT TRUE',
    },
  },
];

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/** A SQL string literal. Every value passed here is a constant of this file, quoted all the same. */
function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** A SQL identifier, refused unless it is a plain lower-case name. */
function identifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) {
    throw new Error(`Not a plain SQL identifier: ${value}`);
  }

  return value;
}

/**
 * SQL that is true while the record a search-index dead letter names still
 * exists and the account that owns it has not been deleted. `letter` is the
 * alias of `ci.pipeline_dead_letters` in the caller's query.
 *
 * One `CASE` over the event name, one `EXISTS` per table, so the caller can
 * filter and `LIMIT` in a single statement. The id is cast only when it is a
 * uuid on its own, so a malformed payload is "no record" rather than an error
 * that aborts the whole statement. An event this file does not list is false.
 */
export function searchIndexRecordIsLive(letter: string): string {
  const alias = identifier(letter);

  const arms = SEARCH_INDEX_JOB_RECORDS.map(({ events, idPath, source }) => {
    const raw = `(${alias}.payload #>> ${literal(`{${idPath.join(',')}}`)})`;
    const conditions = [
      `s.${identifier(source.idColumn)} = CASE WHEN ${raw} ~* ${literal(UUID_PATTERN)} THEN ${raw}::uuid END`,
      ...(source.discriminator == null
        ? []
        : [`s.${identifier(source.discriminator.column)} = ${literal(source.discriminator.value)}`]),
      ...(source.live == null ? [] : [source.live]),
    ];

    return `WHEN ${alias}.event_name IN (${events.map(literal).join(', ')}) THEN EXISTS (
             SELECT 1
               FROM ${identifier(source.schema)}.${identifier(source.table)} s
               JOIN ci.users u ON u.id = s.${identifier(source.ownerColumn)} AND u.deleted_at IS NULL
              WHERE ${conditions.join('\n                AND ')})`;
  });

  return `CASE
           ${arms.join('\n           ')}
           ELSE false
         END`;
}
