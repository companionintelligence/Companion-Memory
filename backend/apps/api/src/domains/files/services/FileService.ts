import { createHash } from 'crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'stream/promises';

import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull, type FindOptionsWhere, type SelectQueryBuilder } from 'typeorm';
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid';

import { isUniqueViolation } from '@ci/common/constants';
import { SYSTEM_USER, type ServiceContext, type UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { type HourlyActivityOptions, touchedHourlyBucketsSql } from '@ci/common/persistence';
import { keysetSeek } from '@ci/common/persistence';
import { serves } from '@ci/common/roles';
import config from '@ci/configuration';
import { EventService } from '@ci/domains/events';
import { FileUpdatedEvent, FileUploadedEvent } from '@ci/domains/files/events';
import type { EntityIdentifier, IndexableEntity } from '@ci/domains/search-next';

import { SignedFile, FileEntity } from '../entities/FileEntity';
import { type FileKind, fileKindsPredicate } from '../fileKinds';
import { FileVariant, type CreateFileDto, type UpdateFileDto, type UploadFileDto } from '../types';

import { downloadResponseOverrides } from './downloadResponse';
import {
  FILE_TEXT_COVERAGE_SQL,
  toFileTextCoverage,
  type FileTextCoverage,
  type FileTextCoverageRow,
} from './fileTextCoverage';

/** A uuid's shape, any version: what `ci.events.event_id` holds. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BUCKET_REGION = config.staticfiles.bucket ?? 'us-east-1';
const SIGNATURE_URL = config.staticfiles.auth.signatureUrl ?? config.staticfiles.storageUrl;

/**
 * Hourly UTC per-user file count. Declared locally so this domain carries no
 * dependency on aggregating consumers; they enforce the shape structurally
 * where they consume it.
 */
export interface HourlyFileCount {
  userId: string;
  bucketStart: Date;
  count: number;
}

/** The smallest part of a multipart upload the S3 API takes, for every part but the last. */
const MIN_PART_BYTES = 5 * 1024 * 1024;
/** The most parts one multipart upload may have. */
const MAX_PARTS = 10_000;
/**
 * The largest part size this writer picks, whatever size the caller expects:
 * the expected size comes from the caller's input (an archive's chunk count),
 * and a part is held in memory until it goes out. A part goes out once it
 * reaches this size, so it can run over by the last piece written. 10,000 of
 * these is 625 GiB.
 */
const MAX_PART_BYTES = 64 * 1024 * 1024;
// A single PUT cannot carry a large camera original. Keep small uploads on
// the existing path, including the common case of thumbnails and previews.
const MULTIPART_THRESHOLD = 5 * 1024 ** 3;

/**
 * One object written a piece at a time, from {@link FileService.openObjectWriter}.
 * Nothing shows under the key until {@link ObjectWriter.finish}.
 */
export interface ObjectWriter {
  /** Add the object's next bytes. */
  write(piece: Buffer): Promise<void>;
  /** Store the object. */
  finish(): Promise<void>;
  /** Give the object up. An upload in progress is aborted, so none of its parts stay in the store. */
  abort(): Promise<void>;
}

/**
 * Writes an object as a multipart upload, a part at a time, holding at most
 * one part. An object that never fills a part (most files and an empty one)
 * is stored with one PutObject at the end instead, so it costs no more than
 * `putObject` did.
 */
class MultipartObjectWriter implements ObjectWriter {
  private pending: Buffer[] = [];

  private pendingBytes = 0;

  private uploadId: string | null = null;

  private readonly parts: CompletedPart[] = [];

  /**
   * Set by finish, by abort and by a part that failed to go out. A second
   * finish would store an empty object over the first. After a failed part
   * its bytes are gone, so a finish would store the object without them.
   */
  private closed = false;

  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly key: string,
    private readonly partBytes: number,
    private readonly contentType?: string,
  ) {}

  async write(piece: Buffer): Promise<void> {
    this.assertOpen();
    this.pending.push(piece);
    this.pendingBytes += piece.length;

    if (this.pendingBytes >= this.partBytes) {
      try {
        await this.uploadPart();
      } catch (error) {
        this.closed = true;
        throw error;
      }
    }
  }

  async finish(): Promise<void> {
    this.assertOpen();
    // Closed before the first request. A finish that fails is followed by
    // abort (which still works) but never by another write or finish.
    this.closed = true;

    if (this.uploadId === null) {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.key,
          Body: this.takePending(),
          ContentType: this.contentType,
        }),
      );

      return;
    }

    // The last part may be smaller than the minimum.
    if (this.pendingBytes > 0) {
      await this.uploadPart();
    }

    await this.s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: this.key,
        UploadId: this.uploadId,
        MultipartUpload: { Parts: this.parts },
      }),
    );
    this.uploadId = null;
  }

  async abort(): Promise<void> {
    this.closed = true;
    this.pending = [];
    this.pendingBytes = 0;

    if (this.uploadId === null) {
      return;
    }

    const uploadId = this.uploadId;

    this.uploadId = null;
    await this.s3.send(
      new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: this.key, UploadId: uploadId }),
    );
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`The object writer for key ${this.key} is closed: it finished, failed or was aborted`);
    }
  }

  private async uploadPart(): Promise<void> {
    if (this.uploadId === null) {
      const created = await this.s3.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: this.key,
          ContentType: this.contentType,
        }),
      );

      if (!created.UploadId) {
        throw new Error(`The object store started no upload for key: ${this.key}`);
      }

      this.uploadId = created.UploadId;
    }

    const body = this.takePending();
    const partNumber = this.parts.length + 1;
    const uploaded = await this.s3.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: this.key,
        UploadId: this.uploadId,
        PartNumber: partNumber,
        Body: body,
      }),
    );

    this.parts.push({ ETag: uploaded.ETag, PartNumber: partNumber });
  }

  /** The pending pieces as one buffer, emptying them. A lone piece goes as it is, not copied. */
  private takePending(): Buffer {
    const body = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending, this.pendingBytes);

    this.pending = [];
    this.pendingBytes = 0;

    return body;
  }
}

/** Shape of every `ci.files.key` — the column is `uuid`, minted by `uuidv4()` on upload. */
const UUID_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The bucket and key a signed object-store link points at, from any of the forms the app holds
 * it in: absolute (`https://memory.example/static/...`), app-relative (`/static/...`) or as
 * signed (`/<bucket>/<key>?...`). Null for anything else, including a key that is not a UUID --
 * no row could match it.
 */
export function parseSignedLink(link: string): { bucket: string; key: string } | null {
  try {
    const path = new URL(link, 'http://placeholder.invalid').pathname;
    const segments = path
      .replace(/^\/static(?=\/)/, '')
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent);

    if (segments.length !== 2 || !UUID_KEY.test(segments[1])) {
      return null;
    }

    return { bucket: segments[0], key: segments[1] };
  } catch {
    return null;
  }
}

/**
 * Leaves out the files an event already shows: those stamped with an `event_id`,
 * and those wrapped by a content row that links to an event (the link from
 * content to file is `content.external_id`; see ContentService.findIdsByFileIds).
 * An imported photo is both a file and an event at its taken date, so a browse
 * that merges events would otherwise list it twice, once at its row write time.
 */
function excludeEventLinkedFiles(query: SelectQueryBuilder<FileEntity>): SelectQueryBuilder<FileEntity> {
  return query.andWhere('file.event_id IS NULL').andWhere(
    `NOT EXISTS (
      SELECT 1 FROM ci.content linked
      WHERE linked.user_id = file.user_id
        AND linked.external_id = file.id::text
        AND (linked.external_id_kind = 'file' OR linked.external_id_kind IS NULL)
        AND linked.event_id IS NOT NULL
    )`,
  );
}

@Injectable()
export class FileService implements OnModuleInit {
  private s3 = new S3Client({
    endpoint: config.staticfiles.storageUrl,
    // Minio doesn't care about the region, but we're specifying this default just to make S3 happy. May not be needed.
    region: BUCKET_REGION,
    // This is so the client is forced to use http://localhost:9000/example-bucket instead of subdomains.
    // We don't want file paths resolving to http://example-bucket.localhost:9000.
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.staticfiles.auth.accessKeyId,
      secretAccessKey: config.staticfiles.auth.secretAccessKey,
    },
  });

  private signatureS3 = new S3Client({
    endpoint: SIGNATURE_URL,
    region: BUCKET_REGION,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.staticfiles.auth.accessKeyId,
      secretAccessKey: config.staticfiles.auth.secretAccessKey,
    },
  });

  constructor(
    @InjectRepository(FileEntity)
    private readonly fileRepository: Repository<FileEntity>,
    private readonly eventService: EventService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(FileService.name);
  }

  /**
   * Whether the object store answers for the configured bucket right now, for System status.
   * Unlike `onModuleInit` it never creates the bucket, and it gives up after 1.5 seconds so a
   * store that accepts the connection and goes quiet cannot hold the check. Rejects when it is unreachable.
   */
  async checkStorage(): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: config.staticfiles.bucket }), {
      abortSignal: AbortSignal.timeout(1_500),
    });
  }

  async onModuleInit() {
    // Web-role work: two processes racing HeadBucket→CreateBucket is a boot
    // failure waiting on a timing; the web process (present in every
    // topology) owns ensuring the bucket.
    if (!serves('web')) {
      return;
    }

    try {
      await this.s3.send(
        new HeadBucketCommand({
          Bucket: config.staticfiles.bucket,
        }),
      );

      this.logger.debug('S3 bucket exists, skipping creation');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (err: any) {
      if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) {
        this.logger.debug('S3 bucket does not exist, creating a new bucket');

        await this.s3.send(
          new CreateBucketCommand({
            Bucket: config.staticfiles.bucket,
          }),
        );
      } else {
        throw err;
      }
    }
  }

  /**
   * Refuses an upload's direct `eventId` unless it is one of the caller's own events.
   *
   * It used to be stored as given. The column is a uuid with a foreign key to `ci.events`, so any
   * existing event id passed, another account's included, and pinned this file to it; anything else
   * failed in the database as a 500. Read straight from `ci.events` (`event_id`, `user_id`) so the
   * files domain still imports nothing from the memory domain.
   */
  private async assertOwnEvent(context: UserServiceContext, eventId: string): Promise<void> {
    if (!UUID_SHAPE.test(eventId)) {
      throw new BadRequestException('eventId must be an event id');
    }

    const rows: unknown[] = await this.fileRepository.manager.query(
      'SELECT 1 FROM ci.events WHERE event_id = $1 AND user_id = $2 LIMIT 1',
      [eventId, context.userId],
    );

    if (rows.length === 0) {
      throw new BadRequestException('eventId names no event of yours');
    }
  }

  async create(context: UserServiceContext, file: CreateFileDto): Promise<SignedFile> {
    if (file.eventId) {
      await this.assertOwnEvent(context, file.eventId);
    }

    if (file.externalId) {
      const existing = await this.findByExternalId(context, file.externalId);

      if (existing) {
        this.logger.debug('File with same external ID already exists', {
          existingFileId: existing.id,
        });

        // A pointer row written before rows recorded their connection (or by a
        // connection since removed) is adopted by the one syncing it now, so
        // a later disconnect can find it.
        if (file.connectionId) {
          await this.fileRepository.update(
            { id: existing.id, userId: context.userId, connectionId: IsNull() },
            { connectionId: file.connectionId },
          );
        }

        return existing;
      }
    }

    const hash = await this.getFileHash(file);

    // Hash dedup is for ORIGINALS only. A PREVIEW/THUMBNAIL row belongs to
    // its parent; two parents whose derived bytes happen to match are two
    // rows. Deduping them was how previews went missing: the 300px frame of
    // one video is byte-identical to the 300px frame of a re-upload of the
    // same footage, so the SECOND parent's preview resolved to the first's
    // and no row was written for it — the listener then reported success
    // and the file had no thumbnail, permanently. Concurrent preview jobs
    // raced past the check (the ledger showed 20 previews over 14 hashes on
    // one connector alone), which is what made the loss look random.
    if (hash && (file.variant ?? FileVariant.ORIGINAL) === FileVariant.ORIGINAL) {
      const existing = await this.findByHash(context, hash);

      if (existing) {
        this.logger.debug('File with same hash already exists', {
          existingFileId: existing.id,
        });

        return existing;
      }
    }

    const bucket = file.externalId ? null : config.staticfiles.bucket;
    const key = bucket ? uuidv4() : null;

    const entity = this.fileRepository.create({
      id: uuidv7(),
      filename: file.filename,
      contentType: file.contentType ?? 'application/octet-stream',
      size: file.size,
      width: file.width ?? null,
      height: file.height ?? null,
      variant: file.variant ?? FileVariant.ORIGINAL,
      title: file.title ?? null,
      description: file.description ?? null,
      externalId: file.externalId ?? null,
      connectionId: file.connectionId ?? null,
      bucket,
      key,
      hash,
      parentId: file.parentId,
      userId: context.userId,
      externalCreatedAt: file.externalCreatedAt,
      externalUpdatedAt: file.externalUpdatedAt,
      // A direct eventId was checked to be one of the caller's own events
      // (`assertOwnEvent`, a read of `ci.events` that imports nothing from the
      // memory domain). captureTickId's resolution to an
      // eventId, when no direct id is given, happens asynchronously from the
      // memory domain instead — see `linkEvent` below.
      eventId: file.eventId ?? null,
      captureTickId: file.captureTickId ?? null,
    });

    // Bytes BEFORE the row. This used to save first and upload second, so a
    // store refusal (a full disk: "minimum free drive threshold") threw AFTER
    // the row committed — leaving a `ci.files` row that claims bytes nobody
    // holds. A real import leaked 5,258 of them: every consumer 404s on the
    // signed URL, and worse, the row carries the content HASH, so the dedup
    // above then "deduplicates" any future upload of the same bytes against an
    // object that does not exist — a phantom that poisons its own repair.
    // This order fails the other way: a save that dies after a successful PUT
    // strands an unreferenced object in the store, which wastes bytes but
    // breaks nothing and lies to nobody. The one save failure that PROVES no
    // row was written — a unique index refusing it (at most one PLAYBACK per
    // original) — deletes the object it just put, below.
    const uploaded = file.externalId == null && bucket != null && key != null;

    if (uploaded) {
      const putOptions = {
        Bucket: bucket,
        Key: key,
        ContentType: entity.contentType,
      };

      if (file.buffer) {
        await this.s3.send(
          new PutObjectCommand({
            ...putOptions,
            Body: file.buffer,
          }),
        );
      } else if (file.path) {
        const bytes = file.size ?? (await stat(file.path)).size;
        if (bytes >= MULTIPART_THRESHOLD) {
          await this.uploadLargeFile(file.path, bucket, key, entity.contentType, bytes);
        } else {
          await this.s3.send(
            new PutObjectCommand({
              ...putOptions,
              Body: createReadStream(file.path),
            }),
          );
        }
      }
    }

    let result: FileEntity;

    try {
      result = await this.fileRepository.save(entity);
    } catch (err: unknown) {
      // Only a unique violation: any other failure (a dropped connection
      // mid-commit) may have written the row after all, and deleting its
      // bytes then would make exactly the phantom described above.
      if (uploaded && isUniqueViolation(err)) {
        await this.deleteObjects(bucket, [key]).catch((cleanupErr: unknown) => {
          this.logger.warn('Could not delete the object of a file row a unique index refused', {
            bucket,
            key,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        });
      }

      throw err;
    }

    return this.signFile(result);
  }

  /**
   * Stamp `event_id` onto an already-created file — the second half of the
   * capture-correlation resolution described on `FileEntity.eventId`.
   *
   * This domain cannot itself resolve a `captureTickId` to an event (that
   * needs `ci.events`, owned by the memory domain, which this domain must
   * never import). Instead the memory domain resolves it — its
   * `FileUploadedEvent` listener looks up the event carrying the same
   * correlator and calls this — and this method just persists the answer.
   * A targeted write like {@link setDimensions}: no `FileUpdatedEvent`, so
   * linking doesn't fan out a spurious re-index of a file nothing about its
   * own content changed.
   */
  async linkEvent(context: ServiceContext, id: string, eventId: string): Promise<void> {
    await this.fileRepository.update(
      {
        id,
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
      },
      { eventId },
    );
  }

  async findAll(context: ServiceContext): Promise<SignedFile[]> {
    const result = await this.fileRepository.find({
      where: {
        variant: FileVariant.ORIGINAL,
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
      order: {
        createdAt: 'DESC',
      },
    });

    return this.signFiles(result);
  }

  /**
   * One newest-first page of ORIGINAL files, paginated IN SQL.
   *
   * The files browse used to go through {@link findAll}: every page request
   * loaded the whole library and pre-signed a URL for every row before the
   * resolver sliced its 50 — on a real 19,747-file library that is ~20k
   * SigV4 signatures of CPU work on the event loop PER PAGE, which froze the
   * entire API for seconds while it ran (every other request queued behind
   * it) and repeated on every scroll. Here the database returns one page and
   * only that page is signed.
   *
   * Keyset cursor on (created_at, id) rather than OFFSET, so a page stays
   * O(page) however deep the scroll goes and rows created mid-scroll cannot
   * shift the window. The id tiebreak makes the order total — created_at
   * alone left equal-timestamp rows (bulk imports produce many) in an order
   * the planner was free to change between pages, repeating or dropping rows
   * at page seams. An unknown `afterId` reads as "from the start", matching
   * what the in-memory paginator did with a stale cursor.
   *
   * The anchor's `created_at` is read as TEXT, never through the entity. The
   * column is `timestamptz(6)`: microseconds, `DEFAULT now()`, and a bulk
   * upload stamps a whole batch with one. The driver hands an entity's
   * `Date` back at MILLISECONDS (`.123456` reads as `.123`), so a seek bound
   * to it sorted the anchor BEFORE ITSELF: `(created_at, id) < (.123, :id)`
   * is false for every file of the anchor's instant, and the rest of the
   * batch at a page boundary was never served, while `totalCount` counted
   * it. The text is Postgres' own spelling with the microseconds intact, and
   * bound back it is parsed as the column's own type, so the anchor is the
   * file's exact `(created_at, id)`.
   *
   * The seek stays a row-value comparison, not the bounded OR of
   * `keysetSeekExact`: there is no index on `created_at` here today, so both
   * plan as a scan, a filter and a top-N sort, and if one is added this form
   * is the exact index range (see `ItemService.findPage`, which has one).
   */
  async findPage(
    context: ServiceContext,
    page: { limit: number; afterId?: string | null },
  ): Promise<{ files: SignedFile[]; totalCount: number; hasNextPage: boolean }> {
    const scope = {
      variant: FileVariant.ORIGINAL,
      ...(context.userId !== SYSTEM_USER && {
        userId: context.userId,
      }),
    };

    const totalCount = await this.fileRepository.count({ where: scope });

    // The originals this call may see, for the page and for the anchor alike: a file the page could
    // not return (another user's, a variant, a soft-deleted one) is not an anchor either.
    const visible = () => {
      const originals = this.fileRepository
        .createQueryBuilder('file')
        .where('file.variant = :variant', { variant: scope.variant });

      if (scope.userId != null) {
        originals.andWhere('file.user_id = :userId', { userId: scope.userId });
      }

      return originals;
    };

    const query = visible()
      .orderBy('file.created_at', 'DESC')
      .addOrderBy('file.id', 'DESC')
      // One extra row answers hasNextPage without a second count.
      .take(page.limit + 1);

    if (page.afterId) {
      const anchor = await visible()
        .select('file.id', 'anchor_id')
        .addSelect('CAST(file.created_at AS text)', 'anchor_created_at')
        .andWhere('file.id = :anchorId', { anchorId: page.afterId })
        .getRawOne<{ anchor_id: string; anchor_created_at: string | null }>();

      if (anchor?.anchor_created_at != null) {
        query.andWhere('(file.created_at, file.id) < (:anchorCreatedAt, :anchorId)', {
          anchorCreatedAt: anchor.anchor_created_at,
          anchorId: anchor.anchor_id,
        });
      }
    }

    const rows = await query.getMany();
    const hasNextPage = rows.length > page.limit;

    return {
      files: await this.signFiles(rows.slice(0, page.limit)),
      totalCount,
      hasNextPage,
    };
  }

  async findTextCoverage(context: UserServiceContext, ids: readonly string[]): Promise<FileTextCoverage[]> {
    if (!context.userId || ids.length === 0) {
      return [];
    }

    const rows: FileTextCoverageRow[] = await this.fileRepository.manager.query(FILE_TEXT_COVERAGE_SQL, [
      context.userId,
      ids,
    ]);

    return rows.map(toFileTextCoverage);
  }

  async findById(context: ServiceContext, id: string): Promise<SignedFile | null> {
    const result = await this.fileRepository.findOne({
      where: {
        id,
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
    });

    return result ? this.signFile(result) : null;
  }

  /**
   * Fresh signed links for links this service signed earlier, in the order given; null for a
   * link that names no file the caller owns (or is not one of ours at all).
   *
   * Signed links expire (`staticfiles.auth.signatureTTL`), and the web app keeps them in its
   * query cache for as long as it is open, so a photo shown again after that fails. The app
   * sends the failed link back here rather than re-running whatever query first produced it.
   * A link is `[<origin>][/static]/<bucket>/<key>?<signature>`; the bucket and key name the
   * `ci.files` row, which must belong to the caller -- the key alone is not a secret, it rides
   * in every link -- and the row is re-signed exactly as it was first signed. One query for
   * the whole batch, by (bucket, key) within the caller's own rows.
   */
  async resignLinks(context: ServiceContext, links: string[]): Promise<(string | null)[]> {
    const wanted = links.map((link) => parseSignedLink(link));
    const keys = [...new Set(wanted.flatMap((target) => (target ? [target.key] : [])))];

    if (keys.length === 0) {
      return links.map(() => null);
    }

    const rows = await this.fileRepository.find({
      where: {
        key: In(keys),
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
      },
    });
    const signed = new Map<string, string>();

    for (const file of await this.signFiles(rows)) {
      if (file.bucket != null && file.key != null && file.url) {
        signed.set(`${file.bucket}/${file.key}`, file.url);
      }
    }

    return wanted.map((target) => (target ? (signed.get(`${target.bucket}/${target.key}`) ?? null) : null));
  }

  async findByIds(context: ServiceContext, ids: string[]): Promise<(SignedFile | null)[]> {
    if (ids.length === 0) {
      return [];
    }

    const entities = await this.fileRepository.find({
      where: {
        id: In(ids),
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
    });

    const signedFiles = await this.signFiles(entities);

    const map = new Map(signedFiles.map((file) => [file.id, file]));

    return ids.map((id) => map.get(id) ?? null);
  }

  /**
   * Lightweight identifiers for the most-recent original files, for the
   * unified search/explorer feed. Restricted to ORIGINAL variants so
   * thumbnails/derivatives don't surface. Full entities resolved downstream.
   */
  async getEntitiesForFiles(
    context: ServiceContext,
    options: {
      limit?: number;
      startTime?: Date;
      endTime?: Date;
      afterTime?: Date;
      afterId?: string;
      order?: 'ASC' | 'DESC';
      /** Only these kinds of file (see `fileKinds.ts`); absent means every kind. */
      kinds?: readonly FileKind[];
      /** Drop files an event already shows (see {@link excludeEventLinkedFiles}). */
      excludeEventLinked?: boolean;
    } = {},
  ): Promise<EntityIdentifier<IndexableEntity>[]> {
    let query = this.fileRepository
      .createQueryBuilder('file')
      .select('file.id', 'id')
      .where('file.user_id = :userId', { userId: context.userId })
      .andWhere('file.variant = :variant', { variant: FileVariant.ORIGINAL });

    if (options.excludeEventLinked) {
      query = excludeEventLinkedFiles(query);
    }

    if (options.kinds && options.kinds.length > 0) {
      const kinds = fileKindsPredicate('file.content_type', options.kinds);
      query = query.andWhere(kinds.sql, kinds.params);
    }

    if (options.startTime) {
      query = query.andWhere('file.updated_at >= :startTime', { startTime: options.startTime });
    }

    if (options.endTime) {
      query = query.andWhere('file.updated_at <= :endTime', { endTime: options.endTime });
    }

    // Composite keyset: page strictly past (afterTime, afterId) in (updated_at, id), in `order`.
    const order = options.order ?? 'DESC';

    if (options.afterTime && options.afterId) {
      query = query.andWhere(
        ...keysetSeek('file.updated_at', 'file.id', order, options.afterTime, options.afterId),
      );
    }

    // Deterministic tiebreak so same-timestamp rows page consistently: the id runs the way the time does.
    query = query.orderBy('file.updated_at', order).addOrderBy('file.id', order);

    if (options.limit) {
      query = query.limit(options.limit);
    }

    const rows = await query.getRawMany<{ id: string }>();

    return rows.map((row) => ({ id: row.id, type: 'file' as IndexableEntity }));
  }

  /**
   * True total of files matching the same filters {@link getEntitiesForFiles} applies (minus
   * the pagination-only `limit`/`order`/`afterTime`/`afterId`) — a real `COUNT(*)`, not the
   * length of one `limit`-bounded page of identifiers. See CalendarEventService.countEntitiesForEvents.
   */
  async countEntitiesForFiles(
    context: ServiceContext,
    options: { startTime?: Date; endTime?: Date; kinds?: readonly FileKind[]; excludeEventLinked?: boolean },
  ): Promise<number> {
    let query = this.fileRepository
      .createQueryBuilder('file')
      .where('file.user_id = :userId', { userId: context.userId })
      .andWhere('file.variant = :variant', { variant: FileVariant.ORIGINAL });

    if (options.excludeEventLinked) {
      query = excludeEventLinkedFiles(query);
    }

    if (options.kinds && options.kinds.length > 0) {
      const kinds = fileKindsPredicate('file.content_type', options.kinds);
      query = query.andWhere(kinds.sql, kinds.params);
    }

    if (options.startTime) {
      query = query.andWhere('file.updated_at >= :startTime', { startTime: options.startTime });
    }

    if (options.endTime) {
      query = query.andWhere('file.updated_at <= :endTime', { endTime: options.endTime });
    }

    return query.getCount();
  }

  /**
   * Of `ids`, the files that are one of `kinds`. For the search paths whose
   * candidates come from the index (a query, a tag) rather than from the
   * timed browse above, so the kinds filter holds there too.
   */
  async filterIdsByKind(
    context: ServiceContext,
    ids: readonly string[],
    kinds: readonly FileKind[],
  ): Promise<Set<string>> {
    if (ids.length === 0 || kinds.length === 0) {
      return new Set(ids);
    }

    const predicate = fileKindsPredicate('file.content_type', kinds);
    const rows = await this.fileRepository
      .createQueryBuilder('file')
      .select('file.id', 'id')
      .where('file.id IN (:...ids)', { ids: [...ids] })
      .andWhere(context.userId === SYSTEM_USER ? '1 = 1' : 'file.user_id = :userId', {
        userId: context.userId,
      })
      .andWhere(predicate.sql, predicate.params)
      .getRawMany<{ id: string }>();

    return new Set(rows.map((row) => row.id));
  }

  async findByHash(context: UserServiceContext, fileHash: string): Promise<SignedFile | null> {
    const result = await this.fileRepository.findOne({
      where: {
        hash: fileHash,
        userId: context.userId,
      },
    });

    if (result == null) {
      return null;
    }

    return this.signFile(result);
  }

  /**
   * Delete POINTER rows (no stored bytes) by their external ids. For a cloud
   * folder that turned out to be a data export: its files were first recorded
   * as ordinary pointers, and once the export is imported for real those rows
   * describe nothing a person would look for. Rows holding bytes are never
   * touched, whatever their external id.
   */
  async removePointersByExternalIds(context: UserServiceContext, externalIds: string[]): Promise<number> {
    let removed = 0;

    for (let i = 0; i < externalIds.length; i += 1000) {
      const result = await this.fileRepository.delete({
        userId: context.userId,
        externalId: In(externalIds.slice(i, i + 1000)),
        bucket: IsNull(),
      });

      removed += result.affected ?? 0;
    }

    return removed;
  }

  async findByExternalId(context: UserServiceContext, externalId: string): Promise<SignedFile | null> {
    const result = await this.fileRepository.findOne({
      where: {
        externalId,
        userId: context.userId,
      },
    });

    if (result == null) {
      return null;
    }

    return this.signFile(result);
  }

  async findVariantByParentId(
    context: ServiceContext,
    id: string,
    variant: FileVariant,
  ): Promise<SignedFile | null> {
    const result = await this.fileRepository.findOne({
      where: {
        parentId: id,
        variant,
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
    });

    if (result == null) {
      return null;
    }

    return this.signFile(result);
  }

  async findVariantsByParentIds(
    context: ServiceContext,
    parentIds: string[],
    variant: FileVariant,
  ): Promise<(SignedFile | null)[]> {
    const byKind = await this.findVariantsOfKindsByParentIds(context, parentIds, [variant]);

    return byKind[variant];
  }

  /**
   * Several variant kinds of each parent in ONE query — the PREVIEW and the
   * PLAYBACK of a page of media originals, say. Each kind comes back aligned
   * with `parentIds` (null where that parent has none), the shape
   * {@link findVariantsByParentIds} returns for one kind.
   *
   * A loader that needs two derivatives calls this rather than
   * `findVariantsByParentIds` once per kind, so a page stays one variants
   * query per hop: PLAYBACK added beside PREVIEW as a second call doubled the
   * content and event media loaders' query count
   * (ContentResolver.batching.test.ts holds the count).
   */
  async findVariantsOfKindsByParentIds<V extends FileVariant>(
    context: ServiceContext,
    parentIds: string[],
    variants: readonly V[],
  ): Promise<Record<V, (SignedFile | null)[]>> {
    // Keyed by the column's own type: `ci.files.variant` is a varchar.
    const byKind = new Map<string, Map<string | null, SignedFile>>(
      variants.map((variant) => [variant, new Map()]),
    );

    if (parentIds.length > 0 && variants.length > 0) {
      const entities = await this.fileRepository.find({
        where: {
          parentId: In(parentIds),
          variant: In([...variants]),
          ...(context.userId !== SYSTEM_USER && {
            userId: context.userId,
          }),
        },
      });

      for (const file of await this.signFiles(entities)) {
        byKind.get(file.variant)?.set(file.parentId, file);
      }
    }

    return Object.fromEntries(
      variants.map((variant) => [variant, parentIds.map((id) => byKind.get(variant)?.get(id) ?? null)]),
    ) as Record<V, (SignedFile | null)[]>;
  }

  async upload(context: UserServiceContext, file: UploadFileDto): Promise<SignedFile> {
    const { file: uploaded } = await this.uploadWithDedupInfo(context, file);

    return uploaded;
  }

  /**
   * Same upload pipeline as {@link upload} (hash-dedup against the store,
   * create + FileUploadedEvent fan-out for new content), but ALSO reports
   * whether the content was deduplicated against an already-stored file —
   * `deduped: true` means no new file row/object was created and `file` is the
   * pre-existing one. Extracted so the batch `POST /v1/files` endpoint can
   * honor its per-input `{ filename, sha256, id, deduped }` contract without
   * forking the pipeline; `upload` (and thus `POST /files/upload`) delegates
   * here and behaves exactly as before.
   */
  async uploadWithDedupInfo(
    context: UserServiceContext,
    file: UploadFileDto,
  ): Promise<{ file: SignedFile; deduped: boolean }> {
    const {
      thingCapture = false,
      skipDescription = false,
      model,
      memoryCapture = false,
      capturedAt,
      ...uploadData
    } = file;
    const hash = await this.getFileHash(uploadData);
    // Carried only when set, so the payload of an ordinary upload is unchanged.
    const captureFlags = memoryCapture
      ? { memoryCapture: true, ...(capturedAt ? { capturedAt: capturedAt.toISOString() } : {}) }
      : {};

    if (hash) {
      const existing = await this.findByHash(context, hash);

      if (existing) {
        this.logger.debug('File with same hash already exists, skipping upload', {
          existingFileId: existing.id,
        });

        // A dedup hit is silent for a plain upload (the pipeline has seen the
        // bytes once already), but a thing capture still wants its vision
        // pass and a memory capture still wants its content row — both
        // listeners are idempotent on the existing file.
        if (thingCapture || memoryCapture) {
          await this.eventService.send(FileUploadedEvent, {
            fileId: existing.id,
            userId: context.userId,
            thingCapture,
            skipDescription,
            model,
            ...captureFlags,
          });
        }

        return { file: existing, deduped: true };
      }
    }

    const created = await this.create(context, {
      ...uploadData,
      variant: FileVariant.ORIGINAL,
    });

    await this.eventService.send(FileUploadedEvent, {
      fileId: created.id,
      userId: context.userId,
      thingCapture,
      skipDescription,
      model,
      ...captureFlags,
    });

    return { file: created, deduped: false };
  }

  private async uploadLargeFile(
    path: string,
    bucket: string,
    key: string,
    contentType: string,
    bytes: number,
  ): Promise<void> {
    if (bytes > MAX_PARTS * MAX_PART_BYTES) {
      throw new BadRequestException('File exceeds the supported multipart upload size');
    }

    const partBytes = Math.max(MIN_PART_BYTES, Math.ceil(bytes / MAX_PARTS));
    const writer = new MultipartObjectWriter(this.s3, bucket, key, partBytes, contentType);
    let transferred = 0;
    try {
      for await (const chunk of createReadStream(path)) {
        transferred += chunk.length;
        if (transferred > bytes) {
          throw new Error('File grew during upload');
        }

        await writer.write(chunk);
      }

      if (transferred !== bytes) {
        throw new Error('File ended early during upload');
      }

      await writer.finish();
    } catch (error) {
      try {
        await writer.abort();
      } catch {
        this.logger.warn('Could not abort a failed multipart upload', { key });
      }

      throw error;
    }
  }

  async putObject(_context: ServiceContext, bucket: string, key: string, body: Buffer): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
      }),
    );
  }

  /**
   * Write an object a piece at a time, for a writer that gets its bytes in
   * pieces and must not hold them all (the account import restores a file
   * chunk by chunk). `expectedBytes`, when known, sizes the parts so a large
   * object stays under the store's part count, up to {@link MAX_PART_BYTES}.
   */
  openObjectWriter(_context: ServiceContext, bucket: string, key: string, expectedBytes = 0): ObjectWriter {
    return new MultipartObjectWriter(
      this.s3,
      bucket,
      key,
      Math.min(MAX_PART_BYTES, Math.max(MIN_PART_BYTES, Math.ceil(expectedBytes / MAX_PARTS))),
    );
  }

  /**
   * Delete objects from a bucket.
   *
   * Written for the account purge: until it existed nothing in this repository
   * ever deleted an object, so every file an account uploaded outlived the row
   * that pointed at it. S3's batch delete is idempotent for missing keys, which
   * is what lets the purge re-run a page it already processed.
   *
   * `Quiet: true` suppresses the per-key success list; genuine failures still
   * come back in `Errors`, and one of those means the bytes are still there, so
   * it is raised rather than logged.
   */
  async deleteObjects(bucket: string, keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }

    // The API caps one DeleteObjects call at 1000 keys.
    for (let offset = 0; offset < keys.length; offset += 1000) {
      const page = keys.slice(offset, offset + 1000);

      const response = await this.s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: page.map((Key) => ({ Key })), Quiet: true },
        }),
      );

      if (response.Errors && response.Errors.length > 0) {
        const [first] = response.Errors;

        throw new Error(
          `Failed to delete ${response.Errors.length} object(s) from ${bucket}: ${first.Key} — ${first.Message}`,
        );
      }
    }
  }

  /**
   * Refuse a by-key read unless the caller owns the `ci.files` row that points
   * at `key`. Object keys are minted UUIDs, but they are not secrets — they ride
   * in every presigned `/static/` URL — and the two readers below took any key
   * on the caller's word, so a key learned from someone else's share link (or
   * planted in a row, as the account import once allowed) came back as bytes.
   * The check is on the ROW, not the object: ownership is a fact about
   * `ci.files.user_id`, and a soft-deleted row still names its owner, so the
   * lookup includes deleted rows (export reads those too). It runs once per
   * read, per file, in every background pass, so it must stay a single probe
   * of `files_user_id_key_idx` (user_id, key) — keep both columns in the WHERE.
   *
   * The system principal is exempt, exactly as every other scoped lookup in
   * this service exempts it: background jobs act for the appliance, not for a
   * person, and carry no user to check against.
   *
   * A key that is not even UUID-shaped cannot match any row (the column is
   * `uuid`), so it is refused up front rather than handed to Postgres to
   * reject with a type error.
   */
  private async assertOwnsKey(context: ServiceContext, key: string): Promise<void> {
    if (context.userId === SYSTEM_USER) {
      return;
    }

    if (!UUID_KEY.test(key)) {
      throw new NotFoundException('File not found');
    }

    const owned = await this.fileRepository.findOne({
      where: { key, userId: context.userId },
      select: { id: true },
      withDeleted: true,
    });

    if (!owned) {
      throw new NotFoundException('File not found');
    }
  }

  async getFileContent(context: ServiceContext, key: string): Promise<Uint8Array> {
    await this.assertOwnsKey(context, key);

    const response = await this.s3.send(
      new GetObjectCommand({
        Bucket: config.staticfiles.bucket,
        Key: key,
      }),
    );

    if (response.Body) {
      return response.Body.transformToByteArray();
    }

    throw new Error(`S3 object body was empty for key: ${key}`);
  }

  async getFileStream(context: ServiceContext, key: string): Promise<Readable> {
    return (await this.getFileStreamWithLength(context, key)).stream;
  }

  /**
   * The object as a stream, with the length in bytes the object store gave for
   * it: for a reader that has to say how much is coming before it has read it
   * (the account export numbers a file's chunks up front).
   */
  async getFileStreamWithLength(
    context: ServiceContext,
    key: string,
  ): Promise<{ stream: Readable; contentLength: number | undefined }> {
    await this.assertOwnsKey(context, key);

    const response = await this.s3.send(
      new GetObjectCommand({
        Bucket: config.staticfiles.bucket,
        Key: key,
      }),
    );

    if (!response.Body) {
      throw new Error(`S3 object body was empty for key: ${key}`);
    }

    // AWS SDK v3 SdkStream implements Symbol.asyncIterator, so we can
    // wrap it in a Node Readable without unsafe casts or web-stream mismatches.
    return {
      stream: Readable.from(response.Body as AsyncIterable<Uint8Array>),
      contentLength: response.ContentLength,
    };
  }

  async update(context: ServiceContext, id: string, data: UpdateFileDto): Promise<SignedFile | null> {
    const result = await this.fileRepository.update(
      {
        id,
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
      },
      data,
    );

    // No row matched (unknown id, or one owned by another user) — don't emit a
    // spurious FileUpdatedEvent to downstream re-index listeners.
    if (!result.affected) {
      return null;
    }

    await this.eventService.send(FileUpdatedEvent, { fileId: id });

    return this.findById(context, id);
  }

  /**
   * Persist the intrinsic pixel dimensions onto a file row.
   *
   * A targeted write — deliberately NOT routed through {@link update}: it skips
   * the `FileUpdatedEvent` (so the dimensions backfill recording ~18.8k files
   * doesn't fan out a flood of no-op re-index jobs) and writes width/height,
   * which the user-facing {@link UpdateFileDto} doesn't expose. User-scoped like
   * the rest of the service (SYSTEM_USER bypasses the scope).
   */
  async setDimensions(
    context: ServiceContext,
    id: string,
    dimensions: { width: number | null; height: number | null },
  ): Promise<void> {
    await this.fileRepository.update(
      {
        id,
        ...(context.userId !== SYSTEM_USER && { userId: context.userId }),
      },
      { width: dimensions.width, height: dimensions.height },
    );
  }

  async search(context: ServiceContext, query: FindOptionsWhere<FileEntity>): Promise<FileEntity[]> {
    return this.fileRepository.find({
      where: {
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
        ...query,
      },
    });
  }

  async getFileHash(file: CreateFileDto): Promise<string | null> {
    if (file.buffer) {
      return createHash('sha256').update(file.buffer).digest('hex');
    }

    if (file.path) {
      const hash = createHash('sha256');

      await pipeline(createReadStream(file.path), hash);

      return hash.digest('hex');
    }

    return null;
  }

  private async signFiles(files: FileEntity[]): Promise<SignedFile[]> {
    return Promise.all(files.map(this.signFile.bind(this)));
  }

  private async signFile(file: FileEntity): Promise<SignedFile> {
    const bucket = file.bucket;
    const key = file.key;

    if (bucket == null || key == null) {
      return {
        ...FileEntity.toEgressType(file),
        url: file.externalId,
      };
    }

    // Never the stored type verbatim: an uploader picks it, and these links open
    // on the app's own origin. See downloadResponse.ts.
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...downloadResponseOverrides(file.contentType, file.filename),
    });

    const url = await getSignedUrl(this.signatureS3, command, {
      expiresIn: config.staticfiles.auth.signatureTTL,
    });

    const parsedUrl = new URL(url);

    return {
      ...FileEntity.toEgressType(file),
      url: parsedUrl.pathname + parsedUrl.search,
    };
  }

  /**
   * Hourly UTC activity buckets for the activity rollup: files counted by
   * creation time, per user. Soft-deleted files are excluded automatically by
   * the query builder (FileEntity has a @DeleteDateColumn); ownerless rows are
   * skipped.
   */
  async aggregateHourlyActivity(options: HourlyActivityOptions = {}): Promise<HourlyFileCount[]> {
    const query = this.fileRepository
      .createQueryBuilder('file')
      .select('file.userId', 'user_id')
      .addSelect(`date_trunc('hour', file.createdAt, 'UTC')`, 'bucket_start')
      // Incrementally the builder's soft-delete filter is lifted and the count
      // made over live rows only, so a bucket whose files were all deleted comes
      // back as 0 and is pruned; in full the builder leaves deleted files out itself.
      .addSelect(
        options.changedSince ? 'COUNT(*) FILTER (WHERE file.deletedAt IS NULL)::int' : 'COUNT(*)::int',
        'count',
      )
      .where('file.userId IS NOT NULL')
      .groupBy('user_id')
      .addGroupBy('bucket_start');

    if (options.changedSince) {
      query.withDeleted().andWhere(
        touchedHourlyBucketsSql(
          { user: 'file.userId', bucket: 'file.createdAt' },
          // A soft delete stamps deleted_at; whether it moves updated_at is the ORM's business.
          {
            table: 'ci.files',
            userColumn: 'user_id',
            bucketColumn: 'created_at',
            changed: 'GREATEST(src.updated_at, src.deleted_at)',
          },
        ),
        { changedSince: options.changedSince },
      );
    }

    const rows: Array<{ user_id: string; bucket_start: Date; count: number }> = await query.getRawMany();

    return rows.map((row) => ({ userId: row.user_id, bucketStart: row.bucket_start, count: row.count }));
  }

  /**
   * Originals that are still missing a description but already have a PREVIEW
   * child — candidates to re-fire {@link PreviewGeneratedEvent} after the user
   * turns image description back on. Images and videos alike: a video's
   * preview is one extracted frame, and the description listener samples
   * more from the original. Until 2026-09-22 this said `image/%` alone, and
   * every video in the measured library (519) sat undescribed for it.
   *
   * Newest first, paged by keyset on the original's id: `afterParentFileId`
   * returns the page strictly older than that id. Ids are UUIDv7, so id order
   * is creation order, and a cursor on it is stable while the descriptions
   * the previous page enqueued are still being written (an OFFSET would slide
   * as rows leave the "undescribed" set).
   */
  async findUndescribedImagePreviews(
    userId: string,
    limit: number,
    afterParentFileId?: string,
  ): Promise<Array<{ previewId: string; parentFileId: string }>> {
    const rows: Array<{ preview_id: string; parent_file_id: string }> = await this.fileRepository
      .createQueryBuilder('preview')
      .innerJoin(
        FileEntity,
        'original',
        'original.id = preview.parentId AND original.userId = preview.userId',
      )
      .select('preview.id', 'preview_id')
      .addSelect('original.id', 'parent_file_id')
      .where('preview.userId = :userId', { userId })
      .andWhere('preview.variant = :previewVariant', { previewVariant: FileVariant.PREVIEW })
      .andWhere('original.variant = :originalVariant', { originalVariant: FileVariant.ORIGINAL })
      .andWhere('(original.contentType LIKE :imagePrefix OR original.contentType LIKE :videoPrefix)', {
        imagePrefix: 'image/%',
        videoPrefix: 'video/%',
      })
      .andWhere("(original.description IS NULL OR btrim(original.description) = '')")
      .andWhere(afterParentFileId ? 'original.id < :afterParentFileId' : 'TRUE', { afterParentFileId })
      .orderBy('original.id', 'DESC')
      .limit(Math.max(1, Math.min(limit, 2000)))
      .getRawMany();

    return rows.map((row) => ({ previewId: row.preview_id, parentFileId: row.parent_file_id }));
  }

  /**
   * How much of the user's photo library a subject search can actually see.
   *
   * A photo reaches the search index through its title, description, filename
   * and content type ({@link fileWeightedTexts}); of those, only the
   * description — written by the image-description pass — says what the
   * picture is OF. So "how many photos of rabbits" is really a question about
   * the described subset, and a count that does not say how big that subset
   * is invites the model to present a floor as a total. Measured 2026-09-16:
   * 5,393 of 22,870 originals described.
   *
   * Counts ORIGINALs only (previews and thumbnails are derived copies of the
   * same picture and are not indexed) and treats a blank description as
   * absent, the same predicate {@link findUndescribedImagePreviews} uses to
   * decide what is still owed a description.
   */
  async describedImageCoverage(context: UserServiceContext): Promise<{ images: number; described: number }> {
    const rows: Array<{ images: string; described: string }> = await this.fileRepository.query(
      `
        SELECT
          count(*) AS images,
          count(*) FILTER (WHERE description IS NOT NULL AND btrim(description) <> '') AS described
        FROM ci.files
        WHERE user_id = $1
          AND deleted_at IS NULL
          AND variant = $2
          AND content_type LIKE 'image/%'
      `,
      [context.userId, FileVariant.ORIGINAL],
    );

    return {
      images: Number(rows[0]?.images ?? 0),
      described: Number(rows[0]?.described ?? 0),
    };
  }

  /**
   * Every user who owns at least one image {@link findUndescribedImagePreviews}
   * would return a row for — an EXISTS check, not the rows themselves.
   *
   * Exists for {@link ImageDescriptionSweepCron}: cheap enough to run over
   * every user before the far more expensive per-user check (a live Ollama
   * round trip, via `ImageDescriptionPreferenceService.isEnabled`) that
   * decides whether the setting is actually on for them. A user with nothing
   * left to describe — or nothing that ever needed describing — never reaches
   * that second check.
   */
  async listUserIdsWithUndescribedImages(): Promise<string[]> {
    const rows: Array<{ user_id: string }> = await this.fileRepository
      .createQueryBuilder('original')
      .select('DISTINCT original.userId', 'user_id')
      .innerJoin(
        FileEntity,
        'preview',
        'preview.parentId = original.id AND preview.userId = original.userId AND preview.variant = :previewVariant',
        { previewVariant: FileVariant.PREVIEW },
      )
      .where('original.variant = :originalVariant', { originalVariant: FileVariant.ORIGINAL })
      .andWhere('(original.contentType LIKE :imagePrefix OR original.contentType LIKE :videoPrefix)', {
        imagePrefix: 'image/%',
        videoPrefix: 'video/%',
      })
      .andWhere("(original.description IS NULL OR btrim(original.description) = '')")
      .andWhere('original.userId IS NOT NULL')
      .getRawMany();

    return rows.map((row) => row.user_id);
  }
}
