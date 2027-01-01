import { DataSource } from 'typeorm';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';

import type { RequestContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import type { FileService as FileStorageService } from '@ci/domains/files';
import { FileRemovedEvent } from '@ci/domains/files/events';
import {
  BaseEntity,
  CalendarEventService,
  CommunicationBaseEntity,
  CommunicationEntity,
  CommunicationService,
  CommunicationType,
  ContentBaseEntity,
  ContentEntity,
  ContentService,
  EventBaseEntity,
  EventEntity,
  FileService,
  GraphDeltaWriter,
  GraphNodeEntity,
  GraphUtilityService,
  type ItemService,
  RelationshipEntity,
  type ProductModelService,
} from '@ci/domains/memory';
import { CommunicationRemovedEvent, ContentRemovedEvent } from '@ci/domains/memory/events';
import { platformIdentity } from '@ci/domains/memory/identity';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { GRAPH_ENTITY_ENTITIES, graphEntityServices } from '../../../__tests__/support/graphEntityServices';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { ForgetKnowledgeTool } from '../ForgetKnowledgeTool';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * `memory.forget` ON A MESSAGE AND ITS ATTACHMENTS. THE REAL TOOL, THE REAL SERVICES, POSTGRES.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Forgetting a message deleted the message and left the photos its attachments name: their files, previews, search
 * rows and bytes, and for Messenger and Discord the content rows over them. The tool said the message was deleted,
 * and the user believed what it carried was gone.
 *
 * `CommunicationService.purge` now takes them: the files when nothing else uses them, the content rows unless another
 * message or an event holds them. The unit suite for the tool proves what it says against doubles. A double cannot say
 * whether a file is then really gone, or really still there, so this file drives the real thing and asks Postgres.
 * Object storage is not Postgres, so it is a stand-in that records what it was asked to delete.
 *
 * The services' own suite is `memory/services/__tests__/CommunicationAttachmentsPurge.integration.test.ts`; this one is
 * about what the tool does with what they answer, and about a call that names a message together with what holds or
 * keeps its photo, where each purge runs in a transaction of its own and the tool has to tell the user only what is
 * true at the end.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database of your OWN, or run
 * `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[tools/ForgetKnowledgeTool.attachments.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(120_000);

const BUCKET = 'static';

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

describeWithDb(
  `memory.forget on a message and its attachments, against Postgres (${availability.target})`,
  () => {
    let dataSource: DataSource;
    let schemaLock: SchemaLock | null = null;
    let tool: ForgetKnowledgeTool;
    let communications: CommunicationService;

    const ownerId = uuidv7();
    const strangerId = uuidv7();
    const asOwner = { userId: ownerId } as RequestContext;

    /** Every domain event the code under test published, in order. */
    const published: Array<{ name: string; payload: unknown }> = [];
    const signalling = {
      send: jest.fn(async (name: string, payload: unknown) => {
        published.push({ name, payload });

        return [];
      }),
    } as unknown as EventService;

    /** What the object store was asked to delete. */
    const objectCalls: Array<{ bucket: string; keys: string[] }> = [];
    let deleteObjectsImpl: (bucket: string, keys: string[]) => Promise<void> = async () => undefined;
    const storage = {
      deleteObjects: jest.fn((bucket: string, keys: string[]) => {
        objectCalls.push({ bucket, keys: [...keys] });

        return deleteObjectsImpl(bucket, keys);
      }),
    };
    const deletedKeys = (): string[] => objectCalls.flatMap((call) => call.keys).sort();

    function publishedOf(name: string): unknown[] {
      return published.filter((event) => event.name === name).map((event) => event.payload);
    }

    beforeAll(async () => {
      dataSource = new DataSource({
        type: 'postgres',
        ...dataSourceConnection(DATABASE_ENV),
        entities: [
          BaseEntity,
          EventEntity,
          EventBaseEntity,
          ContentEntity,
          ContentBaseEntity,
          CommunicationEntity,
          CommunicationBaseEntity,
          GraphNodeEntity,
          RelationshipEntity,
          UserEntity,
          ...GRAPH_ENTITY_ENTITIES,
        ],
        synchronize: false,
        extra: { options: '-c search_path=ci,public' },
      });
      await dataSource.initialize();
      schemaLock = await acquireSchemaWriteLock(dataSource, 'tools/ForgetKnowledgeTool.attachments');

      for (const userId of [ownerId, strangerId]) {
        await createSyntheticTestUser(
          (sql, params) => dataSource.query(sql, params),
          'ForgetAttachments',
          userId,
        );
      }

      const deltaWriter = new GraphDeltaWriter(dataSource, logger());
      const store = storage as never;

      const calendar = new CalendarEventService(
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
      const graph = new GraphUtilityService(
        dataSource.getRepository(GraphNodeEntity),
        dataSource.getRepository(RelationshipEntity),
        logger(),
      );
      const contents = new ContentService(
        dataSource.getRepository(ContentEntity),
        dataSource.getRepository(ContentBaseEntity),
        dataSource.getRepository(EventEntity),
        signalling,
        deltaWriter,
        store,
      );
      communications = new CommunicationService(
        dataSource.getRepository(CommunicationEntity),
        signalling,
        logger(),
        dataSource,
        deltaWriter,
        // hbpeNotify, which nothing here needs.
        undefined,
        store,
      );
      // `purge` is the one thing this suite calls on the file service, and all it takes of a repository is its
      // manager: the graph's file entity is deliberately not exported from the memory domain.
      const files = new FileService(
        storage as unknown as FileStorageService,
        { manager: dataSource.manager } as never,
        {} as never,
        signalling,
        logger(),
      );
      const graphEntities = graphEntityServices(dataSource, signalling, logger());

      // No case here names an item, so the tool never reaches for one.
      tool = new ForgetKnowledgeTool(
        graph,
        signalling,
        calendar,
        contents,
        communications,
        {} as unknown as ItemService,
        files,
        graphEntities.people,
        graphEntities.places,
        graphEntities.concepts,
        // No case here names a product, so the tool never reaches for it.
        {} as unknown as ProductModelService,
        logger(),
      );
    });

    async function wipe(userId: string): Promise<void> {
      // Both users, whichever one a case pointed at which node: `ci.users.entity_id` is what a case uses
      // to stand in for a table the purge has never heard of, and it would stop this very delete.
      await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = ANY($1::uuid[])', [
        [ownerId, strangerId],
      ]);
      await dataSource.query('DELETE FROM ci_search.vectors WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci_search.embeddings WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.pipeline_state WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.identifier_claims WHERE owner_user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.forgotten_communication_sources WHERE owner_user_id = $1', [
        userId,
      ]);
      await dataSource.query('DELETE FROM ci.record_sources WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.relationships WHERE owner_user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.graph_deltas WHERE owner_user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.file_chunks WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.communications WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.content WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.events WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.files WHERE user_id = $1', [userId]);
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = $1', [userId]);
    }

    beforeEach(() => {
      published.length = 0;
      objectCalls.length = 0;
      storage.deleteObjects.mockClear();
      deleteObjectsImpl = async () => undefined;
    });

    afterEach(async () => {
      await wipe(ownerId);
      await wipe(strangerId);
    });

    afterAll(async () => {
      if (dataSource?.isInitialized) {
        await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [[ownerId, strangerId]]);
        await schemaLock?.release();
        await dataSource.destroy();
      }
    });

    // ── Fixtures ──────────────────────────────────────────────────────────────

    interface Photo {
      /** The `File` node: what `memory.forget` is given to delete the file itself. */
      nodeId: string;
      /** The `ci.files` row: what an attachment names, and the search rows are keyed by. */
      fileId: string;
      variantId: string;
      originalKey: string;
      variantKey: string;
    }

    /**
     * A stored photo the way the appliance writes one: a `ci.files` row, a preview of it, the `File` node that
     * shadows the first, and the rows that name the file with no foreign key to say so: the pipeline's bookkeeping
     * and the search rows, both keyed by the id of the `ci.files` row.
     */
    async function seedPhoto(name: string): Promise<Photo> {
      const fileId = uuidv7();
      const variantId = uuidv7();
      const nodeId = uuidv7();
      const originalKey = uuidv4();
      const variantKey = uuidv4();

      await dataSource.query(
        `INSERT INTO ci.files (id, filename, content_type, variant, bucket, key, hash, user_id)
         VALUES ($1, $2, 'image/jpeg', 'ORIGINAL', $3, $4, $5, $6)`,
        [fileId, name, BUCKET, originalKey, `hash-${fileId}`, ownerId],
      );
      await dataSource.query(
        `INSERT INTO ci.files (id, filename, content_type, variant, bucket, key, hash, parent_id, user_id)
         VALUES ($1, $2, 'image/webp', 'PREVIEW', $3, $4, $5, $6, $7)`,
        [variantId, name, BUCKET, variantKey, `hash-${variantId}`, fileId, ownerId],
      );
      await dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
         VALUES ($1, 'File', $2, '{}'::jsonb, $3, 'files', $4)`,
        [nodeId, name, ownerId, fileId],
      );
      await dataSource.query(
        `INSERT INTO ci.pipeline_state (entity_type, entity_id, stage, status, user_id)
         VALUES ('file', $1, 'forget_attachments_spec.stage', 'done', $2)`,
        [fileId, ownerId],
      );
      await dataSource.query(
        `INSERT INTO ci_search.vectors (id, entity_type, entity_id, vector, user_id)
         VALUES (gen_random_uuid(), 'file', $1, to_tsvector('simple', $2), $3)`,
        [fileId, name, ownerId],
      );
      await dataSource.query(
        `INSERT INTO ci.file_chunks (id, file_id, user_id, chunk_index, content, parser_name, parser_version, chunker_version)
         VALUES (gen_random_uuid(), $1, $2, 0, $3, 'forget_attachments_spec', '1', '1')`,
        [fileId, ownerId, `${name} text`],
      );

      return { nodeId, fileId, variantId, originalKey, variantKey };
    }

    /**
     * A content row: a `Content` node and its `media` row. With a file it wraps it, as an imported photo's does;
     * without one it is what Discord writes for an attachment link, which has a URL and no file.
     */
    async function seedContent(fileId: string | null, title = 'IMG_0001.jpg'): Promise<string> {
      const id = uuidv7();

      await dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
         VALUES ($1, 'Content', $2, '{}'::jsonb, $3, 'content', $1)`,
        [id, title, ownerId],
      );
      await dataSource.query(
        `INSERT INTO ci.content (id, type, text, mimetype, url, user_id, external_id, external_id_kind)
         VALUES ($1, 'media', 'A squirrel on a fence', 'image/jpeg', $4, $2, $3, $5)`,
        [
          id,
          ownerId,
          fileId,
          fileId === null ? 'https://cdn.example.invalid/attachments/1/2/squirrel.jpg' : null,
          fileId === null ? null : 'file',
        ],
      );

      return id;
    }

    /** A message that carries these attachments, in whatever shape its writer gave them. */
    async function seedMessage(attachments: unknown, userId = ownerId, id = uuidv7()): Promise<string> {
      await dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
         VALUES ($1, 'Communication', 'a message', '{}'::jsonb, $2, 'communications', $1)`,
        [id, userId],
      );
      await dataSource.query(
        `INSERT INTO ci.communications (id, "time", user_id, communication_type, direction, subject, content, attachments)
         VALUES ($1, '2026-08-19T17:00:00Z', $2, 'email', 'inbound', 'photo', 'see attached', $3::jsonb)`,
        [id, userId, attachments === undefined ? null : JSON.stringify(attachments)],
      );

      return id;
    }

    const attachmentsOf = (fileId: string): unknown => [{ type: 'file', id: fileId }];

    /** What Messenger writes: each photo's file, and the content row over it. */
    const messengerAttachments = (fileId: string, contentId: string): unknown => [
      { type: 'file', id: fileId },
      { type: 'content', id: contentId },
    ];

    async function seedNode(entityType: string, name: string): Promise<string> {
      const id = uuidv7();

      await dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id)
         VALUES ($1, $2, $3, '{}'::jsonb, $4)`,
        [id, entityType, name, ownerId],
      );

      return id;
    }

    /** Rows of a photo that are still there, by table. */
    async function remains(photo: Photo): Promise<Record<string, number>> {
      const count = async (sql: string, ids: string[]): Promise<number> => {
        const [{ count: n }] = await dataSource.query(sql, [ids]);

        return Number(n);
      };

      const files = [photo.fileId, photo.variantId];

      return {
        node: await count('SELECT count(*) FROM ci.entities WHERE entity_id = ANY($1::uuid[])', [
          photo.nodeId,
        ]),
        files: await count('SELECT count(*) FROM ci.files WHERE id = ANY($1::uuid[])', files),
        chunks: await count('SELECT count(*) FROM ci.file_chunks WHERE file_id = ANY($1::uuid[])', files),
        pipelineState: await count(
          'SELECT count(*) FROM ci.pipeline_state WHERE entity_id = ANY($1::uuid[])',
          files,
        ),
        vectors: await count(
          'SELECT count(*) FROM ci_search.vectors WHERE entity_id = ANY($1::uuid[])',
          files,
        ),
      };
    }

    const WHOLE = { node: 1, files: 2, chunks: 1, pipelineState: 1, vectors: 1 };
    const GONE = { node: 0, files: 0, chunks: 0, pipelineState: 0, vectors: 0 };

    async function nodeExists(id: string): Promise<boolean> {
      return (await dataSource.query('SELECT 1 FROM ci.entities WHERE entity_id = $1', [id])).length === 1;
    }

    async function contentExists(id: string): Promise<boolean> {
      return (await dataSource.query('SELECT 1 FROM ci.content WHERE id = $1', [id])).length === 1;
    }

    async function forget(
      entityIds: string[],
      mode: 'archive' | 'archive_and_delete' = 'archive_and_delete',
    ) {
      return tool.execute(asOwner, { entityIds, mode });
    }

    const deletedLine = (photo: Photo, heldBy: string): string =>
      `Also deleted, along with the ${heldBy} that held them, because nothing else used them: stored file(s) ${photo.fileId}, and 1 copy(ies) of them (previews, thumbnails, playback versions).`;

    // ── Cases ─────────────────────────────────────────────────────────────────

    it('forgets a message and the stored file its attachment names with it: rows, previews, search rows and bytes', async () => {
      const photo = await seedPhoto('Trip photo');
      const control = await seedPhoto('Shopping list photo');
      const text = await seedMessage(attachmentsOf(photo.fileId));
      const controlText = await seedMessage(attachmentsOf(control.fileId));

      // Precondition: every kind of row is there, so "gone" below means the purge took it.
      expect(await remains(photo)).toEqual(WHOLE);

      const result = await forget([text]);

      expect(result.success).toBe(true);
      expect(result.data?.archivedEntityIds).toEqual([text]);
      expect(await remains(photo)).toEqual(GONE);
      expect(await nodeExists(text)).toBe(false);
      // The bytes went too, which nothing else in the application deletes.
      expect(deletedKeys()).toEqual([photo.originalKey, photo.variantKey].sort());
      // The tool says what went that nobody named: the photo's file, and its preview with it.
      expect(result.data?.warnings).toEqual([deletedLine(photo, 'message')]);
      // Search is told by the id of the `ci.files` row, which is what its rows are keyed by.
      expect(
        (publishedOf(FileRemovedEvent) as Array<{ fileId: string }>).map((event) => event.fileId).sort(),
      ).toEqual([photo.fileId, photo.variantId].sort());
      expect(publishedOf(CommunicationRemovedEvent)).toEqual([{ communicationId: text }]);
      // Another message and its photo are exactly as they were.
      expect(await remains(control)).toEqual(WHOLE);
      expect(await nodeExists(controlText)).toBe(true);
    });

    it('forgets a Messenger photo whole, and says which content row went with its message', async () => {
      const photo = await seedPhoto('Messenger photo');
      const content = await seedContent(photo.fileId, 'Messenger photo');
      const text = await seedMessage(messengerAttachments(photo.fileId, content));

      const result = await forget([text]);

      expect(result.success).toBe(true);
      expect(result.data?.archivedEntityIds).toEqual([text]);
      expect(await remains(photo)).toEqual(GONE);
      expect(await contentExists(content)).toBe(false);
      expect(await nodeExists(content)).toBe(false);
      expect(deletedKeys()).toEqual([photo.originalKey, photo.variantKey].sort());
      // Nobody named the content row, so the call says that it went, and then what went with it.
      expect(result.data?.warnings).toEqual([
        `Also deleted, because a message named here carried them as attachments: content ${content}.`,
        deletedLine(photo, 'message'),
      ]);
      expect(publishedOf(ContentRemovedEvent)).toEqual([{ contentId: content }]);
    });

    it('forgets a Messenger message and the content row it names in one call, and says only what is true at the end', async () => {
      // The content is purged first, as a node of its own, and keeps the file because the message still names it.
      // The message is purged next, finds its content row already gone, and takes the file. The call says the one
      // thing that is true of the file now, and does not claim the content row went with the message.
      const photo = await seedPhoto('Messenger photo');
      const content = await seedContent(photo.fileId, 'Messenger photo');
      const text = await seedMessage(messengerAttachments(photo.fileId, content));

      const result = await forget([text, content]);

      expect(result.success).toBe(true);
      expect(result.data?.archivedEntityIds).toEqual([text, content]);
      expect(await remains(photo)).toEqual(GONE);
      expect(await contentExists(content)).toBe(false);
      expect(await nodeExists(text)).toBe(false);
      expect(deletedKeys()).toEqual([photo.originalKey, photo.variantKey].sort());
      expect(result.data?.warnings).toEqual([deletedLine(photo, 'message')]);
    });

    it('forgets the link rows Discord writes with their message, which have no file to delete', async () => {
      const link = await seedContent(null, 'diagram.png');
      const text = await seedMessage([{ type: 'content', id: link }]);

      const result = await forget([text]);

      expect(result.success).toBe(true);
      expect(result.data?.receipt.removed.messageAttachmentContentIds).toEqual([link]);
      expect(await contentExists(link)).toBe(false);
      expect(await nodeExists(link)).toBe(false);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(result.data?.warnings).toEqual([
        `Also deleted, because a message named here carried them as attachments: content ${link}.`,
      ]);
    });

    it('suppresses exact forgotten source keys across retries without suppressing a new message, another provider or another owner', async () => {
      const owner = { userId: ownerId };
      const source = platformIdentity('gmail', 'owner-private-provider-id');
      const entry = {
        time: new Date('2026-08-19T17:00:00Z'),
        communication_type: CommunicationType.EMAIL,
        direction: 'inbound' as const,
        source_type: 'email',
        source_system: source.system,
        source_id: source.id,
        content: 'same text',
      };
      const saved = await communications.create(owner, entry);
      const before = await tool.execute(asOwner, {
        entityIds: [saved.id],
        mode: 'archive_and_delete',
        preview: true,
      });
      expect(before.data?.receipt.suppression.messageSourceDigests).toBe(0);
      const receipt = (await forget([saved.id])).data?.receipt;
      expect(receipt?.suppression.messageSourceDigests).toBe(1);
      expect(JSON.stringify(receipt)).not.toContain(entry.source_id);
      expect(await nodeExists(saved.id)).toBe(false);

      const replay = { ...entry, id: uuidv7(), source_type: 'import', content: 'changed on source' };
      await expect(communications.create(owner, replay)).rejects.toThrow(/previously forgotten/);
      expect(await nodeExists(replay.id)).toBe(false);
      expect(await communications.createManyDetailed(owner, [replay])).toEqual([]);
      const otherSource = { ...entry, source_system: platformIdentity('outlook', source.id).system };
      const newMessage = { ...entry, source_id: platformIdentity(source.system, 'new-message').id };
      const mixed = await communications.createManyDetailed(owner, [replay, otherSource, replay, newMessage]);
      expect(mixed.map((row) => row.inputIndex)).toEqual([1, 3]);
      expect(mixed.every((row) => row.inserted)).toBe(true);
      expect(await nodeExists(replay.id)).toBe(false);
      const other = await communications.create({ userId: strangerId }, entry);
      expect(await nodeExists(other.id)).toBe(true);
      await expect(
        communications.createMany(owner, [newMessage, replay], { rejectSuppressed: true }),
      ).rejects.toMatchObject({
        refusedRows: new Map([[1, 'This message source was previously forgotten.']]),
      });
      expect(
        await dataSource.query(
          'SELECT source_digest FROM ci.forgotten_communication_sources WHERE owner_user_id = $1',
          [ownerId],
        ),
      ).toEqual([{ source_digest: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    });

    it('previews the original and generated copy without deleting bytes, metadata or links', async () => {
      const photo = await seedPhoto('Directly linked photo');
      const text = await seedMessage(attachmentsOf(photo.fileId));
      const result = await tool.execute(asOwner, {
        entityIds: [text],
        mode: 'archive_and_delete',
        preview: true,
      });
      expect(result.data?.receipt).toMatchObject({
        outcome: 'preview',
        previewFiles: {
          originalFileIds: [photo.fileId],
          derivedFileIds: [photo.variantId],
          sharedFileIds: [],
        },
        removed: { entityIds: [], storedObjects: 0 },
      });
      expect(await nodeExists(text)).toBe(true);
      expect(await remains(photo)).toEqual(WHOLE);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });

    it('does not reveal or mutate an attachment through another owner’s preview or receipt', async () => {
      const photo = await seedPhoto('Other owner photo');
      const text = await seedMessage(attachmentsOf(photo.fileId));
      for (const preview of [true, false]) {
        const result = await tool.execute({ userId: strangerId } as RequestContext, {
          entityIds: [text],
          mode: 'archive_and_delete',
          preview,
        });
        expect(result.data?.receipt).toMatchObject({
          targets: { entityIds: [], unmatched: 1 },
          removed: { entityIds: [], originalFileIds: [] },
          retained: { sharedFileIds: [] },
        });
        expect(JSON.stringify(result.data?.receipt)).not.toContain(photo.fileId);
        expect(await nodeExists(text)).toBe(true);
        expect(await remains(photo)).toEqual(WHOLE);
        expect(storage.deleteObjects).not.toHaveBeenCalled();
      }
    });

    it('preserves a shared file without revealing the other owner and replays the revocation before reconnecting', async () => {
      const photo = await seedPhoto('Cross-owner photo');
      const attachments = attachmentsOf(photo.fileId);
      const text = await seedMessage(attachments);
      const other = await seedMessage(attachments, strangerId);

      const before = await tool.execute(asOwner, {
        entityIds: [text],
        mode: 'archive_and_delete',
        preview: true,
      });
      expect(before.data?.receipt).toMatchObject({
        outcome: 'preview',
        previewFiles: { sharedFileIds: [photo.fileId], originalFileIds: [] },
      });
      expect(await nodeExists(text)).toBe(true);
      expect(await remains(photo)).toEqual(WHOLE);

      const result = await forget([text]);
      expect(result.data?.receipt).toMatchObject({
        removed: { entityIds: [text], storedObjects: 0 },
        retained: { sharedFileIds: [photo.fileId] },
      });
      expect(JSON.stringify(result.data)).not.toContain(other);
      expect(JSON.stringify(before.data)).not.toContain(other);
      expect(await nodeExists(text)).toBe(false);

      // Offline fixture restore. Recreate just the captured pre-delete graph and
      // message rows with their original IDs, then replay the owner's receipt.
      await seedMessage(attachments, ownerId, text);
      expect(await nodeExists(text)).toBe(true);
      const replay = await forget(result.data!.receipt.removed.entityIds);
      expect(replay.data?.receipt.removed.entityIds).toEqual([text]);
      expect(await nodeExists(text)).toBe(false);
      expect(await nodeExists(other)).toBe(true);
      expect(await remains(photo)).toEqual(WHOLE);
      expect(storage.deleteObjects).not.toHaveBeenCalled();

      // A source can assign a new ID on resync. Replaying the old ID cannot
      // suppress that new record, so the receipt must never certify that it did.
      const resynced = await seedMessage(attachments);
      const repeat = await forget(result.data!.receipt.removed.entityIds);
      expect(repeat.data?.receipt).toMatchObject({
        outcome: 'no_match',
        outsideControl: { sourceReimport: 'possible' },
      });
      expect(await nodeExists(resynced)).toBe(true);
      expect(await nodeExists(other)).toBe(true);
    });

    it('keeps the file when another message still shows it, says what keeps it, and names the File node that deletes it anyway', async () => {
      const photo = await seedPhoto('Photo in two messages');
      const text = await seedMessage(attachmentsOf(photo.fileId));
      const other = await seedMessage(attachmentsOf(photo.fileId));

      const result = await forget([text]);

      expect(result.data?.receipt).toMatchObject({
        removed: { entityIds: [text], originalFileIds: [], storedObjects: 0 },
        retained: { sharedFileIds: [photo.fileId] },
      });

      // A kept file is not a failure: the message is gone, and the call says what is left and why.
      expect(result.success).toBe(true);
      expect(await nodeExists(text)).toBe(false);
      expect(await remains(photo)).toEqual(WHOLE);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(publishedOf(FileRemovedEvent)).toEqual([]);
      expect(result.data?.warnings).toEqual([
        `Not deleted: stored file ${photo.fileId} is still used by message(s) ${other}. Forget its File node ${photo.nodeId} to delete it anyway.`,
      ]);
      // The other message is exactly as it was.
      expect(await nodeExists(other)).toBe(true);

      // Forgetting the last message that names it finishes the job, with no File node to name.
      const again = await forget([other]);

      expect(again.success).toBe(true);
      expect(await remains(photo)).toEqual(GONE);
      expect(again.data?.warnings).toEqual([deletedLine(photo, 'message')]);
      expect(again.data?.receipt).toMatchObject({
        removed: { originalFileIds: [photo.fileId], derivedFileIds: [photo.variantId], storedObjects: 2 },
        retained: { sharedFileIds: [] },
      });
    });

    it('keeps a photo that content wraps while that content stays, and forgets it with the content', async () => {
      // WhatsApp stores the same photo as a standalone media item and as a message attachment, on purpose.
      const photo = await seedPhoto('WhatsApp photo');
      const content = await seedContent(photo.fileId);
      const text = await seedMessage(attachmentsOf(photo.fileId));

      const first = await forget([text]);

      expect(first.success).toBe(true);
      expect(await remains(photo)).toEqual(WHOLE);
      expect(await contentExists(content)).toBe(true);
      expect(first.data?.warnings).toEqual([
        `Not deleted: stored file ${photo.fileId} is still used by other content ${content}. Forget its File node ${photo.nodeId} to delete it anyway.`,
      ]);

      // Forgetting the content finishes it: nothing uses the file any more.
      const second = await forget([content]);

      expect(second.success).toBe(true);
      expect(await remains(photo)).toEqual(GONE);
      expect(second.data?.warnings).toEqual([deletedLine(photo, 'content or event')]);
    });

    it('forgets a message and the content that wraps its file in one call, and says only what is true at the end', async () => {
      // The content is purged first, and keeps the file because the message still names it; then the message is
      // purged, and nothing uses the file any more. The user must not be told both.
      const photo = await seedPhoto('WhatsApp photo');
      const content = await seedContent(photo.fileId);
      const text = await seedMessage(attachmentsOf(photo.fileId));

      const result = await forget([content, text]);

      expect(result.success).toBe(true);
      expect(result.data?.archivedEntityIds).toEqual([content, text]);
      expect(await remains(photo)).toEqual(GONE);
      expect(await contentExists(content)).toBe(false);
      expect(await nodeExists(text)).toBe(false);
      expect(deletedKeys()).toEqual([photo.originalKey, photo.variantKey].sort());
      expect(result.data?.warnings).toEqual([deletedLine(photo, 'message')]);
    });

    it('says the same whichever order the ids are given in', async () => {
      const photo = await seedPhoto('WhatsApp photo');
      const content = await seedContent(photo.fileId);
      const text = await seedMessage(attachmentsOf(photo.fileId));

      const result = await forget([text, content]);

      expect(result.success).toBe(true);
      expect(await remains(photo)).toEqual(GONE);
      expect(result.data?.warnings).toEqual([deletedLine(photo, 'message')]);
    });

    it('forgets a message and its File node named in the same call, and deletes the file once', async () => {
      const photo = await seedPhoto('Trip photo');
      const text = await seedMessage(attachmentsOf(photo.fileId));
      const concept = await seedNode('Concept', 'Jazz');

      const result = await forget([text, photo.nodeId, concept]);

      expect(result.success).toBe(true);
      // All three were named and all three are gone.
      expect(result.data?.archivedEntityIds).toEqual([text, photo.nodeId, concept]);
      expect(await remains(photo)).toEqual(GONE);
      expect(await nodeExists(concept)).toBe(false);
      // One call to the store, for one file and its preview: the File node went with its message and was not
      // purged a second time.
      expect(objectCalls).toEqual([{ bucket: BUCKET, keys: [photo.originalKey, photo.variantKey].sort() }]);
    });

    it('says nothing of files or content for a message that carried none', async () => {
      const text = await seedMessage(undefined);

      const result = await forget([text]);

      expect(result.success).toBe(true);
      expect(await nodeExists(text)).toBe(false);
      expect(result.data?.warnings).toBeUndefined();
      expect(storage.deleteObjects).not.toHaveBeenCalled();
    });

    it('does not touch the file when it refuses to archive the message', async () => {
      const photo = await seedPhoto('Trip photo');
      const text = await seedMessage(attachmentsOf(photo.fileId));

      const result = await forget([text], 'archive');

      expect(result.error?.code).toBe('ARCHIVE_REFUSED');
      // Not even its graph node was touched.
      expect(
        await dataSource.query('SELECT is_active FROM ci.entities WHERE entity_id = $1', [text]),
      ).toEqual([{ is_active: true }]);
      expect(await remains(photo)).toEqual(WHOLE);
      expect(storage.deleteObjects).not.toHaveBeenCalled();
      expect(publishedOf(FileRemovedEvent)).toEqual([]);
    });

    it('says that nothing was deleted, and that trying again is safe, when the object store fails', async () => {
      const photo = await seedPhoto('Trip photo');
      const text = await seedMessage(attachmentsOf(photo.fileId));

      deleteObjectsImpl = async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
      };

      const result = await forget([text]);

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: 'EXECUTION_ERROR', retryable: true });
      expect(result.error?.message).toContain('nothing was deleted from the database');
      expect(result.error?.message).toContain('ECONNREFUSED');
      expect(result.error?.details).not.toHaveProperty('deletedEntityIds');
      expect(result.error?.details).not.toHaveProperty('storedObjectsDeletedFor');
      // The message is still there, and so is every row of the photo.
      expect(await nodeExists(text)).toBe(true);
      expect(await remains(photo)).toEqual(WHOLE);
      expect(publishedOf(FileRemovedEvent)).toEqual([]);

      // The store comes back, and forgetting the message again goes through.
      deleteObjectsImpl = async () => undefined;

      expect((await forget([text])).success).toBe(true);
      expect(await remains(photo)).toEqual(GONE);
    });

    it('names the message whose photo is gone when the database then refuses, and finishes it on a second try', async () => {
      const photo = await seedPhoto('Trip photo');
      const text = await seedMessage(attachmentsOf(photo.fileId));

      // `ci.users.entity_id` references ci.entities with no ON DELETE action: a stand-in for a table the purge has
      // never heard of, which refuses the delete of the message node after the objects have gone.
      await dataSource.query('UPDATE ci.users SET entity_id = $1 WHERE id = $2', [text, strangerId]);

      const result = await forget([text]);

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        code: 'CONSTRAINT_VIOLATION',
        retryable: false,
        details: { constraint: 'users_entity_id_fkey', table: 'users', storedObjectsDeletedFor: [text] },
      });
      // The message says the one thing the caller must not miss: the message is still listed, and its photo will
      // not open. And it does not promise that trying again helps, because what refused is a foreign key.
      expect(result.error?.message).toContain(
        'The stored contents of these were deleted but the entities were not',
      );
      expect(result.error?.message).toContain(
        `Retrying cannot finish the job until what references them is removed: ${text}.`,
      );
      expect(result.error?.details).not.toHaveProperty('deletedEntityIds');

      // The bytes went and the rows did not, so the rows still say where the bytes were.
      expect(deletedKeys()).toEqual([photo.originalKey, photo.variantKey].sort());
      expect(await nodeExists(text)).toBe(true);
      expect(await remains(photo)).toEqual(WHOLE);
      expect(publishedOf(FileRemovedEvent)).toEqual([]);

      // Whatever refused is removed, and forgetting the message again finishes the job.
      await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = $1', [strangerId]);
      objectCalls.length = 0;

      const again = await forget([text]);

      expect(again.success).toBe(true);
      expect(await remains(photo)).toEqual(GONE);
      expect(await nodeExists(text)).toBe(false);
      expect(deletedKeys()).toEqual([photo.originalKey, photo.variantKey].sort());
    });
  },
);
