import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type EntityManager, In, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { type ServiceContext, SYSTEM_USER } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { keysetSeek } from '@ci/common/persistence';
import type { File } from '@ci/domains/files';
import { type EntityIdentifier, type IndexableEntity } from '@ci/domains/search-next';

import { FileChunkEntity, type FileChunk } from '../entities/FileChunkEntity';
import { type CreateChunkDto, ParseStatus } from '../types';

export const INDEX_PENDING = 'index_queue_pending';
export const INDEX_FAILED = 'index_queue_failed';

type ParseSource = Pick<File, 'bucket' | 'key' | 'hash' | 'size'>;

export interface ParseCompletion {
  parsedAt: Date;
  parserName: string;
  parserVersion: string;
  chunkerVersion: string | null;
}

/**
 * The `where` fragment that keeps a chunk read inside the caller's own files.
 *
 * `SYSTEM_USER` reads across owners, as every other `findByIds` in the memory
 * services allows. Anything else must name a user: a context whose `userId` is
 * empty returns `null`, and the caller answers "nothing" rather than build a
 * `find({ where })` whose `userId: undefined` TypeORM would silently drop,
 * which is the read that must never cross owners.
 */
function chunkOwnerScope(context: ServiceContext): { userId?: string } | null {
  if (context.userId === SYSTEM_USER) {
    return {};
  }

  return typeof context.userId === 'string' && context.userId.length > 0 ? { userId: context.userId } : null;
}

@Injectable()
export class DocumentChunkService {
  constructor(
    @InjectRepository(FileChunkEntity)
    private readonly chunkRepository: Repository<FileChunkEntity>,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(DocumentChunkService.name);
  }

  /** Replace one owner's derived rows atomically, including a valid empty parse. */
  async replaceForFile(userId: string, fileId: string, chunks: CreateChunkDto[]): Promise<FileChunk[]>;

  async replaceForFile(
    userId: string,
    fileId: string,
    chunks: CreateChunkDto[],
    completion: ParseCompletion & { source: ParseSource },
  ): Promise<FileChunk[] | null>;

  async replaceForFile(
    userId: string,
    fileId: string,
    chunks: CreateChunkDto[],
    completion?: ParseCompletion & { source: ParseSource },
  ): Promise<FileChunk[] | null> {
    if (!userId || !fileId || chunks.some((chunk) => chunk.userId !== userId || chunk.fileId !== fileId)) {
      throw new Error('Parsed chunks do not belong to this file');
    }

    return this.chunkRepository.manager.transaction(async (manager) => {
      const source = completion?.source;
      const owned = await manager.query<Array<{ parse_status: string | null; same_source: boolean }>>(
        `SELECT parse_status,
                (bucket, key, hash, size) IS NOT DISTINCT FROM ($3::text, $4::uuid, $5::text, $6::bigint) AS same_source
           FROM ci.files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
        [fileId, userId, source?.bucket, source?.key, source?.hash, source?.size],
      );

      if (!owned.length) {
        throw new Error('The file is no longer available to this owner');
      }

      if (completion) {
        // Duplicate jobs can finish in either order. A sibling's failure
        // must not discard a valid extraction of the same stored bytes.
        // A completed parse, an explicit reset or a new object always wins.
        const { parse_status: status, same_source: sameSource } = owned[0];
        if (!source || !sameSource || (status !== ParseStatus.PROCESSING && status !== ParseStatus.FAILED)) {
          return null;
        }

        if (
          chunks.some(
            (chunk) =>
              chunk.parserName !== completion.parserName ||
              chunk.parserVersion !== completion.parserVersion ||
              chunk.chunkerVersion !== completion.chunkerVersion,
          )
        ) {
          throw new Error('Chunk metadata does not match the parse');
        }

        // The marker, the new ids and the old index removal commit together.
        // A failed insert also rolls back completion.
        await manager.query(
          `UPDATE ci.files SET parse_status = $1, parse_error = $2,
                  parsed_at = $3, parser_name = $4, parser_version = $5, chunker_version = $6
            WHERE id = $7 AND user_id = $8 AND deleted_at IS NULL`,
          [
            ParseStatus.COMPLETED,
            chunks.length ? INDEX_PENDING : null,
            completion.parsedAt,
            completion.parserName,
            completion.parserVersion,
            chunks.length ? completion.chunkerVersion : null,
            fileId,
            userId,
          ],
        );
      }

      // Search rows have no FK to the polymorphic source. Only the ids
      // actually removed here qualify, including for ownerless skip markers.
      // Deleting vectors cascades to the device documents via their id FK.
      await manager.query(
        `WITH removed AS (
           DELETE FROM ci.file_chunks WHERE file_id = $1 AND user_id = $2 RETURNING id
         ), embeddings AS (
           DELETE FROM ci_search.embeddings e USING removed r
           WHERE e.entity_type = 'file-chunk' AND e.entity_id = r.id AND e.user_id = $2
         ), vectors AS (
           DELETE FROM ci_search.vectors v USING removed r
           WHERE v.entity_type = 'file-chunk' AND v.entity_id = r.id AND v.user_id = $2
         )
         DELETE FROM ci_search.index_skips s USING removed r
         WHERE s.entity_type = 'file-chunk' AND s.entity_id = r.id`,
        [fileId, userId],
      );

      // Keep every INSERT far under the PostgreSQL protocol's parameter
      // limit. A later failure rolls back the delete and all prior batches.
      const repository = manager.getRepository(FileChunkEntity);
      const rows = chunks.map((chunk) => repository.create({ ...chunk, id: uuidv7() }));
      const batchSize = 500;
      for (let offset = 0; offset < rows.length; offset += batchSize) {
        await repository.save(rows.slice(offset, offset + batchSize));
      }

      return rows;
    });
  }

  /** Return only ids, in the original order, for one outstanding parse. */
  async pendingIndexIds(userId: string, fileId: string, version: ParseCompletion): Promise<string[]> {
    const rows = await this.chunkRepository.manager.query<Array<{ id: string }>>(
      `SELECT c.id
         FROM ci.files f
         JOIN ci.file_chunks c ON c.file_id = f.id AND c.user_id = f.user_id
        WHERE f.id = $1 AND f.user_id = $2 AND f.deleted_at IS NULL
          AND f.parse_status = $3 AND f.parse_error IN ($4, $5)
          AND f.parsed_at = $6 AND f.parser_name = $7 AND f.parser_version = $8 AND f.chunker_version = $9
          AND NOT EXISTS (
            SELECT 1 FROM ci.file_chunks stale
             WHERE stale.file_id = f.id AND stale.user_id = f.user_id
               AND (stale.parser_name, stale.parser_version, stale.chunker_version)
                    IS DISTINCT FROM (f.parser_name, f.parser_version, f.chunker_version)
          )
        ORDER BY c.chunk_index, c.id`,
      [
        fileId,
        userId,
        ParseStatus.COMPLETED,
        INDEX_PENDING,
        INDEX_FAILED,
        version.parsedAt,
        version.parserName,
        version.parserVersion,
        version.chunkerVersion,
      ],
    );

    return rows.map((row) => row.id);
  }

  /**
   * A worker may have spent minutes generating an embedding for an old parse.
   * Lock only for the writes. If a replacement already owns the file lock,
   * re-read the chunk in a fresh statement after it commits. If we win the
   * lock, replacement sees our committed index rows in its DELETE statement.
   */
  async withCurrentChunk(
    { id, fileId, userId }: Pick<FileChunk, 'id' | 'fileId' | 'userId'>,
    write: (manager: EntityManager) => Promise<void>,
  ): Promise<boolean> {
    if (!id || !fileId || !userId) {
      return false;
    }

    return this.chunkRepository.manager.transaction(async (manager) => {
      const owned = await manager.query(
        'SELECT id FROM ci.files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR SHARE',
        [fileId, userId],
      );
      if (!owned.length || !(await manager.existsBy(FileChunkEntity, { id, fileId, userId }))) {
        return false;
      }

      await write(manager);

      return true;
    });
  }

  /**
   * Every chunk of one file, in reading order, for the caller's own file only.
   *
   * A file id that is not the caller's reads as a file with nothing parsed.
   * See {@link chunkOwnerScope} for the system exemption.
   */
  async findByFileId(context: ServiceContext, fileId: string): Promise<FileChunk[]> {
    const scope = chunkOwnerScope(context);

    if (scope == null || !fileId) {
      return [];
    }

    return this.chunkRepository.find({
      where: { fileId, ...scope },
      order: { chunkIndex: 'ASC' },
    });
  }

  /**
   * The first `limit` chunks of one file, in reading order, for a prompt.
   *
   * Scoped to the caller: the chunk row names its owner and the query names the
   * caller, so a file id that is not theirs reads as a file with nothing parsed. The condition is a
   * bound parameter rather than a `find({ where })` object on purpose: an object whose `userId` is
   * undefined silently loses that condition, and this is the read that must never cross owners.
   */
  async findLeadingByFileId(
    context: ServiceContext,
    fileId: string,
    limit: number,
  ): Promise<Pick<FileChunk, 'chunkIndex' | 'content'>[]> {
    if (!context.userId || !fileId || limit < 1) {
      return [];
    }

    const rows = await this.chunkRepository
      .createQueryBuilder('chunk')
      .select(['chunk.chunkIndex', 'chunk.content'])
      .where('chunk.fileId = :fileId', { fileId })
      .andWhere('chunk.userId = :userId', { userId: context.userId })
      .orderBy('chunk.chunkIndex', 'ASC')
      .limit(limit)
      .getMany();

    return rows.map((row) => ({ chunkIndex: row.chunkIndex, content: row.content }));
  }

  /**
   * Chunks by id, in reading order, limited to the caller's own.
   *
   * An id that belongs to another user is left out, exactly as if it did not
   * exist. A chunk carries its document's parsed text, and `node(id)` and search
   * hydration both resolve ids through here, so this is where the owner check
   * has to live. See {@link chunkOwnerScope} for the system exemption.
   */
  async findByIds(context: ServiceContext, ids: string[]): Promise<FileChunk[]> {
    const scope = chunkOwnerScope(context);

    if (ids.length === 0 || scope == null) {
      return [];
    }

    return this.chunkRepository.find({
      where: { id: In(ids), ...scope },
      order: { chunkIndex: 'ASC' },
    });
  }

  /**
   * Time-ordered chunk identifiers for the Memory browse/timed search path.
   * Mirrors the other entity services' `getEntitiesFor*` contract: orders by
   * updated_at (DESC by default) with an id tiebreak running the same way, and
   * honours the composite (afterTime, afterId) keyset in that direction so
   * pagination is stable across the large same-timestamp clusters a single
   * document's chunks produce.
   */
  async getEntitiesForFileChunks(
    context: ServiceContext,
    options: {
      limit?: number;
      startTime?: Date;
      endTime?: Date;
      afterTime?: Date;
      afterId?: string;
      order?: 'ASC' | 'DESC';
    } = {},
  ): Promise<EntityIdentifier<IndexableEntity>[]> {
    let query = this.chunkRepository
      .createQueryBuilder('chunk')
      .select('chunk.id', 'id')
      .where('chunk.user_id = :userId', { userId: context.userId });

    if (options.startTime) {
      query = query.andWhere('chunk.updated_at >= :startTime', { startTime: options.startTime });
    }

    if (options.endTime) {
      query = query.andWhere('chunk.updated_at <= :endTime', { endTime: options.endTime });
    }

    const order = options.order ?? 'DESC';

    if (options.afterTime && options.afterId) {
      query = query.andWhere(
        ...keysetSeek('chunk.updated_at', 'chunk.id', order, options.afterTime, options.afterId),
      );
    }

    query = query.orderBy('chunk.updated_at', order).addOrderBy('chunk.id', order);

    if (options.limit) {
      query = query.limit(options.limit);
    }

    const rows = await query.getRawMany<{ id: string }>();

    return rows.map((row) => ({ id: row.id, type: 'file-chunk' as IndexableEntity }));
  }

  /**
   * True total of document chunks matching the same filters {@link getEntitiesForFileChunks}
   * applies (minus the pagination-only `limit`/`order`/`afterTime`/`afterId`) — a real
   * `COUNT(*)`, not the length of one `limit`-bounded page of identifiers. See
   * CalendarEventService.countEntitiesForEvents.
   */
  async countEntitiesForFileChunks(
    context: ServiceContext,
    options: { startTime?: Date; endTime?: Date },
  ): Promise<number> {
    let query = this.chunkRepository
      .createQueryBuilder('chunk')
      .where('chunk.user_id = :userId', { userId: context.userId });

    if (options.startTime) {
      query = query.andWhere('chunk.updated_at >= :startTime', { startTime: options.startTime });
    }

    if (options.endTime) {
      query = query.andWhere('chunk.updated_at <= :endTime', { endTime: options.endTime });
    }

    return query.getCount();
  }
}
