import { DataSource } from 'typeorm';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import { FileRemovedEvent } from '@ci/domains/files/events';
import { ContentRemovedEvent, EventRemovedEvent } from '@ci/domains/memory/events';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { BaseEntity } from '../../entities/BaseEntity';
import { ContentBaseEntity } from '../../entities/ContentBaseEntity';
import { ContentEntity } from '../../entities/ContentEntity';
import { EventBaseEntity } from '../../entities/EventBaseEntity';
import { EventEntity } from '../../entities/EventEntity';
import { adoptIngestIdentity } from '../../identity';
import { captureEventInput } from '../../listeners/CaptureContentListener';
import { CalendarEventService } from '../CalendarEventService';
import { ContentService } from '../ContentService';
import {
  drainStoredObjectDeletes,
  lockFiles,
  StoredObjectsDeletedError,
  type StoredObjects,
} from '../filePurge';
import { GraphDeltaWriter } from '../GraphDeltaWriter';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * FORGETTING A PHOTO'S CONTENT OR EVENT FORGETS THE PHOTO. IN POSTGRES.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * An imported photo is two rows. `ci.files` holds the bytes, and a `ci.content` row of type `media` points at
 * it through `external_id`. There is no foreign key between them, so purging the content, or the event it hangs
 * off, deleted the content row and left the file, its previews, its node, its search rows and its bytes: the
 * part that is the photo stayed, listed and servable, after the user had been told it was gone.
 *
 * `ContentService.purge` and `CalendarEventService.purge` now delete the file too, when nothing else uses it,
 * and keep it, and say why, when something does. Each case seeds a doomed photo and a CONTROL one with a row in
 * every table the purge is meant to clean, and checks that every one of them is gone for the first and that the
 * second did not move. The footprint is asserted non-zero before the purge, in every table, so the test cannot
 * pass because a fixture quietly wrote nothing.
 *
 * The decision is the user's: delete the file if nothing else uses it. It is measured against the other two
 * answers in `wrappedFilePurge.ts`, and the shared-file cases below are the ones that decide it: on a real
 * corpus 98% of the files a content row wraps are also named by a message's attachments, so the rule that only
 * looked at other content rows would have deleted bytes out from under live messages.
 *
 * The objects live in object storage, not in Postgres, so the storage here is a stand-in that records what it was
 * asked to delete, and what the database looked like when it was asked.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database of your OWN, or run
 * `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[memory/WrappedFilePurge.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(120_000);

const BUCKET = 'static';
const DINNER_AT = new Date('2026-08-19T17:00:00Z');

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

/** Polls until `probe` finds something. For waiting on Postgres to show a state, where a fixed sleep is a guess. */
async function until<T>(probe: () => Promise<T | null>, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const found = await probe();

    if (found !== null) {
      return found;
    }

    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

/** The SQLSTATE of a failed query, wherever the driver put it. */
const sqlState = (error: unknown): string | undefined => {
  const { code, driverError } = (error ?? {}) as { code?: string; driverError?: { code?: string } };

  return code ?? driverError?.code;
};

const sorted = (values: string[]): string[] => [...values].sort();

/** One stored photo, a preview of it, and the ids everything that points at them is keyed by. */
interface Photo {
  /** The `File` node of the original. */
  nodeId: string;
  /** The `ci.files` row of the original: what a content row's `external_id` holds. */
  fileId: string;
  variantId: string;
  variantNodeId: string;
  /** A chunk of the text extracted from the original. The search index has rows keyed by its own id. */
  chunkId: string;
  originalKey: string;
  variantKey: string;
}

type IdName = 'nodeId' | 'fileId' | 'variantId' | 'variantNodeId' | 'chunkId';

/**
 * Every place a row can point at a stored photo, with how to count them. A probe says which of the photo's
 * ids it takes as `$1`, `$2`, … in the order it lists them: a statement that does not use a parameter it is
 * given is an error in Postgres.
 *
 * Not here: `ci.message_files`, the chat attachment link. It is a row that USES a file and so keeps it, which
 * is a case of its own; a photo that had one would not be a doomed photo.
 */
const FOOTPRINT: Array<[label: string, sql: string, ...ids: IdName[]]> = [
  ['ci.entities (File node)', `SELECT count(*) FROM ci.entities WHERE entity_id = $1`, 'nodeId'],
  [
    'ci.entities (File node of the variant)',
    `SELECT count(*) FROM ci.entities WHERE entity_id = $1`,
    'variantNodeId',
  ],
  ['ci.files (original)', `SELECT count(*) FROM ci.files WHERE id = $1`, 'fileId'],
  ['ci.files (variant)', `SELECT count(*) FROM ci.files WHERE id = $1`, 'variantId'],
  ['ci.file_chunks', `SELECT count(*) FROM ci.file_chunks WHERE file_id = $1`, 'fileId'],
  [
    'ci.relationships',
    `SELECT count(*) FROM ci.relationships
      WHERE from_entity_id IN ($1, $2) OR to_entity_id IN ($1, $2)`,
    'nodeId',
    'variantNodeId',
  ],
  ['ci.graph_deltas', `SELECT count(*) FROM ci.graph_deltas WHERE entity_id = $1`, 'nodeId'],
  [
    'ci.graph_deltas (of its edges)',
    `SELECT count(*) FROM ci.graph_deltas
      WHERE node_type = 'relationship'
        AND (from_entity_id IN ($1, $2) OR to_entity_id IN ($1, $2))`,
    'nodeId',
    'variantNodeId',
  ],
  ['ci.pipeline_state', `SELECT count(*) FROM ci.pipeline_state WHERE entity_id = $1`, 'fileId'],
  [
    'ci.pipeline_dead_letters',
    `SELECT count(*) FROM ci.pipeline_dead_letters WHERE entity_id = $1`,
    'fileId',
  ],
  ['ci_search.vectors', `SELECT count(*) FROM ci_search.vectors WHERE entity_id = $1`, 'fileId'],
  ['ci_search.embeddings', `SELECT count(*) FROM ci_search.embeddings WHERE entity_id = $1`, 'fileId'],
  ['ci_search.index_skips', `SELECT count(*) FROM ci_search.index_skips WHERE entity_id = $1`, 'fileId'],
  [
    'ci_search.vectors (of its chunks)',
    `SELECT count(*) FROM ci_search.vectors WHERE entity_id = $1`,
    'chunkId',
  ],
  [
    'ci_search.embeddings (of its chunks)',
    `SELECT count(*) FROM ci_search.embeddings WHERE entity_id = $1`,
    'chunkId',
  ],
  [
    'ci_search.entity_tag (by the file’s id)',
    `SELECT count(*) FROM ci_search.entity_tag WHERE entity_id = $1`,
    'fileId',
  ],
  [
    'ci_search.entity_categories (by the file’s id)',
    `SELECT count(*) FROM ci_search.entity_categories WHERE entity_id = $1`,
    'fileId',
  ],
  [
    'ci_search.entity_tag (by the node’s id)',
    `SELECT count(*) FROM ci_search.entity_tag WHERE entity_id = $1`,
    'nodeId',
  ],
  [
    'ci_search.entity_categories (by the node’s id)',
    `SELECT count(*) FROM ci_search.entity_categories WHERE entity_id = $1`,
    'nodeId',
  ],
];

describeWithDb(`purging what wraps a stored file, against Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let contents: ContentService;
  let calendar: CalendarEventService;
  /** A content service built without an object store, which can purge everything that has no stored bytes. */
  let contentsWithoutStore: ContentService;

  const ownerId = uuidv7();
  const strangerId = uuidv7();
  const owner = { userId: ownerId } as UserServiceContext;

  const published: Array<{ name: string; payload: unknown }> = [];

  /** Every id a case seeded, for the tables that carry no owner to wipe by. */
  let seeded: string[] = [];

  /** Every object key a case seeded, for the deletion queue, which carries no owner either. */
  let seededKeys: string[] = [];

  /** What the object store was asked to delete, call by call. */
  const objectCalls: Array<{ bucket: string; keys: string[] }> = [];
  let deleteObjectsImpl: (bucket: string, keys: string[]) => Promise<void> = async () => undefined;

  const storage = {
    deleteObjects: jest.fn((bucket: string, keys: string[]) => {
      objectCalls.push({ bucket, keys: [...keys] });

      return deleteObjectsImpl(bucket, keys);
    }),
  };

  const deletedKeys = (): string[] => objectCalls.flatMap((call) => call.keys).sort();

  const signalling = {
    send: jest.fn(async (name: string, payload: unknown) => {
      published.push({ name, payload });

      return [];
    }),
  } as unknown as EventService;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [EventEntity, BaseEntity, EventBaseEntity, ContentEntity, ContentBaseEntity, UserEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'memory/WrappedFilePurge');

    for (const userId of [ownerId, strangerId]) {
      await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'WrappedFile', userId);
    }

    const deltaWriter = new GraphDeltaWriter(dataSource, logger());
    const store = storage as unknown as StoredObjects;

    calendar = new CalendarEventService(
      dataSource.getRepository(EventEntity),
      dataSource.getRepository(EventBaseEntity),
      signalling,
      dataSource,
      deltaWriter,
      // hbpeNotify and moduleRef, which nothing here needs.
      undefined,
      undefined,
      store,
    );
    contents = new ContentService(
      dataSource.getRepository(ContentEntity),
      dataSource.getRepository(ContentBaseEntity),
      dataSource.getRepository(EventEntity),
      signalling,
      deltaWriter,
      store,
      calendar,
    );
    contentsWithoutStore = new ContentService(
      dataSource.getRepository(ContentEntity),
      dataSource.getRepository(ContentBaseEntity),
      dataSource.getRepository(EventEntity),
      signalling,
      deltaWriter,
    );
  });

  async function wipe(): Promise<void> {
    const users = [ownerId, strangerId];

    await dataSource.query('DELETE FROM ci.stored_object_deletions WHERE object_key = ANY($1::text[])', [
      seededKeys,
    ]);
    seededKeys = [];

    await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = ANY($1::uuid[])', [users]);
    await dataSource.query(
      `DELETE FROM ci_search.entity_tag WHERE tag_id IN (SELECT id FROM ci_search.tags WHERE user_id = ANY($1::uuid[]))`,
      [users],
    );
    await dataSource.query(
      `DELETE FROM ci_search.entity_categories WHERE category_tag_id IN (SELECT id FROM ci_search.tags WHERE user_id = ANY($1::uuid[]))`,
      [users],
    );
    await dataSource.query('DELETE FROM ci_search.tags WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci_search.vectors WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci_search.embeddings WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci_search.index_skips WHERE entity_id = ANY($1::uuid[])', [seeded]);
    await dataSource.query('DELETE FROM ci.pipeline_state WHERE entity_id = ANY($1::uuid[])', [seeded]);
    await dataSource.query('DELETE FROM ci.pipeline_dead_letters WHERE entity_id = ANY($1::uuid[])', [
      seeded,
    ]);
    await dataSource.query('DELETE FROM ci.receipts WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.object_observations WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.summaries WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.record_sources WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.relationships WHERE owner_user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.graph_deltas WHERE owner_user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.unfurls WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.messages WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.threads WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.file_chunks WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.communications WHERE user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.content WHERE user_id = ANY($1::uuid[]) OR id = ANY($2::uuid[])', [
      users,
      seeded,
    ]);
    await dataSource.query('DELETE FROM ci.events WHERE user_id = ANY($1::uuid[])', [users]);
    // Children before parents is not needed: the foreign key cascades, and a file is gone with its variants.
    await dataSource.query('DELETE FROM ci.files WHERE user_id = ANY($1::uuid[]) OR id = ANY($2::uuid[])', [
      users,
      seeded,
    ]);
    await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [users]);
    await dataSource.query('DELETE FROM ci.entities WHERE entity_id = ANY($1::uuid[])', [seeded]);
    seeded = [];
  }

  beforeEach(() => {
    published.length = 0;
    objectCalls.length = 0;
    storage.deleteObjects.mockClear();
    deleteObjectsImpl = async () => undefined;
  });

  afterEach(wipe);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [[ownerId, strangerId]]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  // ── Fixtures ──────────────────────────────────────────────────────────────

  async function node(entityType: string, name: string, forUser = ownerId): Promise<string> {
    const id = uuidv7();

    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id)
       VALUES ($1, $2, $3, '{}'::jsonb, $4)`,
      [id, entityType, name, forUser],
    );
    seeded.push(id);

    return id;
  }

  /** An edge, and the delta that recorded its creation, which names its two endpoints. */
  async function edge(from: string, to: string, type: string): Promise<void> {
    const [{ relationship_id: relationshipId }] = await dataSource.query(
      `INSERT INTO ci.relationships (from_entity_id, to_entity_id, relationship_type, owner_user_id)
       VALUES ($1, $2, $3, $4)
       RETURNING relationship_id`,
      [from, to, type, ownerId],
    );

    await dataSource.query(
      `INSERT INTO ci.graph_deltas
         (node_type, relationship_id, relationship_type, from_entity_id, to_entity_id, change_type, changed_fields, owner_user_id)
       VALUES ('relationship', $1, $2, $3, $4, 'created', '{}'::jsonb, $5)`,
      [relationshipId, type, from, to, ownerId],
    );
  }

  /** An edge the way `deterministicEdgeMatrix` derives one from the rows: it says where it came from. */
  async function derivedEdge(from: string, to: string, type: string, derivedFrom: string): Promise<void> {
    await dataSource.query(
      `INSERT INTO ci.relationships (from_entity_id, to_entity_id, relationship_type, owner_user_id, properties)
       VALUES ($1, $2, $3, $4, jsonb_build_object('derived_from', $5::text, 'layer', 'L0'))`,
      [from, to, type, ownerId, derivedFrom],
    );
  }

  /**
   * A `ci.files` row. `bucket` and `key` are both null for a file that came from a source with an
   * `external_id`: its bytes were never stored here.
   */
  async function fileRow(
    name: string,
    forUser: string | null,
    extra: {
      variant?: string;
      parentId?: string;
      key?: string | null;
      externalId?: string;
      eventId?: string;
    } = {},
  ): Promise<{ id: string; key: string | null }> {
    const id = uuidv7();
    const external = extra.externalId !== undefined;
    const key = extra.key === undefined ? (external ? null : uuidv4()) : extra.key;

    seeded.push(id);
    if (key !== null) {
      seededKeys.push(key);
    }

    await dataSource.query(
      `INSERT INTO ci.files
         (id, filename, content_type, variant, bucket, key, hash, external_id, parent_id, event_id, user_id)
       VALUES ($1, $2, 'image/jpeg', $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        name,
        extra.variant ?? 'ORIGINAL',
        key === null ? null : BUCKET,
        key,
        `hash-${id}`,
        extra.externalId ?? null,
        extra.parentId ?? null,
        extra.eventId ?? null,
        forUser,
      ],
    );

    return { id, key };
  }

  /** The `File` node that shadows a `ci.files` row: `linked_table = 'files'`, `linked_id` = the row's id. */
  async function fileNode(fileId: string, name: string, forUser: string | null = ownerId): Promise<string> {
    const nodeId = uuidv7();

    seeded.push(nodeId);
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
       VALUES ($1, 'File', $2, '{}'::jsonb, $3, 'files', $4)`,
      [nodeId, name, forUser, fileId],
    );

    return nodeId;
  }

  /**
   * A stored photo the way the appliance holds one, and then everything that hangs off one: a preview with
   * its own `File` node and object, extracted chunks, graph edges in both directions and the delta that
   * carries the filename, pipeline bookkeeping, tags and categories, and search rows. Each table is keyed the
   * way its real writer keys it: the pipeline and the search index by the id of the `ci.files` row, the graph
   * by the id of the node.
   */
  async function storedPhoto(name: string, extra: { eventId?: string } = {}): Promise<Photo> {
    const original = await fileRow(name, ownerId, { eventId: extra.eventId });
    const variant = await fileRow(name, ownerId, { variant: 'PREVIEW', parentId: original.id });
    const nodeId = await fileNode(original.id, name);
    const variantNodeId = await fileNode(variant.id, name);
    const chunkId = uuidv7();
    const photo: Photo = {
      nodeId,
      fileId: original.id,
      variantId: variant.id,
      variantNodeId,
      chunkId,
      originalKey: original.key as string,
      variantKey: variant.key as string,
    };

    seeded.push(chunkId);

    const person = await node('Person', `${name} photographer`);
    const place = await node('Location', `${name} venue`);

    await edge(variantNodeId, nodeId, 'DERIVED_FROM');
    await edge(person, nodeId, 'CAPTURED');
    await edge(nodeId, place, 'TAKEN_AT');

    await dataSource.query(
      `INSERT INTO ci.graph_deltas (node_type, entity_id, entity_type, change_type, changed_fields, owner_user_id)
       VALUES ('entity', $1, 'File', 'created', jsonb_build_object('name', jsonb_build_object('new', $2::text)), $3)`,
      [nodeId, name, ownerId],
    );
    await dataSource.query(
      `INSERT INTO ci.file_chunks (id, file_id, user_id, chunk_index, content, parser_name, parser_version, chunker_version)
       VALUES ($4, $1, $2, 0, $3, 'wrapped_file_spec', '1', '1')`,
      [original.id, ownerId, `${name} text`, chunkId],
    );
    await dataSource.query(
      `INSERT INTO ci.pipeline_state (entity_type, entity_id, stage, status, user_id)
       VALUES ('file', $1, 'wrapped_file_spec.stage', 'done', $2)`,
      [original.id, ownerId],
    );
    await dataSource.query(
      `INSERT INTO ci.pipeline_dead_letters (queue, event_name, entity_type, entity_id, payload, error, user_id)
       VALUES ('pipeline', 'file.uploaded', 'file', $1, '{}'::jsonb, 'boom', $2)`,
      [original.id, ownerId],
    );

    const [{ id: tag }] = await dataSource.query(
      `INSERT INTO ci_search.tags (id, label, user_id) VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
      [`wrapped-file-spec-${name}`, ownerId],
    );

    for (const id of [original.id, nodeId]) {
      await dataSource.query(
        `INSERT INTO ci_search.entity_tag (entity_type, entity_id, tag_id) VALUES ('file', $1, $2)`,
        [id, tag],
      );
      await dataSource.query(
        `INSERT INTO ci_search.entity_categories (entity_type, entity_id, category_tag_id, position)
         VALUES ('file', $1, $2, 0)`,
        [id, tag],
      );
    }

    await dataSource.query(
      `INSERT INTO ci_search.vectors (id, entity_type, entity_id, vector, user_id)
       VALUES (gen_random_uuid(), 'file', $1, to_tsvector('simple', $2), $3)`,
      [original.id, name, ownerId],
    );
    await dataSource.query(
      `INSERT INTO ci_search.embeddings (id, entity_type, entity_id, user_id)
       VALUES (gen_random_uuid(), 'file', $1, $2)`,
      [original.id, ownerId],
    );
    await dataSource.query(
      `INSERT INTO ci_search.index_skips (entity_type, entity_id, reason) VALUES ('file', $1, 'wrapped_file_spec')`,
      [original.id],
    );
    await dataSource.query(
      `INSERT INTO ci_search.vectors (id, entity_type, entity_id, vector, user_id)
       VALUES (gen_random_uuid(), 'file-chunk', $1, to_tsvector('simple', $2), $3)`,
      [chunkId, `${name} text`, ownerId],
    );
    await dataSource.query(
      `INSERT INTO ci_search.embeddings (id, entity_type, entity_id, user_id)
       VALUES (gen_random_uuid(), 'file-chunk', $1, $2)`,
      [chunkId, ownerId],
    );

    return photo;
  }

  /** A content row that wraps a file, the way an imported photo has one: a `Content` node and its `media` row. */
  async function wrapper(
    fileId: string,
    kind: 'file' | 'external_uri' | null,
    extra: { forUser?: string | null; eventId?: string; title?: string } = {},
  ): Promise<string> {
    const id = uuidv7();
    const forUser = extra.forUser === undefined ? ownerId : extra.forUser;

    seeded.push(id);
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
       VALUES ($1, 'Content', $2, '{}'::jsonb, $3, 'content', $1)`,
      [id, extra.title ?? 'IMG_0001.jpg', forUser ?? ownerId],
    );
    await dataSource.query(
      `INSERT INTO ci.content (id, type, text, mimetype, user_id, event_id, external_id, external_id_kind)
       VALUES ($1, 'media', 'A squirrel on a fence', 'image/jpeg', $2, $3, $4, $5)`,
      [id, forUser, extra.eventId ?? null, fileId, kind],
    );

    return id;
  }

  /** A message whose `attachments` column is whatever the writer gave it. */
  async function message(attachments: unknown, forUser = ownerId): Promise<string> {
    const id = uuidv7();

    seeded.push(id);
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
       VALUES ($1, 'Communication', 'a message', '{}'::jsonb, $2, 'communications', $1)`,
      [id, forUser],
    );
    await dataSource.query(
      `INSERT INTO ci.communications (id, "time", user_id, communication_type, direction, subject, content, attachments)
       VALUES ($1, now(), $2, 'email', 'inbound', 'photo', 'see attached', $3::jsonb)`,
      [id, forUser, JSON.stringify(attachments)],
    );

    return id;
  }

  /** What an importer writes for a message that carries a file. */
  const attachmentsOf = (fileId: string): unknown => [{ type: 'file', id: fileId }];

  /** A chat message that attaches a file: the row `ci.message_files` holds, and the foreign keys above it. */
  async function chatAttachment(fileId: string): Promise<string> {
    const [{ thread_id: threadId }] = await dataSource.query(
      `INSERT INTO ci.threads (user_id) VALUES ($1) RETURNING thread_id`,
      [ownerId],
    );
    const [{ message_id: messageId }] = await dataSource.query(
      `INSERT INTO ci.messages (thread_id, user_id, role) VALUES ($1, $2, 'user') RETURNING message_id`,
      [threadId, ownerId],
    );

    await dataSource.query(`INSERT INTO ci.message_files (message_id, file_id) VALUES ($1, $2)`, [
      messageId,
      fileId,
    ]);

    return messageId;
  }

  async function event(title: string): Promise<string> {
    const [created] = await calendar.create(owner, { title, start_time: DINNER_AT });

    return created.id;
  }

  // ── Probes ────────────────────────────────────────────────────────────────

  async function footprint(photo: Photo): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};

    for (const [label, sql, ...ids] of FOOTPRINT) {
      const [{ count }] = await dataSource.query(
        sql,
        ids.map((id) => photo[id]),
      );

      counts[label] = Number(count);
    }

    return counts;
  }

  /** What `footprint` reads when every row is gone. */
  const EMPTY = Object.fromEntries(FOOTPRINT.map(([label]) => [label, 0]));

  function expectEveryTableTouched(counts: Record<string, number>): void {
    for (const [label, count] of Object.entries(counts)) {
      // A fixture that wrote nothing here would let the purge "clean" an empty table.
      expect({ label, count: count > 0 }).toEqual({ label, count: true });
    }
  }

  async function exists(sql: string, id: string): Promise<boolean> {
    const [{ count }] = await dataSource.query(sql, [id]);

    return Number(count) > 0;
  }

  const fileExists = (id: string) => exists('SELECT count(*) FROM ci.files WHERE id = $1', id);

  /** The deletion-queue rows for these object keys: what is still to be deleted from the store. */
  const queued = (
    keys: string[],
  ): Promise<Array<{ id: string; object_key: string; attempts: number; last_error: string | null }>> =>
    dataSource.query(
      `SELECT id, object_key, attempts, last_error FROM ci.stored_object_deletions
        WHERE object_key = ANY($1::text[]) ORDER BY object_key`,
      [keys],
    );

  /** What the retry sweep does, limited to this case's rows so that it never takes another suite's. */
  const sweep = async (keys: string[], deadlineMs?: number) =>
    drainStoredObjectDeletes(dataSource.manager, storage as unknown as StoredObjects, {
      ids: (await queued(keys)).map((row) => row.id),
      deadlineMs,
    });
  const nodeExists = (id: string) => exists('SELECT count(*) FROM ci.entities WHERE entity_id = $1', id);
  const contentExists = (id: string) => exists('SELECT count(*) FROM ci.content WHERE id = $1', id);
  const eventExists = (id: string) => exists('SELECT count(*) FROM ci.events WHERE event_id = $1', id);
  const edgeExists = (id: string) =>
    exists('SELECT count(*) FROM ci.relationships WHERE from_entity_id = $1 OR to_entity_id = $1', id);

  /** The ids a purge announced, by event name. */
  const announced = (name: string): string[] =>
    published
      .filter((entry) => entry.name === name)
      .map((entry) => Object.values(entry.payload as Record<string, string>)[0])
      .sort();

  // ── content: the file goes with it ────────────────────────────────────────

  describe('purging content that wraps a stored file', () => {
    it('removes the file, its preview, their nodes, their objects and every row that points at them, and nothing else', async () => {
      const doomed = await storedPhoto('Trip photo');
      const control = await storedPhoto('Shopping list photo');
      const doomedContent = await wrapper(doomed.fileId, 'file', { title: 'Trip photo' });
      const controlContent = await wrapper(control.fileId, 'file', { title: 'Shopping list photo' });

      const doomedBefore = await footprint(doomed);
      const controlBefore = await footprint(control);

      expectEveryTableTouched(doomedBefore);
      expectEveryTableTouched(controlBefore);

      const purged = await contents.purge(owner, [doomedContent]);

      expect(purged.contentIds).toEqual([doomedContent]);
      expect(purged.files).toEqual({
        wrappedFileIds: [doomed.fileId],
        fileIds: sorted([doomed.fileId, doomed.variantId]),
        nodeIds: sorted([doomed.nodeId, doomed.variantNodeId]),
        deletedObjects: 2,
        keptObjects: 0,
        kept: [],
      });
      expect(await contentExists(doomedContent)).toBe(false);
      expect(await nodeExists(doomedContent)).toBe(false);
      expect(await footprint(doomed)).toEqual(EMPTY);
      // The control photo and its content are exactly as they were, row for row.
      expect(await footprint(control)).toEqual(controlBefore);
      expect(await contentExists(controlContent)).toBe(true);
      // The objects of the doomed file and its preview went, once each, in one call, and the control's did not.
      expect(objectCalls).toEqual([
        { bucket: BUCKET, keys: sorted([doomed.originalKey, doomed.variantKey]) },
      ]);
      expect(deletedKeys()).not.toContain(control.originalKey);
    });

    it('takes a file whose content was classified before the kind column existed, which is a file by the shape of its id', async () => {
      const doomed = await storedPhoto('Old photo');
      const content = await wrapper(doomed.fileId, null);

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.wrappedFileIds).toEqual([doomed.fileId]);
      expect(await footprint(doomed)).toEqual(EMPTY);
    });

    it('takes the files of several content rows named in one call, and deletes each object once', async () => {
      const first = await storedPhoto('Trip photo');
      const second = await storedPhoto('Recipe photo');
      const control = await storedPhoto('Shopping list photo');
      const controlBefore = await footprint(control);
      const firstContent = await wrapper(first.fileId, 'file');
      const secondContent = await wrapper(second.fileId, 'file');

      await wrapper(control.fileId, 'file');

      const purged = await contents.purge(owner, [firstContent, secondContent, firstContent]);

      expect(sorted(purged.files.wrappedFileIds)).toEqual(sorted([first.fileId, second.fileId]));
      expect(await footprint(first)).toEqual(EMPTY);
      expect(await footprint(second)).toEqual(EMPTY);
      expect(await footprint(control)).toEqual(controlBefore);
      expect(objectCalls).toHaveLength(1);
      expect(deletedKeys()).toEqual(
        sorted([first.originalKey, first.variantKey, second.originalKey, second.variantKey]),
      );
    });

    it('goes on with the content when what it wraps is not a file at all', async () => {
      // `external_id` is text and means a file only when it is a uuid. A content row from a streaming service
      // holds its URI there, and the lookup must not try to read it as a uuid.
      const doomed = await storedPhoto('Trip photo');
      const doomedContent = await wrapper(doomed.fileId, 'file');
      const track = await wrapper('spotify:track:4uLU6hMCjMI75M1A2tKUQC', null);
      const odd = await wrapper('not-a-uuid-1234', 'file');

      const purged = await contents.purge(owner, [doomedContent, track, odd]);

      expect(sorted(purged.contentIds)).toEqual(sorted([doomedContent, track, odd]));
      expect(purged.files.wrappedFileIds).toEqual([doomed.fileId]);
      expect(await footprint(doomed)).toEqual(EMPTY);
    });

    it('does not take a file that a row marked as a URI holds the id of, which is never a file', async () => {
      const photo = await storedPhoto('Trip photo');
      const photoBefore = await footprint(photo);
      const uri = await wrapper(photo.fileId, 'external_uri');

      const purged = await contents.purge(owner, [uri]);

      expect(purged.contentIds).toEqual([uri]);
      expect(purged.files).toEqual({
        wrappedFileIds: [],
        fileIds: [],
        nodeIds: [],
        deletedObjects: 0,
        keptObjects: 0,
        kept: [],
      });
      expect(await footprint(photo)).toEqual(photoBefore);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });

    it('does not take a file that is somebody else’s, whoever the content that names it belongs to', async () => {
      const theirs = await fileRow('Their photo', strangerId);
      const mine = await wrapper(theirs.id, 'file');

      const purged = await contents.purge(owner, [mine]);

      expect(purged.contentIds).toEqual([mine]);
      expect(purged.files.wrappedFileIds).toEqual([]);
      expect(await fileExists(theirs.id)).toBe(true);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });

    it('does not take a file for content that is somebody else’s, which it does not purge', async () => {
      const photo = await storedPhoto('Trip photo');
      const photoBefore = await footprint(photo);
      const theirs = await wrapper(photo.fileId, 'file', { forUser: strangerId });

      const purged = await contents.purge(owner, [theirs]);

      expect(purged.contentIds).toEqual([]);
      expect(await contentExists(theirs)).toBe(true);
      expect(await footprint(photo)).toEqual(photoBefore);
    });

    it('purges a file that came from a source, which has no stored bytes, without asking the object store', async () => {
      const external = await fileRow('Drive photo', ownerId, { externalId: 'drive-1' });
      const nodeId = await fileNode(external.id, 'Drive photo');
      const content = await wrapper(external.id, 'file');

      const purged = await contents.purge(owner, [content]);

      expect(purged.files).toMatchObject({
        wrappedFileIds: [external.id],
        nodeIds: [nodeId],
        deletedObjects: 0,
      });
      expect(await fileExists(external.id)).toBe(false);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });

    it('purges a file that has no File node yet, and has none to offer for one it keeps', async () => {
      // The graph's presence for a file is written by a listener after the upload, so a file can be wrapped before it
      // has a node. It is still a file, and what keeps it is still worth saying.
      const bare = await fileRow('Fresh upload', ownerId);
      const keptBare = await fileRow('Fresh message photo', ownerId);
      const bareContent = await wrapper(bare.id, 'file');
      const keptContent = await wrapper(keptBare.id, 'file');
      const text = await message(attachmentsOf(keptBare.id));

      const purged = await contents.purge(owner, [bareContent, keptContent]);

      expect(purged.files).toMatchObject({
        wrappedFileIds: [bare.id],
        fileIds: [bare.id],
        nodeIds: [],
        deletedObjects: 1,
      });
      expect(await fileExists(bare.id)).toBe(false);
      expect(purged.files.kept).toEqual([
        {
          fileId: keptBare.id,
          nodeId: null,
          usedBy: { contentIds: [], messageIds: [text], chatMessageIds: [], eventId: null },
        },
      ]);
      expect(await fileExists(keptBare.id)).toBe(true);
    });

    it('needs no object store for a file that has no stored bytes, and refuses one that has, before it changes anything', async () => {
      const external = await fileRow('Drive photo', ownerId, { externalId: 'drive-1' });
      const stored = await storedPhoto('Trip photo');
      const storedBefore = await footprint(stored);
      const externalContent = await wrapper(external.id, 'file');
      const storedContent = await wrapper(stored.fileId, 'file');

      // Nothing stored to delete: a service built without a store does it.
      expect((await contentsWithoutStore.purge(owner, [externalContent])).files.wrappedFileIds).toEqual([
        external.id,
      ]);

      // Stored bytes to delete and nowhere to delete them from: refused whole, and nothing is touched.
      await expect(contentsWithoutStore.purge(owner, [storedContent])).rejects.toThrow(/no object store/);
      expect(await contentExists(storedContent)).toBe(true);
      expect(await footprint(stored)).toEqual(storedBefore);
    });

    it('leaves a file’s object alone when another file row of somebody else also names it, and says so', async () => {
      const doomed = await storedPhoto('Trip photo');
      const shared = await fileRow('Their copy', strangerId, { key: doomed.originalKey });
      const content = await wrapper(doomed.fileId, 'file');

      const purged = await contents.purge(owner, [content]);

      expect(purged.files).toMatchObject({ deletedObjects: 1, keptObjects: 1 });
      expect(deletedKeys()).toEqual([doomed.variantKey]);
      expect(await fileExists(shared.id)).toBe(true);
      expect(await fileExists(doomed.fileId)).toBe(false);
    });

    it('does nothing about files for an empty request, or for content that does not exist', async () => {
      expect(await contents.purge(owner, [])).toMatchObject({ contentIds: [] });
      expect(await contents.purge(owner, [uuidv7()])).toMatchObject({ contentIds: [] });
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });
  });

  // ── the app's delete (the Explorer drawer): the file goes with it too ─────

  describe('deleting content that wraps a stored file from the app (remove)', () => {
    it('removes the file, its preview, their nodes, their objects and every row keyed to them, and nothing else', async () => {
      const doomed = await storedPhoto('Trip photo');
      const control = await storedPhoto('Shopping list photo');
      const doomedContent = await wrapper(doomed.fileId, 'file', { title: 'Trip photo' });
      const controlContent = await wrapper(control.fileId, 'file', { title: 'Shopping list photo' });

      const doomedBefore = await footprint(doomed);
      const controlBefore = await footprint(control);

      expectEveryTableTouched(doomedBefore);
      expectEveryTableTouched(controlBefore);

      await expect(contents.remove(owner, doomedContent)).resolves.toBe(true);

      expect(await contentExists(doomedContent)).toBe(false);
      expect(await nodeExists(doomedContent)).toBe(false);
      // The same rows the forget path deletes: the ci.files rows, the nodes, the search rows and tags.
      expect(await footprint(doomed)).toEqual(EMPTY);
      expect(objectCalls).toEqual([
        { bucket: BUCKET, keys: sorted([doomed.originalKey, doomed.variantKey]) },
      ]);
      // The control photo and its content are exactly as they were, row for row.
      expect(await footprint(control)).toEqual(controlBefore);
      expect(await contentExists(controlContent)).toBe(true);
      expect(deletedKeys()).not.toContain(control.originalKey);
      // Announced once it committed: the content, and every file row that went.
      expect(announced(ContentRemovedEvent)).toEqual([doomedContent]);
      expect(announced(FileRemovedEvent)).toEqual(sorted([doomed.fileId, doomed.variantId]));
    });

    it('agrees with the forget path: the file a message still uses is kept, and the content still goes', async () => {
      const photo = await storedPhoto('Trip photo');
      const photoBefore = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file');

      await message(attachmentsOf(photo.fileId));

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await contentExists(content)).toBe(false);
      expect(await footprint(photo)).toEqual(photoBefore);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(announced(FileRemovedEvent)).toEqual([]);
    });

    it('deletes content that wraps no stored file as before, without asking the object store', async () => {
      const photo = await storedPhoto('Trip photo');
      const photoBefore = await footprint(photo);
      const track = await wrapper('spotify:track:4uLU6hMCjMI75M1A2tKUQC', null);
      const uri = await wrapper(photo.fileId, 'external_uri');

      await expect(contents.remove(owner, track)).resolves.toBe(true);
      await expect(contents.remove(owner, uri)).resolves.toBe(true);
      // And a service built without a store still deletes content that has no stored bytes.
      const plain = await wrapper('not-a-uuid-1234', 'file');

      await expect(contentsWithoutStore.remove(owner, plain)).resolves.toBe(true);

      expect(await contentExists(track)).toBe(false);
      expect(await contentExists(uri)).toBe(false);
      expect(await contentExists(plain)).toBe(false);
      expect(await footprint(photo)).toEqual(photoBefore);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(announced(ContentRemovedEvent)).toEqual(sorted([track, uri, plain]));
      expect(announced(FileRemovedEvent)).toEqual([]);
    });

    it('never touches a file that is somebody else’s, whoever the content that names it belongs to', async () => {
      const theirs = await fileRow('Their photo', strangerId);
      const theirNode = await fileNode(theirs.id, 'Their photo', strangerId);
      const mine = await wrapper(theirs.id, 'file');

      await expect(contents.remove(owner, mine)).resolves.toBe(true);

      expect(await contentExists(mine)).toBe(false);
      expect(await fileExists(theirs.id)).toBe(true);
      expect(await nodeExists(theirNode)).toBe(true);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(announced(FileRemovedEvent)).toEqual([]);
    });

    it('answers false for somebody else’s content, and leaves it and its file alone', async () => {
      const theirs = await fileRow('Their photo', strangerId);
      const theirContent = await wrapper(theirs.id, 'file', { forUser: strangerId });

      await expect(contents.remove(owner, theirContent)).resolves.toBe(false);

      expect(await contentExists(theirContent)).toBe(true);
      expect(await fileExists(theirs.id)).toBe(true);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(published).toEqual([]);
    });

    it('is safe to repeat: the second delete answers false and touches nothing', async () => {
      const doomed = await storedPhoto('Trip photo');
      const control = await storedPhoto('Shopping list photo');
      const controlBefore = await footprint(control);
      const content = await wrapper(doomed.fileId, 'file');

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      objectCalls.length = 0;
      published.length = 0;
      storage.deleteObjects.mockClear();

      await expect(contents.remove(owner, content)).resolves.toBe(false);

      expect(await footprint(doomed)).toEqual(EMPTY);
      expect(await footprint(control)).toEqual(controlBefore);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(published).toEqual([]);
    });

    it('refuses a photo whose bytes it has nowhere to delete from, before it changes anything', async () => {
      const stored = await storedPhoto('Trip photo');
      const storedBefore = await footprint(stored);
      const content = await wrapper(stored.fileId, 'file');

      await expect(contentsWithoutStore.remove(owner, content)).rejects.toThrow(/no object store/);

      expect(await contentExists(content)).toBe(true);
      expect(await footprint(stored)).toEqual(storedBefore);
      expect(published).toEqual([]);
    });

    it('deletes the item when the object store fails afterwards, and leaves its objects queued for the sweep', async () => {
      const stored = await storedPhoto('Trip photo');
      const content = await wrapper(stored.fileId, 'file');
      const keys = sorted([stored.originalKey, stored.variantKey]);

      deleteObjectsImpl = async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
      };

      // The rows are gone and committed; the bytes are what is left, and they are not forgotten.
      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await contentExists(content)).toBe(false);
      expect(await footprint(stored)).toEqual(EMPTY);
      expect(await queued(keys)).toEqual([
        expect.objectContaining({
          object_key: keys[0],
          attempts: 1,
          last_error: expect.stringContaining('ECONNREFUSED'),
        }),
        expect.objectContaining({
          object_key: keys[1],
          attempts: 1,
          last_error: expect.stringContaining('ECONNREFUSED'),
        }),
      ]);

      // The store comes back, and the sweep deletes them.
      deleteObjectsImpl = async () => undefined;
      objectCalls.length = 0;

      expect(await sweep(keys)).toEqual({ deleted: 2, skipped: 0, pending: 0, errors: [] });
      expect(objectCalls).toEqual([{ bucket: BUCKET, keys }]);
      expect(await queued(keys)).toEqual([]);
    });

    it('loses no bytes when the delete fails after the bytes step: the rows come back and no object was touched', async () => {
      const stored = await storedPhoto('Trip photo');
      const content = await wrapper(stored.fileId, 'file');
      const storedBefore = await footprint(stored);

      // `ci.users.entity_id` references ci.entities with no ON DELETE action, so the delete of the File node, the
      // last thing the transaction does after the objects are queued, is refused.
      await dataSource.query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [stored.nodeId, strangerId]);

      const failure = await contents.remove(owner, content).catch((error: unknown) => error);

      expect(sqlState(failure)).toBe('23503');
      expect(failure).not.toBeInstanceOf(StoredObjectsDeletedError);
      // Nothing was deleted from the store, and nothing is queued: the queue rows went back with the rest.
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(await queued([stored.originalKey, stored.variantKey])).toEqual([]);
      expect(await contentExists(content)).toBe(true);
      expect(await footprint(stored)).toEqual(storedBefore);
      expect(published).toEqual([]);

      // Once nothing refuses, deleting again finishes it.
      await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = $1', [strangerId]);

      await expect(contents.remove(owner, content)).resolves.toBe(true);
      expect(await footprint(stored)).toEqual(EMPTY);
      expect(deletedKeys()).toEqual(sorted([stored.originalKey, stored.variantKey]));
    });

    it('takes the edges and ledger rows of a file-backed item with it', async () => {
      const photo = await storedPhoto('Trip photo');
      const content = await wrapper(photo.fileId, 'file');
      const person = await node('Person', 'Trip companion');

      await edge(person, content, 'DEPICTED_IN');
      await edge(content, person, 'SHOWS');
      await dataSource.query(
        `INSERT INTO ci.record_sources (user_id, record_table, record_id, source_type, source_system, source_id)
         VALUES ($1, 'content', $2, 'ci.import', 'wrapped_file_spec', $3)`,
        [ownerId, content, `content-${content}`],
      );

      const edgesOf = async () =>
        Number(
          (
            await dataSource.query(
              'SELECT count(*) FROM ci.relationships WHERE from_entity_id = $1 OR to_entity_id = $1',
              [content],
            )
          )[0].count,
        );
      const ledgerOf = async () =>
        Number(
          (
            await dataSource.query(
              `SELECT count(*) FROM ci.record_sources WHERE record_table = 'content' AND record_id = $1`,
              [content],
            )
          )[0].count,
        );

      expect([await edgesOf(), await ledgerOf()]).toEqual([2, 1]);

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect([await edgesOf(), await ledgerOf()]).toEqual([0, 0]);
      expect(await nodeExists(person)).toBe(true);
    });

    it('keeps a file that another item wraps with its id in capitals', async () => {
      const photo = await storedPhoto('Trip photo');
      const photoBefore = await footprint(photo);
      const lower = await wrapper(photo.fileId, 'file');
      const upper = await wrapper(photo.fileId.toUpperCase(), 'file');

      await expect(contents.remove(owner, lower)).resolves.toBe(true);

      // The other row still wraps the file, in capitals, and so still shows it: the file stays.
      expect(await contentExists(upper)).toBe(true);
      expect(await footprint(photo)).toEqual(photoBefore);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(await queued([photo.originalKey, photo.variantKey])).toEqual([]);

      // And the forget path judges it the same way, and names the row in capitals as the one that keeps it.
      const second = await wrapper(photo.fileId, 'file');
      const purged = await contents.purge(owner, [second]);

      expect(purged.files.kept).toEqual([
        expect.objectContaining({
          fileId: photo.fileId,
          usedBy: expect.objectContaining({ contentIds: [upper] }),
        }),
      ]);
      expect(await footprint(photo)).toEqual(photoBefore);
    });

    it('deletes the file when the last item, named in capitals, goes', async () => {
      const photo = await storedPhoto('Trip photo');
      const upper = await wrapper(photo.fileId.toUpperCase(), 'file');

      await expect(contents.remove(owner, upper)).resolves.toBe(true);
      expect(await footprint(photo)).toEqual(EMPTY);
      expect(deletedKeys()).toEqual(sorted([photo.originalKey, photo.variantKey]));
    });
  });

  // ── a phone capture: its event goes with the photo ────────────────────────

  describe('deleting a captured photo from the app (remove)', () => {
    /**
     * The `media` event `CaptureContentListener` makes for a capture, built by its own builder. It names the
     * file only through `metadata.FileId`; `ci.files.event_id` stays empty, as it does for a real capture.
     */
    async function captureEvent(
      photo: Pick<Photo, 'fileId'>,
      filename: string,
      hash: string,
    ): Promise<string> {
      const input = captureEventInput(
        { id: photo.fileId, filename, contentType: 'image/jpeg', hash } as never,
        { at: DINNER_AT, source: 'Device' },
        null,
      );
      const [created] = await calendar.create(owner, input);

      seeded.push(created.id);

      return created.id;
    }

    it('purges the event the capture made for the photo', async () => {
      const photo = await storedPhoto('IMG_capture.jpg');
      const eventId = await captureEvent(photo, 'IMG_capture.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId, title: 'IMG_capture.jpg' });

      expect(await eventExists(eventId)).toBe(true);

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await footprint(photo)).toEqual(EMPTY);
      // The event is gone with its node and search was told, as for any purged event.
      expect(await eventExists(eventId)).toBe(false);
      expect(await nodeExists(eventId)).toBe(false);
      expect(announced(EventRemovedEvent)).toEqual([eventId]);
    });

    it('keeps the capture event when the photo is kept because a message still uses it', async () => {
      const photo = await storedPhoto('IMG_shared.jpg');
      const eventId = await captureEvent(photo, 'IMG_shared.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });

      await message(attachmentsOf(photo.fileId));

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(true);
      expect(await eventExists(eventId)).toBe(true);
      expect(announced(EventRemovedEvent)).toEqual([]);
    });

    it('keeps the capture event while other content still hangs off it', async () => {
      const photo = await storedPhoto('IMG_twice.jpg');
      const other = await storedPhoto('IMG_other.jpg');
      const eventId = await captureEvent(photo, 'IMG_twice.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });
      const otherContent = await wrapper(other.fileId, 'file', { eventId });

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
      expect(await contentExists(otherContent)).toBe(true);
    });

    it('leaves an event that no capture made, even one that names the deleted file', async () => {
      const photo = await storedPhoto('IMG_imported.jpg');
      const [imported] = await calendar.create(owner, {
        title: 'IMG_imported.jpg',
        start_time: DINNER_AT,
        event_type: 'media',
        metadata: { kind: 'capture.photo', FileId: photo.fileId },
      });
      seeded.push(imported.id);
      const content = await wrapper(photo.fileId, 'file', { eventId: imported.id });

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(imported.id)).toBe(true);
    });

    it('leaves the capture event when the deleted item wrapped no stored file', async () => {
      const photo = await storedPhoto('IMG_nostore.jpg');
      const eventId = await captureEvent(photo, 'IMG_nostore.jpg', `sha-${uuidv4()}`);
      const plainContent = await wrapper('not-a-uuid-5678', 'file', { eventId });

      // Nothing wraps a stored file here, so no file goes and the event stays whoever deletes it.
      await expect(contents.remove(owner, plainContent)).resolves.toBe(true);

      expect(await eventExists(eventId)).toBe(true);
      expect(await fileExists(photo.fileId)).toBe(true);
    });

    it('keeps the capture event when someone linked it to a person by hand', async () => {
      const photo = await storedPhoto('IMG_with_a_friend.jpg');
      const eventId = await captureEvent(photo, 'IMG_with_a_friend.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });
      const friend = await node('Person', 'A friend');

      // What the person page's "Add relationship" writes: an edge with no `derived_from`.
      await edge(friend, eventId, 'ATTENDED');

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
      expect(await edgeExists(eventId)).toBe(true);
      expect(announced(EventRemovedEvent)).toEqual([]);
    });

    it('still purges the capture event when the only links to it are ones the graph derived', async () => {
      const photo = await storedPhoto('IMG_geotagged.jpg');
      const eventId = await captureEvent(photo, 'IMG_geotagged.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });
      const place = await node('Location', 'Where it was taken');

      await derivedEdge(content, eventId, 'DOCUMENTS', 'content.event_id');
      await derivedEdge(eventId, place, 'LOCATED_AT', 'events.location_entity_id');

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await eventExists(eventId)).toBe(false);
      expect(await edgeExists(eventId)).toBe(false);
      // The place is a record in its own right and stays.
      expect(await nodeExists(place)).toBe(true);
    });

    it('keeps the capture event when people are on it', async () => {
      const photo = await storedPhoto('IMG_at_the_table.jpg');
      const eventId = await captureEvent(photo, 'IMG_at_the_table.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });
      const friend = await node('Person', 'Someone at the table');

      await dataSource.query(
        'UPDATE ci.events SET participant_entity_ids = ARRAY[$2::uuid] WHERE event_id = $1',
        [eventId, friend],
      );

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
    });

    it('leaves an event a client posted to /v1/events, which is stamped capture too', async () => {
      const photo = await storedPhoto('IMG_posted.jpg');
      // What `POST /v1/events` writes for a client that sends no source_type: `capture`, the client's kind
      // as the event type, no category, and the client's payload as the metadata.
      const identity = adoptIngestIdentity('browser-extension', uuidv4());
      const [posted] = await calendar.create(owner, {
        title: 'Saved from the browser',
        start_time: DINNER_AT,
        event_type: 'saved_image',
        source_type: 'capture',
        source_system: identity.system,
        source_id: identity.id,
        metadata: { kind: 'saved_image', FileId: photo.fileId },
      });
      seeded.push(posted.id);
      const content = await wrapper(photo.fileId, 'file', { eventId: posted.id });

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(posted.id)).toBe(true);
      expect(announced(EventRemovedEvent)).toEqual([]);
    });

    it('keeps the capture event when someone nested another event under it', async () => {
      const photo = await storedPhoto('IMG_the_party.jpg');
      const eventId = await captureEvent(photo, 'IMG_the_party.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });
      const speeches = await event('Speeches');

      // What `update` writes: `parent_event_id` is set by an update alone.
      await dataSource.query('UPDATE ci.events SET parent_event_id = $1 WHERE event_id = $2', [
        eventId,
        speeches,
      ]);

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
      const [{ parent }] = await dataSource.query(
        'SELECT parent_event_id AS parent FROM ci.events WHERE event_id = $1',
        [speeches],
      );
      expect(parent).toBe(eventId);
    });

    it('still purges the capture event when the only hand-made link to it was retired', async () => {
      const photo = await storedPhoto('IMG_unlinked.jpg');
      const eventId = await captureEvent(photo, 'IMG_unlinked.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });
      const friend = await node('Person', 'Not there after all');

      await edge(friend, eventId, 'ATTENDED');
      await dataSource.query(
        'UPDATE ci.relationships SET is_active = FALSE WHERE from_entity_id = $1 AND to_entity_id = $2',
        [friend, eventId],
      );

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await eventExists(eventId)).toBe(false);
      expect(await edgeExists(eventId)).toBe(false);
      expect(announced(EventRemovedEvent)).toEqual([eventId]);
    });

    it('keeps the capture event when an import delivered the same event too', async () => {
      const photo = await storedPhoto('IMG_also_imported.jpg');
      const eventId = await captureEvent(photo, 'IMG_also_imported.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });

      await dataSource.query(
        `INSERT INTO ci.record_sources (user_id, record_table, record_id, source_type, source_system, source_id)
         VALUES ($1, 'events', $2, 'import', 'file', $3)`,
        [ownerId, eventId, `sha256:${uuidv4()}`],
      );

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
    });

    it('keeps the capture event when someone renamed it', async () => {
      const photo = await storedPhoto('IMG_renamed.jpg');
      const eventId = await captureEvent(photo, 'IMG_renamed.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });

      await calendar.update(owner, eventId, { title: 'Dinner at the harbour' });

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
      expect(announced(EventRemovedEvent)).toEqual([]);
    });

    it('keeps the capture event when someone wrote a description on it', async () => {
      const photo = await storedPhoto('IMG_described.jpg');
      const eventId = await captureEvent(photo, 'IMG_described.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });

      // The event page sends the title back with every save.
      await calendar.update(owner, eventId, {
        title: 'IMG_described.jpg',
        description: 'The table by the window',
      });

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
      expect(announced(EventRemovedEvent)).toEqual([]);
    });

    it('still purges the capture event after a save that changed nothing on it', async () => {
      const photo = await storedPhoto('IMG_saved.jpg');
      const eventId = await captureEvent(photo, 'IMG_saved.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });

      // The title as it is and an emptied description: what the event page sends when nothing was typed.
      await calendar.update(owner, eventId, { title: 'IMG_saved.jpg', description: '  ' });

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await eventExists(eventId)).toBe(false);
      expect(announced(EventRemovedEvent)).toEqual([eventId]);
    });

    it('keeps the capture event when someone moved it to another time', async () => {
      const photo = await storedPhoto('IMG_moved.jpg');
      const eventId = await captureEvent(photo, 'IMG_moved.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });

      await dataSource.query(
        `UPDATE ci.events SET start_time = start_time + interval '1 hour', last_moved_at = now() WHERE event_id = $1`,
        [eventId],
      );

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
    });

    it('keeps the capture event when someone tagged it', async () => {
      const photo = await storedPhoto('IMG_tagged.jpg');
      const eventId = await captureEvent(photo, 'IMG_tagged.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(photo.fileId, 'file', { eventId });
      const [{ id: tag }]: Array<{ id: string }> = await dataSource.query(
        `INSERT INTO ci_search.tags (id, label, user_id) VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
        [`capture-spec-${uuidv4()}`, ownerId],
      );

      await dataSource.query(
        `INSERT INTO ci_search.entity_tag (entity_type, entity_id, tag_id) VALUES ('event', $1, $2)`,
        [eventId, tag],
      );

      await expect(contents.remove(owner, content)).resolves.toBe(true);

      expect(await fileExists(photo.fileId)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
    });

    it('never purges another account’s event, even one the deleted item hung off', async () => {
      const stranger = { userId: strangerId } as UserServiceContext;
      const theirs = await fileRow('IMG_theirs.jpg', strangerId);
      // The owner's capture event, naming the stranger's file, with the stranger's item hanging off it.
      const eventId = await captureEvent({ fileId: theirs.id }, 'IMG_theirs.jpg', `sha-${uuidv4()}`);
      const content = await wrapper(theirs.id, 'file', { forUser: strangerId, eventId });

      await expect(contents.remove(stranger, content)).resolves.toBe(true);

      expect(await fileExists(theirs.id)).toBe(false);
      expect(await eventExists(eventId)).toBe(true);
      expect(announced(EventRemovedEvent)).toEqual([]);
    });
  });

  // ── an event: its photos go with it ───────────────────────────────────────

  describe('purging an event', () => {
    it('purges only the events its guard answers, decided while they are locked', async () => {
      const kept = await event('Kept by the guard');
      const gone = await event('Let go by the guard');
      const [theirs] = await calendar.create({ userId: strangerId } as UserServiceContext, {
        title: 'Someone else’s',
        start_time: DINNER_AT,
      });
      const asked: string[][] = [];
      let keyShare: string | undefined;

      const purged = await calendar.purge(owner, [kept, gone, theirs.id], {
        onlyIf: async (_manager, ids) => {
          asked.push(sorted(ids));
          // What a row that names the event with a foreign key needs, from another connection: refused
          // while the purge holds its lock, so nothing can be linked to the event after this answers.
          keyShare = await dataSource
            .query('SELECT event_id FROM ci.events WHERE event_id = $1 FOR KEY SHARE NOWAIT', [gone])
            .then(
              () => 'granted',
              (error: Error) => error.message,
            );

          return ids.filter((id) => id === gone);
        },
      });

      // Only the caller's own events reach the guard.
      expect(asked).toEqual([sorted([kept, gone])]);
      expect(keyShare).toMatch(/could not obtain lock/);
      expect(purged.eventIds).toEqual([gone]);
      expect(await eventExists(gone)).toBe(false);
      expect(await eventExists(kept)).toBe(true);
      expect(await eventExists(theirs.id)).toBe(true);
      expect(announced(EventRemovedEvent)).toEqual([gone]);
    });

    it('removes the files its content wraps, with everything that points at them, and leaves another event’s photo alone', async () => {
      const trip = await event('Trip');
      const other = await event('Dinner');
      const first = await storedPhoto('Trip photo one');
      const second = await storedPhoto('Trip photo two');
      const control = await storedPhoto('Dinner photo');
      const controlBefore = await footprint(control);

      await wrapper(first.fileId, 'file', { eventId: trip });
      await wrapper(second.fileId, null, { eventId: trip });
      const controlContent = await wrapper(control.fileId, 'file', { eventId: other });

      expectEveryTableTouched(await footprint(first));
      expectEveryTableTouched(await footprint(second));

      published.length = 0;

      const purged = await calendar.purge(owner, [trip]);

      expect(purged.eventIds).toEqual([trip]);
      expect(purged.contentIds).toHaveLength(2);
      expect(sorted(purged.files.wrappedFileIds)).toEqual(sorted([first.fileId, second.fileId]));
      expect(purged.files).toMatchObject({ deletedObjects: 4, keptObjects: 0, kept: [] });
      expect(await eventExists(trip)).toBe(false);
      expect(await footprint(first)).toEqual(EMPTY);
      expect(await footprint(second)).toEqual(EMPTY);
      expect(deletedKeys()).toEqual(
        sorted([first.originalKey, first.variantKey, second.originalKey, second.variantKey]),
      );
      // The other event, its content and its photo did not move.
      expect(await eventExists(other)).toBe(true);
      expect(await contentExists(controlContent)).toBe(true);
      expect(await footprint(control)).toEqual(controlBefore);
    });

    it('removes a file that is linked straight to the event, which no content row wraps', async () => {
      // A CI-Capture screenshot: `ci.files.event_id` is `ON DELETE SET NULL`, so the foreign key alone would
      // null the link and keep the file. The user decided it goes with its event.
      const screen = await event('Screen');
      const elsewhere = await event('Another screen');
      const shot = await storedPhoto('Screenshot', { eventId: screen });
      const control = await storedPhoto('Other screenshot', { eventId: elsewhere });
      const controlBefore = await footprint(control);

      expectEveryTableTouched(await footprint(shot));

      const purged = await calendar.purge(owner, [screen]);

      expect(purged.files).toMatchObject({
        wrappedFileIds: [shot.fileId],
        fileIds: sorted([shot.fileId, shot.variantId]),
        deletedObjects: 2,
        kept: [],
      });
      expect(await footprint(shot)).toEqual(EMPTY);
      expect(deletedKeys()).toEqual(sorted([shot.originalKey, shot.variantKey]));
      expect(await footprint(control)).toEqual(controlBefore);
      expect(await fileExists(control.fileId)).toBe(true);
    });

    it('takes a file once when it is both wrapped by the event’s content and linked to the event', async () => {
      const trip = await event('Trip');
      const photo = await storedPhoto('Trip photo', { eventId: trip });

      await wrapper(photo.fileId, 'file', { eventId: trip });

      const purged = await calendar.purge(owner, [trip]);

      expect(purged.files.wrappedFileIds).toEqual([photo.fileId]);
      expect(purged.files.deletedObjects).toBe(2);
      expect(objectCalls).toHaveLength(1);
      expect(await footprint(photo)).toEqual(EMPTY);
    });

    it('does not take a file that is somebody else’s, even when it is linked to the caller’s event', async () => {
      const trip = await event('Trip');
      const theirs = await fileRow('Their photo', strangerId, { eventId: trip });

      const purged = await calendar.purge(owner, [trip]);

      expect(purged.eventIds).toEqual([trip]);
      expect(purged.files.wrappedFileIds).toEqual([]);
      expect(await fileExists(theirs.id)).toBe(true);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });

    it('leaves a file alone when it is not wrapped by the event’s content and not linked to it', async () => {
      const trip = await event('Trip');
      const unrelated = await storedPhoto('Unrelated photo');
      const unrelatedBefore = await footprint(unrelated);

      const purged = await calendar.purge(owner, [trip]);

      expect(purged.files.wrappedFileIds).toEqual([]);
      expect(await footprint(unrelated)).toEqual(unrelatedBefore);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });

    it('does nothing about files for an event that does not exist', async () => {
      expect((await calendar.purge(owner, [uuidv7()])).files.wrappedFileIds).toEqual([]);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });
  });

  // ── a file that something else uses ───────────────────────────────────────

  describe('a file that something else still uses is kept, and the purge says what keeps it', () => {
    /** The file is untouched, row for row, and the purge asked the object store for nothing. */
    async function expectKept(photo: Photo, before: Record<string, number>): Promise<void> {
      expect(await footprint(photo)).toEqual(before);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    }

    it('keeps it while another content row wraps it, and deletes it with the last one', async () => {
      // The same bytes arrive twice, as two content rows, and an upload dedupes them onto one file.
      const photo = await storedPhoto('Forwarded photo');
      const before = await footprint(photo);
      const first = await wrapper(photo.fileId, 'file', { title: 'From the first message' });
      const second = await wrapper(photo.fileId, 'file', { title: 'From the second message' });

      const one = await contents.purge(owner, [first]);

      expect(one.contentIds).toEqual([first]);
      expect(one.files).toMatchObject({ wrappedFileIds: [], fileIds: [], deletedObjects: 0 });
      expect(one.files.kept).toEqual([
        {
          fileId: photo.fileId,
          nodeId: photo.nodeId,
          usedBy: { contentIds: [second], messageIds: [], chatMessageIds: [], eventId: null },
        },
      ]);
      await expectKept(photo, before);
      // The wrapper that was named is gone, and the other is as it was.
      expect(await contentExists(first)).toBe(false);
      expect(await contentExists(second)).toBe(true);

      // Forgetting the last one finishes what the first could not: the order they go in does not matter.
      const two = await contents.purge(owner, [second]);

      expect(two.files).toMatchObject({ wrappedFileIds: [photo.fileId], kept: [] });
      expect(await footprint(photo)).toEqual(EMPTY);
      expect(deletedKeys()).toEqual(sorted([photo.originalKey, photo.variantKey]));
    });

    it('deletes it, once, when every content row that wraps it is named in the same call', async () => {
      const photo = await storedPhoto('Forwarded photo');
      const first = await wrapper(photo.fileId, 'file');
      const second = await wrapper(photo.fileId, null);

      const purged = await contents.purge(owner, [first, second]);

      expect(purged.files).toMatchObject({ wrappedFileIds: [photo.fileId], kept: [], deletedObjects: 2 });
      expect(await footprint(photo)).toEqual(EMPTY);
      expect(objectCalls).toHaveLength(1);
    });

    it('is not kept by a content row marked as a URI that holds its id, which is never a file', async () => {
      const photo = await storedPhoto('Trip photo');
      const content = await wrapper(photo.fileId, 'file');

      await wrapper(photo.fileId, 'external_uri');

      const purged = await contents.purge(owner, [content]);

      expect(purged.files).toMatchObject({ wrappedFileIds: [photo.fileId], kept: [] });
      expect(await footprint(photo)).toEqual(EMPTY);
    });

    it('keeps it for a message whose attachments name it, and names the message', async () => {
      // On a real corpus this is the common case: 722 of the 739 files a content row wraps are also attached to
      // a message. The message was not named, and loses nothing it still shows.
      const photo = await storedPhoto('Photo in a message');
      const before = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file');
      const text = await message(attachmentsOf(photo.fileId));

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.kept).toEqual([
        {
          fileId: photo.fileId,
          nodeId: photo.nodeId,
          usedBy: { contentIds: [], messageIds: [text], chatMessageIds: [], eventId: null },
        },
      ]);
      await expectKept(photo, before);
      // The message is exactly as it was, and still names the file.
      expect(
        await dataSource.query('SELECT attachments FROM ci.communications WHERE id = $1', [text]),
      ).toEqual([{ attachments: [{ type: 'file', id: photo.fileId }] }]);
    });

    it('keeps it for a message that names it in a shape the importer does not write', async () => {
      // `attachments` is free-form JSON from the API, so the id is looked for anywhere in it. The cost of a
      // shape nobody expected is a file that stays, not a message that loses its attachment.
      const photo = await storedPhoto('Photo in a message');
      const before = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file');
      const text = await message([{ fileId: photo.fileId }, { media: { ref: photo.fileId } }]);

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.kept).toMatchObject([{ usedBy: { messageIds: [text] } }]);
      await expectKept(photo, before);
    });

    it('is not kept by a message that names a different file, and each file is judged on its own', async () => {
      const kept = await storedPhoto('Photo in a message');
      const doomed = await storedPhoto('Photo nobody else has');
      const keptBefore = await footprint(kept);
      const keptContent = await wrapper(kept.fileId, 'file');
      const doomedContent = await wrapper(doomed.fileId, 'file');

      // Names one of the two, and a decoy that shares a prefix with the other.
      const text = await message([
        ...(attachmentsOf(kept.fileId) as unknown[]),
        { type: 'file', id: `${doomed.fileId.slice(0, 20)}${'0'.repeat(16)}` },
      ]);
      // An empty message and one with something else are no reason to keep anything.
      await message([]);
      await message(attachmentsOf(uuidv7()));

      const purged = await contents.purge(owner, [keptContent, doomedContent]);

      expect(purged.files.wrappedFileIds).toEqual([doomed.fileId]);
      expect(purged.files.kept).toMatchObject([{ fileId: kept.fileId, usedBy: { messageIds: [text] } }]);
      expect(await footprint(doomed)).toEqual(EMPTY);
      expect(await footprint(kept)).toEqual(keptBefore);
      expect(deletedKeys()).toEqual(sorted([doomed.originalKey, doomed.variantKey]));
    });

    it('keeps it for a message that carries its id in a URL, or in capitals', async () => {
      // Every uuid anywhere in the attachments counts, because the column is free-form and a URL that carries the
      // id still shows the file. Ids are compared without regard to case.
      const inUrl = await storedPhoto('Photo linked by URL');
      const inCapitals = await storedPhoto('Photo named in capitals');
      const urlBefore = await footprint(inUrl);
      const capitalsBefore = await footprint(inCapitals);
      const urlContent = await wrapper(inUrl.fileId, 'file');
      const capitalsContent = await wrapper(inCapitals.fileId, 'file');
      const byUrl = await message([{ url: `https://example.invalid/files/${inUrl.fileId}/content` }]);
      const byCapitals = await message([{ id: inCapitals.fileId.toUpperCase() }]);

      const purged = await contents.purge(owner, [urlContent, capitalsContent]);

      expect(purged.files.wrappedFileIds).toEqual([]);
      expect(sorted(purged.files.kept.map((kept) => kept.fileId))).toEqual(
        sorted([inUrl.fileId, inCapitals.fileId]),
      );
      expect(purged.files.kept.find((kept) => kept.fileId === inUrl.fileId)?.usedBy.messageIds).toEqual([
        byUrl,
      ]);
      expect(purged.files.kept.find((kept) => kept.fileId === inCapitals.fileId)?.usedBy.messageIds).toEqual([
        byCapitals,
      ]);
      await expectKept(inUrl, urlBefore);
      await expectKept(inCapitals, capitalsBefore);
    });

    it('names each message once, and against every file it carries, however many times it carries it', async () => {
      const first = await storedPhoto('First photo');
      const second = await storedPhoto('Second photo');
      const firstContent = await wrapper(first.fileId, 'file');
      const secondContent = await wrapper(second.fileId, 'file');
      // One message carries both, the first twice over, and another carries only the second.
      const both = await message([
        { type: 'file', id: first.fileId },
        { type: 'file', id: first.fileId },
        { type: 'file', id: second.fileId },
      ]);
      const onlySecond = await message(attachmentsOf(second.fileId));

      const purged = await contents.purge(owner, [firstContent, secondContent]);

      const usedBy = (fileId: string) => purged.files.kept.find((kept) => kept.fileId === fileId)?.usedBy;

      expect(usedBy(first.fileId)?.messageIds).toEqual([both]);
      expect(usedBy(second.fileId)?.messageIds).toEqual(sorted([both, onlySecond]));
    });

    it('keeps it for a chat message that attaches it, which would lose the attachment', async () => {
      const photo = await storedPhoto('Photo in a chat');
      const before = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file');
      const chat = await chatAttachment(photo.fileId);

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.kept).toEqual([
        {
          fileId: photo.fileId,
          nodeId: photo.nodeId,
          usedBy: { contentIds: [], messageIds: [], chatMessageIds: [chat], eventId: null },
        },
      ]);
      await expectKept(photo, before);
      expect(await exists('SELECT count(*) FROM ci.message_files WHERE message_id = $1', chat)).toBe(true);
    });

    it('keeps it for an event that is not being forgotten, which it is linked to', async () => {
      const staying = await event('Stays');
      const photo = await storedPhoto('Event photo', { eventId: staying });
      const before = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file');

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.kept).toMatchObject([{ fileId: photo.fileId, usedBy: { eventId: staying } }]);
      await expectKept(photo, before);
    });

    it('keeps a whole file when something still shows its preview', async () => {
      // A preview is deleted with its original by cascade, so a record that still wraps the preview keeps the
      // original too, or the cascade would take the preview out from under it.
      const photo = await storedPhoto('Trip photo');
      const before = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file');
      const showsPreview = await wrapper(photo.variantId, 'file');

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.kept).toMatchObject([
        { fileId: photo.fileId, usedBy: { contentIds: [showsPreview] } },
      ]);
      await expectKept(photo, before);
    });

    it('deletes a preview that something else wraps, when only the preview is what was wrapped', async () => {
      const photo = await storedPhoto('Trip photo');
      const content = await wrapper(photo.variantId, 'file');

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.wrappedFileIds).toEqual([photo.variantId]);
      expect(await fileExists(photo.variantId)).toBe(false);
      expect(await fileExists(photo.fileId)).toBe(true);
      expect(deletedKeys()).toEqual([photo.variantKey]);
    });

    it('preserves foreign and ownerless references without disclosing their identifiers', async () => {
      const photo = await storedPhoto('Trip photo');
      const before = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file');
      const theirs = await wrapper(photo.fileId, 'file', { forUser: strangerId });
      const legacy = await wrapper(photo.fileId, 'file', { forUser: null });

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.kept).toMatchObject([
        { fileId: photo.fileId, usedBy: { contentIds: [], unlistedReference: true } },
      ]);
      expect(await contentExists(theirs)).toBe(true);
      expect(await contentExists(legacy)).toBe(true);
      expect(await contentExists(content)).toBe(false);
      expect(JSON.stringify(purged)).not.toContain(theirs);
      expect(JSON.stringify(purged)).not.toContain(legacy);
      await expectKept(photo, before);
    });

    it('is not kept by records that merely mention it: an observation, a receipt, a summary and a link preview', async () => {
      const photo = await storedPhoto('Photo of a kettle');
      const content = await wrapper(photo.fileId, 'file');
      const [{ observation_id: observationId }] = await dataSource.query(
        `INSERT INTO ci.object_observations (user_id, observed_at, label, file_id)
         VALUES ($1, now(), 'a kettle', $2) RETURNING observation_id`,
        [ownerId, photo.fileId],
      );
      const [{ receipt_id: receiptId }] = await dataSource.query(
        `INSERT INTO ci.receipts (user_id, source_file_id) VALUES ($1, $2) RETURNING receipt_id`,
        [ownerId, photo.fileId],
      );
      const [{ summary_id: summaryId }] = await dataSource.query(
        `INSERT INTO ci.summaries (user_id, period_start, period_end, period_type, source_types, related_files_ids)
         VALUES ($1, now(), now(), 'daily', ARRAY['wrapped_file_spec'], ARRAY[$2]::uuid[]) RETURNING summary_id`,
        [ownerId, photo.fileId],
      );
      const [{ id: unfurlId }] = await dataSource.query(
        `INSERT INTO ci.unfurls (user_id, resolve_key, resolver, status, poster_file_id)
         VALUES ($1, $2, 'spec', 'ok', $3) RETURNING id`,
        [ownerId, `https://example.invalid/${photo.fileId}`, photo.fileId],
      );

      const purged = await contents.purge(owner, [content]);

      expect(purged.files).toMatchObject({ wrappedFileIds: [photo.fileId], kept: [] });
      expect(await footprint(photo)).toEqual(EMPTY);
      // The records are their own, and the file purge leaves them as it found them: still naming a file that is gone.
      expect(
        await dataSource.query('SELECT file_id FROM ci.object_observations WHERE observation_id = $1', [
          observationId,
        ]),
      ).toEqual([{ file_id: photo.fileId }]);
      expect(
        await dataSource.query('SELECT source_file_id FROM ci.receipts WHERE receipt_id = $1', [receiptId]),
      ).toEqual([{ source_file_id: photo.fileId }]);
      expect(
        await dataSource.query('SELECT related_files_ids FROM ci.summaries WHERE summary_id = $1', [
          summaryId,
        ]),
      ).toEqual([{ related_files_ids: [photo.fileId] }]);
      // The link preview stays, and loses its poster, which is what the foreign key says.
      expect(
        await dataSource.query('SELECT poster_file_id FROM ci.unfurls WHERE id = $1', [unfurlId]),
      ).toEqual([{ poster_file_id: null }]);
    });

    it('keeps a photo that an event shares with a message, and still deletes the event and its content', async () => {
      const trip = await event('Trip');
      const photo = await storedPhoto('Trip photo');
      const before = await footprint(photo);
      const content = await wrapper(photo.fileId, 'file', { eventId: trip });
      const text = await message(attachmentsOf(photo.fileId));

      const purged = await calendar.purge(owner, [trip]);

      expect(purged.eventIds).toEqual([trip]);
      expect(purged.contentIds).toEqual([content]);
      expect(purged.files.kept).toMatchObject([
        { fileId: photo.fileId, nodeId: photo.nodeId, usedBy: { messageIds: [text] } },
      ]);
      expect(await eventExists(trip)).toBe(false);
      expect(await contentExists(content)).toBe(false);
      await expectKept(photo, before);
    });

    it('keeps a photo that two events share until the second goes, and then deletes it', async () => {
      const first = await event('First trip');
      const second = await event('Second trip');
      const photo = await storedPhoto('Shared trip photo');

      await wrapper(photo.fileId, 'file', { eventId: first });
      await wrapper(photo.fileId, 'file', { eventId: second });

      const one = await calendar.purge(owner, [first]);

      expect(one.files.wrappedFileIds).toEqual([]);
      expect(one.files.kept).toHaveLength(1);
      expect(await fileExists(photo.fileId)).toBe(true);

      const two = await calendar.purge(owner, [second]);

      expect(two.files).toMatchObject({ wrappedFileIds: [photo.fileId], kept: [] });
      expect(await footprint(photo)).toEqual(EMPTY);
    });

    it('keeps a file that is linked to an event being forgotten, and wrapped by content that is not', async () => {
      const trip = await event('Trip');
      const photo = await storedPhoto('Trip photo', { eventId: trip });
      const before = await footprint(photo);
      const stays = await wrapper(photo.fileId, 'file');

      const purged = await calendar.purge(owner, [trip]);

      expect(purged.files.kept).toMatchObject([{ fileId: photo.fileId, usedBy: { contentIds: [stays] } }]);
      // The foreign key nulls the link to the event that went.
      expect(await dataSource.query('SELECT event_id FROM ci.files WHERE id = $1', [photo.fileId])).toEqual([
        { event_id: null },
      ]);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect((await footprint(photo))['ci.files (original)']).toBe(before['ci.files (original)']);
    });
  });

  // ── the objects go first, and what a failure leaves ───────────────────────

  describe('a purge of content deletes the bytes after its transaction commits', () => {
    it('deletes the objects only once the rows are gone, from another connection’s view, and empties the queue', async () => {
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file');
      const keys = sorted([doomed.originalKey, doomed.variantKey]);
      const seen = { files: -1, content: -1, queued: -1 };

      deleteObjectsImpl = async () => {
        // On other connections, as a listener or another request would see it: the rows are already gone and
        // committed, and the objects are on the queue, so a crash right now would still leave a record of them.
        seen.files = Number(
          (await dataSource.query('SELECT count(*) FROM ci.files WHERE id = $1', [doomed.fileId]))[0].count,
        );
        seen.content = Number(
          (await dataSource.query('SELECT count(*) FROM ci.content WHERE id = $1', [content]))[0].count,
        );
        seen.queued = (await queued(keys)).length;
      };

      await contents.purge(owner, [content]);

      expect(seen).toEqual({ files: 0, content: 0, queued: 2 });
      expect(deletedKeys()).toEqual(keys);
      expect(await queued(keys)).toEqual([]);
    });

    it('holds no lock while the object store works', async () => {
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file');
      const gate = deferred();
      const inCall = deferred();

      deleteObjectsImpl = async () => {
        inCall.resolve();
        await gate.promise;
      };

      const purging = contents.purge(owner, [content]);

      purging.catch(() => undefined);

      try {
        await inCall.promise;

        // The transaction has committed: a write that would have waited on the purge's locks goes straight through.
        const probe = dataSource.createQueryRunner();

        await probe.connect();
        await probe.startTransaction();

        try {
          await expect(
            probe.query('SELECT 1 FROM ci.content WHERE user_id = $1 FOR UPDATE NOWAIT', [ownerId]),
          ).resolves.toBeDefined();
        } finally {
          await probe.rollbackTransaction().catch(() => undefined);
          await probe.release();
        }

        expect(await fileExists(doomed.fileId)).toBe(false);
      } finally {
        gate.resolve();
        await purging.catch(() => undefined);
      }

      expect(await footprint(doomed)).toEqual(EMPTY);
    }, 60_000);

    it('decides after it holds the lock, so a purge that had to wait sees what the one it waited for committed', async () => {
      // Two content rows wrap one file and two purges run at once, one for each. Whichever holds the file decides;
      // the other waits, and then decides on what the first committed. Were the decision made before the wait,
      // each would see the other's row as a survivor, both would keep the file, and nobody would delete it.
      const photo = await storedPhoto('Forwarded photo');
      const first = await wrapper(photo.fileId, 'file');
      const second = await wrapper(photo.fileId, 'file');
      const other = dataSource.createQueryRunner();

      await other.connect();
      await other.startTransaction();

      let purging: Promise<unknown> | undefined;

      try {
        // The other purge is in the middle of its work: it holds the file.
        await other.query('SELECT 1 FROM ci.files WHERE id = $1 FOR UPDATE', [photo.fileId]);

        const [{ pid }] = await other.query('SELECT pg_backend_pid() AS pid');

        purging = contents.purge(owner, [second]);
        purging.catch(() => undefined);

        // It waits at the statement that locks the files, before it has asked the object store anything.
        const blocked = await until(async () => {
          const rows: Array<{ query: string }> = await dataSource.query(
            'SELECT query FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
            [pid],
          );

          return rows.length > 0 ? rows : null;
        }, 'the purge to wait for the lock on the file');

        expect(blocked).toHaveLength(1);
        expect(blocked[0].query).toMatch(/\bFOR UPDATE\b/);
        expect(storage.deleteObjects).not.toHaveBeenCalled();

        // The other purge commits: its content row is gone.
        await other.query('DELETE FROM ci.content WHERE id = $1', [first]);
        await other.query('DELETE FROM ci.entities WHERE entity_id = $1', [first]);
        await other.commitTransaction();
      } catch (error) {
        await other.rollbackTransaction().catch(() => undefined);
        await purging?.catch(() => undefined);

        throw error;
      } finally {
        await other.release();
      }

      const result = (await purging) as Awaited<ReturnType<ContentService['purge']>>;

      // It saw that the other row had gone, and so nothing used the file any more.
      expect(result.files).toMatchObject({ wrappedFileIds: [photo.fileId], kept: [] });
      expect(await footprint(photo)).toEqual(EMPTY);
      expect(deletedKeys()).toEqual(sorted([photo.originalKey, photo.variantKey]));
    }, 60_000);

    it('commits when the object store fails afterwards, and keeps the objects queued until the store comes back', async () => {
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file');
      const keys = sorted([doomed.originalKey, doomed.variantKey]);

      deleteObjectsImpl = async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
      };

      const purged = await contents.purge(owner, [content]);

      expect(purged.files.wrappedFileIds).toEqual([doomed.fileId]);
      expect(await footprint(doomed)).toEqual(EMPTY);
      expect(await contentExists(content)).toBe(false);
      expect((await queued(keys)).map((row) => row.attempts)).toEqual([1, 1]);

      // A second failure is counted too, and nothing is lost.
      expect(await sweep(keys)).toMatchObject({ deleted: 0, pending: 2 });
      expect((await queued(keys)).map((row) => row.attempts)).toEqual([2, 2]);

      deleteObjectsImpl = async () => undefined;

      expect(await sweep(keys)).toEqual({ deleted: 2, skipped: 0, pending: 0, errors: [] });
      expect(await queued(keys)).toEqual([]);
    });

    it('keeps the queue when the store does not answer in time, which does not cancel the call', async () => {
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file');
      const keys = sorted([doomed.originalKey, doomed.variantKey]);

      // The store is down at the purge, so the objects wait on the queue.
      deleteObjectsImpl = async () => {
        throw new Error('down');
      };

      await contents.purge(owner, [content]);

      // At the sweep the store hangs: the deadline gives up on it, and the rows stay for the next sweep.
      const hung = deferred();

      deleteObjectsImpl = () => hung.promise;

      const drained = await sweep(keys, 100);

      expect(drained).toMatchObject({ deleted: 0, pending: 2 });
      expect(drained.errors[0]).toContain('did not answer within');
      expect(await queued(keys)).toHaveLength(2);

      // The hung call finishes late. The queue still has the rows, so the next sweep makes sure of it.
      hung.resolve();
      deleteObjectsImpl = async () => undefined;

      expect(await sweep(keys)).toMatchObject({ deleted: 2, pending: 0 });
      expect(await queued(keys)).toEqual([]);
    }, 30_000);

    it('keeps the queue rows of a bucket that fails, and drops those of a bucket that succeeds', async () => {
      const first = await storedPhoto('Trip photo');
      const second = await storedPhoto('Recipe photo');
      const firstContent = await wrapper(first.fileId, 'file');
      const secondContent = await wrapper(second.fileId, 'file');

      await dataSource.query(`UPDATE ci.files SET bucket = 'archive' WHERE id = ANY($1::uuid[])`, [
        [second.fileId, second.variantId],
      ]);

      deleteObjectsImpl = async (bucket) => {
        if (bucket === 'archive') {
          throw new Error('Failed to delete 1 object(s) from archive');
        }
      };

      await contents.purge(owner, [firstContent, secondContent]);

      expect(await queued([first.originalKey, first.variantKey])).toEqual([]);
      expect(await queued(sorted([second.originalKey, second.variantKey]))).toHaveLength(2);
    });

    it('does not delete an object that a file row names again by the time the sweep runs', async () => {
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file');

      deleteObjectsImpl = async () => {
        throw new Error('down');
      };

      await contents.purge(owner, [content]);

      // Another row comes to hold the original's key before the sweep.
      const holder = await fileRow('Their copy', strangerId, { key: doomed.originalKey });

      deleteObjectsImpl = async () => undefined;
      objectCalls.length = 0;

      expect(await sweep([doomed.originalKey, doomed.variantKey])).toEqual({
        deleted: 1,
        skipped: 1,
        pending: 0,
        errors: [],
      });
      expect(deletedKeys()).toEqual([doomed.variantKey]);
      expect(await fileExists(holder.id)).toBe(true);
    });

    it('loses no bytes when the database refuses after the bytes step, and finishes on a second try', async () => {
      const doomed = await storedPhoto('Trip photo');
      const control = await storedPhoto('Recipe photo');
      const withPhoto = await wrapper(doomed.fileId, 'file');
      const withoutPhoto = await wrapper('spotify:track:4uLU6hMCjMI75M1A2tKUQC', null);
      const doomedBefore = await footprint(doomed);

      await wrapper(control.fileId, 'file');

      // `ci.users.entity_id` references ci.entities with no ON DELETE action. Pointing it at a content node makes
      // the delete of that node fail, after the objects have been queued, as a table this teardown has never heard
      // of would.
      await dataSource.query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [withPhoto, strangerId]);
      published.length = 0;

      const failure = await contents.purge(owner, [withPhoto, withoutPhoto]).catch((error: unknown) => error);

      // The plain refusal: nothing outside the database was touched.
      expect(failure).not.toBeInstanceOf(StoredObjectsDeletedError);
      expect(sqlState(failure)).toBe('23503');
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(await queued([doomed.originalKey, doomed.variantKey])).toEqual([]);
      expect(await footprint(doomed)).toEqual(doomedBefore);
      expect(await contentExists(withPhoto)).toBe(true);
      expect(await contentExists(withoutPhoto)).toBe(true);
      expect(published).toEqual([]);

      await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = $1', [strangerId]);

      const purged = await contents.purge(owner, [withPhoto, withoutPhoto]);

      expect(purged.files.wrappedFileIds).toEqual([doomed.fileId]);
      expect(deletedKeys()).toEqual(sorted([doomed.originalKey, doomed.variantKey]));
      expect(await footprint(doomed)).toEqual(EMPTY);
    });

    it('loses no bytes when it is the file’s own node that the database then refuses', async () => {
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file');
      const doomedBefore = await footprint(doomed);

      await dataSource.query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [doomed.nodeId, strangerId]);

      const failure = await contents.purge(owner, [content]).catch((error: unknown) => error);

      expect(sqlState(failure)).toBe('23503');
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(await footprint(doomed)).toEqual(doomedBefore);
      expect(await contentExists(content)).toBe(true);
    });

    it('does the same for an event: it names the event, and keeps its content and its photos’ rows', async () => {
      const trip = await event('Trip');
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file', { eventId: trip });
      const doomedBefore = await footprint(doomed);

      await dataSource.query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [trip, strangerId]);
      published.length = 0;

      const failure = await calendar.purge(owner, [trip]).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(StoredObjectsDeletedError);
      // The event is what the caller named, and what it forgets again: its content goes with it.
      expect((failure as StoredObjectsDeletedError).nodeIds).toEqual([trip]);
      expect(deletedKeys()).toEqual(sorted([doomed.originalKey, doomed.variantKey]));
      expect(await eventExists(trip)).toBe(true);
      expect(await contentExists(content)).toBe(true);
      expect(await footprint(doomed)).toEqual(doomedBefore);
      expect(published).toEqual([]);

      await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = $1', [strangerId]);

      const purged = await calendar.purge(owner, [trip]);

      expect(purged.files.wrappedFileIds).toEqual([doomed.fileId]);
      expect(await footprint(doomed)).toEqual(EMPTY);
    });

    it('does not claim objects are gone when the file had none, if the database then refuses', async () => {
      const external = await fileRow('Drive photo', ownerId, { externalId: 'drive-1' });
      const content = await wrapper(external.id, 'file');

      await dataSource.query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [content, strangerId]);

      const failure = await contents.purge(owner, [content]).catch((error: unknown) => error);

      // Nothing outside the database was destroyed, so this is the plain refusal.
      expect(failure).not.toBeInstanceOf(StoredObjectsDeletedError);
      expect(sqlState(failure)).toBe('23503');
      expect(await fileExists(external.id)).toBe(true);
    });

    it('does not announce a file that was kept, or any removal at all when it is refused whole', async () => {
      const photo = await storedPhoto('Trip photo');
      const content = await wrapper(photo.fileId, 'file');

      await message(attachmentsOf(photo.fileId));
      await dataSource.query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [content, strangerId]);
      published.length = 0;

      await expect(contents.purge(owner, [content])).rejects.toThrow(/foreign key/i);

      expect(published).toEqual([]);
    });
  });

  // ── locking a file by its own id ──────────────────────────────────────────

  describe('locking files by their own id', () => {
    it('takes only the caller’s own files, and every variant under them, and skips an id that is not a file', async () => {
      const mine = await storedPhoto('My photo');
      const theirs = await fileRow('Their photo', strangerId);
      const theirsVariant = await fileRow('Their preview', strangerId, {
        variant: 'PREVIEW',
        parentId: theirs.id,
      });

      const locked = await dataSource.transaction((manager) =>
        lockFiles(manager, ownerId, { fileIds: [mine.fileId, theirs.id, theirsVariant.id, uuidv7()] }),
      );

      expect(locked.map((file) => file.id).sort()).toEqual(sorted([mine.fileId, mine.variantId]));
      // What the plan needs to decide: a variant knows its parent, and a linked file its event.
      expect(locked.find((file) => file.id === mine.variantId)?.parentId).toBe(mine.fileId);
    });

    it('does not take a variant that is somebody else’s under a file that is the caller’s', async () => {
      const mine = await storedPhoto('My photo');
      const foreign = await fileRow('Foreign copy', strangerId, {
        variant: 'PREVIEW',
        parentId: mine.fileId,
      });

      const locked = await dataSource.transaction((manager) =>
        lockFiles(manager, ownerId, { fileIds: [mine.fileId] }),
      );

      expect(locked.map((file) => file.id)).not.toContain(foreign.id);
    });
  });

  // ── telling the rest of the app ───────────────────────────────────────────

  describe('announcing what went', () => {
    it('announces each file after it has committed, by the id of the ci.files row, and nothing for one it kept', async () => {
      const doomed = await storedPhoto('Trip photo');
      const kept = await storedPhoto('Photo in a message');
      const content = await wrapper(doomed.fileId, 'file');
      const keptContent = await wrapper(kept.fileId, 'file');

      await message(attachmentsOf(kept.fileId));
      published.length = 0;

      await contents.purge(owner, [content, keptContent]);

      // The search rows are keyed by the `ci.files` id, so that is what a listener is told. The node's id would
      // delete nothing.
      expect(announced(FileRemovedEvent)).toEqual(sorted([doomed.fileId, doomed.variantId]));
      expect(announced(ContentRemovedEvent)).toEqual(sorted([content, keptContent]));
    });

    it('announces an event’s files too, after its content and itself', async () => {
      const trip = await event('Trip');
      const doomed = await storedPhoto('Trip photo');

      await wrapper(doomed.fileId, 'file', { eventId: trip });
      published.length = 0;

      await calendar.purge(owner, [trip]);

      expect(announced(FileRemovedEvent)).toEqual(sorted([doomed.fileId, doomed.variantId]));
      expect(announced(EventRemovedEvent)).toEqual([trip]);
      expect(announced(ContentRemovedEvent)).toHaveLength(1);
    });

    it('announces a removal only once it has committed, so a listener that looks finds the row gone', async () => {
      const doomed = await storedPhoto('Trip photo');
      const content = await wrapper(doomed.fileId, 'file');
      const found: number[] = [];

      (signalling.send as jest.Mock).mockImplementation(async (name: string, payload: unknown) => {
        if (name === FileRemovedEvent) {
          // A listener reads on its own connection. Were the delete not committed yet, it would still find the row.
          const [{ count }] = await dataSource.query('SELECT count(*) FROM ci.files WHERE id = $1', [
            doomed.fileId,
          ]);

          found.push(Number(count));
        }

        published.push({ name, payload });

        return [];
      });

      try {
        await contents.purge(owner, [content]);
      } finally {
        (signalling.send as jest.Mock).mockImplementation(async (name: string, payload: unknown) => {
          published.push({ name, payload });

          return [];
        });
      }

      // Precondition: the listener was asked, for the file and for its preview.
      expect(found).toEqual([0, 0]);
    });
  });
});
