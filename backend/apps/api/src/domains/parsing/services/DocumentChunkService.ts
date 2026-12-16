import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { type ServiceContext, SYSTEM_USER } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { keysetSeek } from '@ci/common/persistence';
import { type EntityIdentifier, type IndexableEntity } from '@ci/domains/search-next';

import { FileChunkEntity, type FileChunk } from '../entities/FileChunkEntity';
import { type CreateChunkDto } from '../types';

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
  async replaceForFile(userId: string, fileId: string, chunks: CreateChunkDto[]): Promise<FileChunk[]> {
    if (!userId || !fileId || chunks.some((chunk) => chunk.userId !== userId || chunk.fileId !== fileId)) {
      throw new Error('Parsed chunks do not belong to this file');
    }

    return this.chunkRepository.manager.transaction(async (manager) => {
      const owned = await manager.query(
        'SELECT id FROM ci.files WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE',
        [fileId, userId],
      );

      if (!owned.length) {
        throw new Error('The file is no longer available to this owner');
      }

      const repository = manager.getRepository(FileChunkEntity);
      await repository.delete({ userId, fileId });

      // Keep every INSERT far under the PostgreSQL protocol's parameter
      // limit. A later failure rolls back the delete and all prior batches.
      const rows = chunks.map((chunk) => repository.create({ ...chunk, id: uuidv7() }));
      const batchSize = 500;
      for (let offset = 0; offset < rows.length; offset += batchSize) {
        await repository.save(rows.slice(offset, offset + batchSize));
      }

      return rows;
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
