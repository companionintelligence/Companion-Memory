import { createHash } from 'crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';

import { CreateMultipartUploadCommand, HeadBucketCommand, UploadPartCommand } from '@aws-sdk/client-s3';
import { NotFoundException } from '@nestjs/common';

import { SYSTEM_USER, type UserServiceContext } from '@ci/common/context';
import config from '@ci/configuration';

import { FileUploadedEvent } from '../../events';
import { FileVariant } from '../../types';
import { FileService } from '../FileService';

/**
 * Unit tests for the sha256-hash-based file dedup pipeline: the load-bearing
 * idempotency mechanism that stops a re-upload of the same bytes (a re-import,
 * a retried capture) from creating a second `ci.files` row and a second S3
 * object. Prior to this file the only exercise of `create` /
 * `uploadWithDedupInfo` / `getFileHash` / `findByHash` was through fakes that
 * hard-coded the outcome (BulkFilesRoutes.e2e.test.ts) or stubbed the whole
 * service out (Routes.e2e.test.ts) — neither can catch a bug in the real
 * hash-then-lookup-then-create sequence.
 *
 * The repository is an in-memory jest mock (same pattern as
 * SavedSearchService.test.ts); the S3 client is a private field on FileService
 * so it's swapped out post-construction rather than injected.
 */

const ownerCtx = { userId: 'owner-1' } as UserServiceContext;

function makeRepo() {
  return {
    create: jest.fn((row: Record<string, unknown>) => row),
    save: jest.fn(async (row: Record<string, unknown>) => ({
      ...row,
      createdAt: new Date('2026-08-18T00:00:00Z'),
      updatedAt: new Date('2026-08-18T00:00:00Z'),
    })),
    findOne: jest.fn(),
  };
}

function makeService(repo: ReturnType<typeof makeRepo>) {
  const eventService = { send: jest.fn() };
  const logger = {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  };
  const service = new FileService(repo as never, eventService as never, logger as never);

  // The S3 clients are constructed inline (`new S3Client(...)`) rather than
  // injected, so a real create() with a buffer would otherwise attempt a real
  // network PutObject. Swap the send method only — signFile's getSignedUrl
  // call is a pure SigV4 computation and needs no stub.
  (service as unknown as { s3: { send: jest.Mock } }).s3 = { send: jest.fn().mockResolvedValue({}) };

  return { service, repo, eventService, s3Send: (service as unknown as { s3: { send: jest.Mock } }).s3.send };
}

describe('FileService.getFileHash', () => {
  it('hashes a buffer with sha256', async () => {
    const { service } = makeService(makeRepo());

    const hash = await service.getFileHash({ buffer: Buffer.from('hello world') });

    expect(hash).toHaveLength(64);
    expect(hash).toBe(createHash('sha256').update(Buffer.from('hello world')).digest('hex'));
  });

  it('returns null when neither buffer nor path is provided', async () => {
    const { service } = makeService(makeRepo());

    await expect(service.getFileHash({})).resolves.toBeNull();
  });

  it('produces the same hash for identical bytes (the dedup precondition)', async () => {
    const { service } = makeService(makeRepo());

    const a = await service.getFileHash({ buffer: Buffer.from('same content') });
    const b = await service.getFileHash({ buffer: Buffer.from('same content') });

    expect(a).toEqual(b);
  });

  it('produces different hashes for different bytes', async () => {
    const { service } = makeService(makeRepo());

    const a = await service.getFileHash({ buffer: Buffer.from('content A') });
    const b = await service.getFileHash({ buffer: Buffer.from('content B') });

    expect(a).not.toEqual(b);
  });
});

describe('FileService.findByHash', () => {
  it('scopes the lookup to the calling user', async () => {
    const repo = makeRepo();
    const { service } = makeService(repo);

    await service.findByHash(ownerCtx, 'abc123');

    expect(repo.findOne).toHaveBeenCalledWith({ where: { hash: 'abc123', userId: 'owner-1' } });
  });

  it('returns null when nothing matches', async () => {
    const repo = makeRepo();
    repo.findOne.mockResolvedValue(null);
    const { service } = makeService(repo);

    await expect(service.findByHash(ownerCtx, 'missing')).resolves.toBeNull();
  });
});

describe('FileService.create — hash dedup', () => {
  it('returns the existing row and never touches S3 or repo.save when the hash already exists', async () => {
    const repo = makeRepo();
    const existing = {
      id: 'existing-id',
      userId: 'owner-1',
      hash: 'dupe-hash',
      bucket: null,
      key: null,
      externalId: 'ext-1',
    };
    repo.findOne.mockResolvedValue(existing);
    const { service, s3Send } = makeService(repo);

    const result = await service.create(ownerCtx, { buffer: Buffer.from('duplicate bytes') });

    expect(result.id).toBe('existing-id');
    expect(repo.save).not.toHaveBeenCalled();
    expect(s3Send).not.toHaveBeenCalled();
  });

  it('creates a new row and uploads to S3 when the hash has no match', async () => {
    const repo = makeRepo();
    repo.findOne.mockResolvedValue(null);
    const { service, s3Send } = makeService(repo);

    const result = await service.create(ownerCtx, {
      buffer: Buffer.from('brand new bytes'),
      filename: 'note.txt',
      contentType: 'text/plain',
    });

    expect(repo.save).toHaveBeenCalledTimes(1);
    const savedRow = repo.save.mock.calls[0][0] as Record<string, unknown>;
    expect(savedRow.userId).toBe('owner-1');
    expect(savedRow.hash).toEqual(createHash('sha256').update(Buffer.from('brand new bytes')).digest('hex'));
    expect(s3Send).toHaveBeenCalledTimes(1);
    expect(result.id).toBe(savedRow.id);
  });

  it('does NOT dedup a PREVIEW variant against another parent’s identical preview', async () => {
    // Two videos that are re-uploads of the same footage render byte-identical
    // 300px frames. Deduping the second preview onto the first left the second
    // parent with no PREVIEW row at all — the explorer then drew nothing (or
    // the raw .mp4) for it. A derived variant belongs to its parent; identical
    // bytes across parents are two rows.
    const repo = makeRepo();
    repo.findOne.mockResolvedValue({ id: 'other-parents-preview', userId: 'owner-1', hash: 'same-frame' });
    const { service, s3Send } = makeService(repo);

    const result = await service.create(ownerCtx, {
      buffer: Buffer.from('identical preview bytes'),
      contentType: 'image/jpeg',
      variant: FileVariant.PREVIEW,
      parentId: 'parent-2',
    });

    expect(repo.findOne).not.toHaveBeenCalled();
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(s3Send).toHaveBeenCalledTimes(1);
    expect(result.id).not.toBe('other-parents-preview');
    expect((repo.save.mock.calls[0][0] as Record<string, unknown>).parentId).toBe('parent-2');
  });

  it('dedups by externalId before ever computing a hash', async () => {
    const repo = makeRepo();
    const existing = {
      id: 'existing-external',
      userId: 'owner-1',
      externalId: 'ext-42',
      bucket: null,
      key: null,
    };
    repo.findOne.mockResolvedValue(existing);
    const { service, s3Send } = makeService(repo);

    const result = await service.create(ownerCtx, {
      externalId: 'ext-42',
      buffer: Buffer.from('irrelevant'),
    });

    expect(result.id).toBe('existing-external');
    expect(repo.save).not.toHaveBeenCalled();
    expect(s3Send).not.toHaveBeenCalled();
  });
});

// An upload's direct eventId pinned the file to any existing event, another account's included.
describe("FileService.create — a direct eventId must be one of the caller's own events", () => {
  const EVENT_ID = '0190f1e2-3c4d-7e5f-8a9b-0c1d2e3f4a5b';

  function withEvents(owned: boolean) {
    const repo = {
      ...makeRepo(),
      manager: { query: jest.fn().mockResolvedValue(owned ? [{ '?column?': 1 }] : []) },
    };
    repo.findOne.mockResolvedValue(null);
    const { service, s3Send } = makeService(repo);

    return { service, repo, s3Send };
  }

  it("stores the link to an event of the caller's, after asking ci.events for that owner", async () => {
    const { service, repo } = withEvents(true);

    await service.create(ownerCtx, { buffer: Buffer.from('bytes'), filename: 'a.png', eventId: EVENT_ID });

    expect(repo.manager.query).toHaveBeenCalledWith(expect.stringContaining('FROM ci.events'), [
      EVENT_ID,
      'owner-1',
    ]);
    expect((repo.save.mock.calls[0][0] as Record<string, unknown>).eventId).toBe(EVENT_ID);
  });

  it("refuses another account's event, or one that does not exist, and stores nothing", async () => {
    const { service, repo, s3Send } = withEvents(false);

    await expect(
      service.create(ownerCtx, { buffer: Buffer.from('bytes'), eventId: EVENT_ID }),
    ).rejects.toThrow('eventId names no event of yours');
    expect(repo.save).not.toHaveBeenCalled();
    expect(s3Send).not.toHaveBeenCalled();
  });

  it('refuses a value that is not an event id with a 400, not a database error', async () => {
    const { service, repo } = withEvents(true);

    await expect(
      service.create(ownerCtx, { buffer: Buffer.from('bytes'), eventId: 'not-a-uuid' }),
    ).rejects.toThrow('eventId must be an event id');
    expect(repo.manager.query).not.toHaveBeenCalled();
  });
});

describe('FileService.create — a write a unique index refuses', () => {
  // At most one live PLAYBACK per original (files_one_playback_per_parent_uniq).
  // The bytes are PUT before the row, so a refused insert strands them unless
  // create() removes them — and a 23505 proves no row names that key.
  it('deletes the object it just put, then rethrows the violation', async () => {
    const repo = makeRepo();
    const violation = Object.assign(new Error('duplicate key value'), { code: '23505' });
    repo.save.mockRejectedValueOnce(violation);
    const { service, s3Send } = makeService(repo);

    await expect(
      service.create(ownerCtx, {
        buffer: Buffer.from('a rendition'),
        contentType: 'video/mp4',
        variant: FileVariant.PLAYBACK,
        parentId: 'parent-1',
      }),
    ).rejects.toBe(violation);

    const key = (repo.create.mock.results[0].value as { key: string }).key;

    expect(s3Send).toHaveBeenCalledTimes(2);
    expect(s3Send.mock.calls[1][0].input).toMatchObject({ Delete: { Objects: [{ Key: key }] } });
  });

  // Any other failure may have committed the row after all (a connection lost
  // mid-commit); deleting its bytes then would leave a row naming nothing.
  it('keeps the object when the save failed for any other reason', async () => {
    const repo = makeRepo();
    repo.save.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    const { service, s3Send } = makeService(repo);

    await expect(
      service.create(ownerCtx, {
        buffer: Buffer.from('a rendition'),
        contentType: 'video/mp4',
        variant: FileVariant.PLAYBACK,
        parentId: 'parent-1',
      }),
    ).rejects.toThrow('Connection terminated unexpectedly');
    expect(s3Send).toHaveBeenCalledTimes(1);
  });
});

describe('FileService.findVariantsOfKindsByParentIds', () => {
  it('fetches every kind in one query, each aligned with the parent ids and owner-scoped', async () => {
    const repo = makeRepo() as ReturnType<typeof makeRepo> & { find: jest.Mock };
    repo.find = jest.fn().mockResolvedValue([
      // The planner's order, not the caller's.
      { id: 'play-b', parentId: 'b', variant: FileVariant.PLAYBACK, bucket: null, key: null },
      { id: 'prev-a', parentId: 'a', variant: FileVariant.PREVIEW, bucket: null, key: null },
      { id: 'prev-b', parentId: 'b', variant: FileVariant.PREVIEW, bucket: null, key: null },
    ]);
    const { service } = makeService(repo);

    const byKind = await service.findVariantsOfKindsByParentIds(
      ownerCtx,
      ['a', 'b', 'c'],
      [FileVariant.PREVIEW, FileVariant.PLAYBACK],
    );

    expect(repo.find).toHaveBeenCalledTimes(1);
    expect(repo.find.mock.calls[0][0].where).toMatchObject({ userId: 'owner-1' });
    expect(byKind[FileVariant.PREVIEW].map((file) => file?.id ?? null)).toEqual(['prev-a', 'prev-b', null]);
    expect(byKind[FileVariant.PLAYBACK].map((file) => file?.id ?? null)).toEqual([null, 'play-b', null]);
  });

  it('asks nothing for an empty page', async () => {
    const repo = makeRepo() as ReturnType<typeof makeRepo> & { find: jest.Mock };
    repo.find = jest.fn();
    const { service } = makeService(repo);

    await expect(
      service.findVariantsOfKindsByParentIds(ownerCtx, [], [FileVariant.PREVIEW, FileVariant.PLAYBACK]),
    ).resolves.toEqual({ [FileVariant.PREVIEW]: [], [FileVariant.PLAYBACK]: [] });
    expect(repo.find).not.toHaveBeenCalled();
  });

  it('keeps the single-kind lookup’s shape', async () => {
    const repo = makeRepo() as ReturnType<typeof makeRepo> & { find: jest.Mock };
    repo.find = jest
      .fn()
      .mockResolvedValue([
        { id: 'prev-b', parentId: 'b', variant: FileVariant.PREVIEW, bucket: null, key: null },
      ]);
    const { service } = makeService(repo);

    const previews = await service.findVariantsByParentIds(ownerCtx, ['a', 'b'], FileVariant.PREVIEW);

    expect(previews.map((file) => file?.id ?? null)).toEqual([null, 'prev-b']);
  });
});

describe('FileService.uploadWithDedupInfo', () => {
  it('reports deduped:true and skips create() when the hash already exists', async () => {
    const repo = makeRepo();
    const existing = { id: 'existing-id', userId: 'owner-1', hash: 'dupe-hash', bucket: null, key: null };
    repo.findOne.mockResolvedValue(existing);
    const { service, eventService, s3Send } = makeService(repo);

    const result = await service.uploadWithDedupInfo(ownerCtx, {
      buffer: Buffer.from('duplicate bytes'),
      filename: 'dup.txt',
    });

    expect(result).toEqual({ file: expect.objectContaining({ id: 'existing-id' }), deduped: true });
    expect(repo.save).not.toHaveBeenCalled();
    expect(s3Send).not.toHaveBeenCalled();
    // Not a thing capture, so the dedup hit is silent — no event fan-out
    // for content the pipeline has already processed once.
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('still notifies on a dedup hit when thingCapture is set', async () => {
    const repo = makeRepo();
    const existing = { id: 'existing-id', userId: 'owner-1', hash: 'dupe-hash', bucket: null, key: null };
    repo.findOne.mockResolvedValue(existing);
    const { service, eventService } = makeService(repo);

    await service.uploadWithDedupInfo(ownerCtx, {
      buffer: Buffer.from('duplicate bytes'),
      filename: 'dup.txt',
      thingCapture: true,
    });

    expect(eventService.send).toHaveBeenCalledWith(FileUploadedEvent, {
      fileId: 'existing-id',
      userId: 'owner-1',
      thingCapture: true,
      skipDescription: false,
      model: undefined,
    });
  });

  it('still notifies on a dedup hit when memoryCapture is set, carrying the flag', async () => {
    const repo = makeRepo();
    const existing = { id: 'existing-id', userId: 'owner-1', hash: 'dupe-hash', bucket: null, key: null };
    repo.findOne.mockResolvedValue(existing);
    const { service, eventService } = makeService(repo);

    await service.uploadWithDedupInfo(ownerCtx, {
      buffer: Buffer.from('duplicate bytes'),
      filename: 'dup.jpg',
      memoryCapture: true,
      capturedAt: new Date('2026-10-14T22:46:00Z'),
    });

    expect(eventService.send).toHaveBeenCalledWith(FileUploadedEvent, {
      fileId: 'existing-id',
      userId: 'owner-1',
      thingCapture: false,
      skipDescription: false,
      model: undefined,
      memoryCapture: true,
      capturedAt: '2026-10-14T22:46:00.000Z',
    });
  });

  it('creates a new ORIGINAL file and fires FileUploadedEvent with deduped:false semantics when there is no match', async () => {
    const repo = makeRepo();
    repo.findOne.mockResolvedValue(null);
    const { service, eventService } = makeService(repo);

    const result = await service.uploadWithDedupInfo(ownerCtx, {
      buffer: Buffer.from('brand new bytes'),
      filename: 'new.txt',
      thingCapture: false,
      skipDescription: true,
    });

    expect(result.deduped).toBe(false);
    const savedRow = repo.save.mock.calls[0][0] as Record<string, unknown>;
    expect(savedRow.variant).toBe(FileVariant.ORIGINAL);
    expect(eventService.send).toHaveBeenCalledWith(FileUploadedEvent, {
      fileId: result.file.id,
      userId: 'owner-1',
      thingCapture: false,
      skipDescription: true,
      model: undefined,
    });
  });
});

describe('FileService.describedImageCoverage', () => {
  it('counts original images and how many carry a non-blank description, for the one user', async () => {
    const repo = makeRepo() as ReturnType<typeof makeRepo> & { query: jest.Mock };
    repo.query = jest.fn().mockResolvedValue([{ images: '22870', described: '5393' }]);
    const { service } = makeService(repo);

    const coverage = await service.describedImageCoverage(ownerCtx);

    expect(coverage).toEqual({ images: 22_870, described: 5_393 });

    const [sql, params] = repo.query.mock.calls[0];

    // ORIGINALs only — previews and thumbnails are derived copies of the same
    // picture — and a blank description is "not described", the same predicate
    // the description sweep uses to decide what is still owed one.
    expect(params).toEqual(['owner-1', 'ORIGINAL']);
    expect(sql).toContain("content_type LIKE 'image/%'");
    expect(sql).toContain('deleted_at IS NULL');
    expect(sql).toContain("btrim(description) <> ''");
  });

  it('a user with no images is zero of zero, not NaN', async () => {
    const repo = makeRepo() as ReturnType<typeof makeRepo> & { query: jest.Mock };
    repo.query = jest.fn().mockResolvedValue([{ images: '0', described: '0' }]);

    expect(await makeService(repo).service.describedImageCoverage(ownerCtx)).toEqual({
      images: 0,
      described: 0,
    });
  });
});

describe('FileService by-key readers — getFileContent / getFileStream', () => {
  // Keys are minted UUIDs (`uuidv4()` in create); the column is `uuid`.
  const OWNED_KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const stranger = { userId: 'someone-else' } as UserServiceContext;
  const system = { userId: SYSTEM_USER } as unknown as UserServiceContext;

  function makeReadable(bytes: string) {
    return {
      transformToByteArray: async () => new TextEncoder().encode(bytes),
      [Symbol.asyncIterator]: async function* () {
        yield new TextEncoder().encode(bytes);
      },
    };
  }

  it('serves the bytes to the account that owns the row pointing at the key', async () => {
    const repo = makeRepo();
    repo.findOne.mockResolvedValue({ id: 'file-1' });
    const { service, s3Send } = makeService(repo);
    s3Send.mockResolvedValue({ Body: makeReadable('hello') });

    const bytes = await service.getFileContent(ownerCtx, OWNED_KEY);

    expect(Buffer.from(bytes).toString('utf8')).toBe('hello');
    // The lookup is by (key, owner) — and includes soft-deleted rows, because a
    // deleted row still names its owner and export reads deleted files too.
    expect(repo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: OWNED_KEY, userId: 'owner-1' }, withDeleted: true }),
    );
  });

  it('refuses another account, before the object store is ever asked', async () => {
    const repo = makeRepo();
    repo.findOne.mockResolvedValue(null);
    const { service, s3Send } = makeService(repo);

    await expect(service.getFileContent(stranger, OWNED_KEY)).rejects.toThrow(NotFoundException);
    await expect(service.getFileStream(stranger, OWNED_KEY)).rejects.toThrow(NotFoundException);
    expect(s3Send).not.toHaveBeenCalled();
  });

  it('refuses a key that is not even UUID-shaped without touching the database', async () => {
    const repo = makeRepo();
    const { service, s3Send } = makeService(repo);

    await expect(service.getFileStream(ownerCtx, 'user-1/f1')).rejects.toThrow(NotFoundException);
    expect(repo.findOne).not.toHaveBeenCalled();
    expect(s3Send).not.toHaveBeenCalled();
  });

  it('exempts the system principal, like every other scoped lookup in this service', async () => {
    const repo = makeRepo();
    const { service, s3Send } = makeService(repo);
    s3Send.mockResolvedValue({ Body: makeReadable('x') });

    const stream = await service.getFileStream(system, OWNED_KEY);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }

    expect(Buffer.concat(chunks).toString('utf8')).toBe('x');
    expect(repo.findOne).not.toHaveBeenCalled();
  });
});

describe('FileService signed links — what the browser is told to do with the bytes', () => {
  const KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  async function signedQuery(row: { contentType: string; filename?: string | null }) {
    const repo = makeRepo();
    repo.findOne.mockResolvedValue({
      id: 'file-1',
      userId: 'owner-1',
      bucket: 'ci',
      key: KEY,
      filename: null,
      ...row,
    });
    const { service } = makeService(repo);

    const signed = await service.findById(ownerCtx, 'file-1');

    expect(signed?.url).toMatch(new RegExp(`^/[^?]*${KEY}\\?`));

    return new URLSearchParams(signed!.url!.split('?')[1]);
  }

  it('downloads a stored HTML file instead of rendering it on the app origin', async () => {
    const query = await signedQuery({ contentType: 'text/html', filename: 'invoice.html' });

    expect(query.get('response-content-type')).toBe('application/octet-stream');
    expect(query.get('response-content-disposition')).toBe(
      `attachment; filename="invoice.html"; filename*=UTF-8''invoice.html`,
    );
  });

  it('downloads an SVG but keeps its type, so an <img> of it still draws', async () => {
    const query = await signedQuery({ contentType: 'image/svg+xml', filename: 'logo.svg' });

    expect(query.get('response-content-type')).toBe('image/svg+xml');
    expect(query.get('response-content-disposition')).toMatch(/^attachment;/);
  });

  it('still opens photos, video and PDFs inline', async () => {
    for (const contentType of ['image/jpeg', 'video/mp4', 'audio/mpeg', 'application/pdf']) {
      const query = await signedQuery({ contentType, filename: 'x' });

      expect(query.get('response-content-type')).toBe(contentType);
      expect(query.has('response-content-disposition')).toBe(false);
    }
  });

  it('signs a PDF with the bare type the gateway matches on to skip its sandbox', async () => {
    const repo = makeRepo();
    repo.findOne.mockResolvedValue({
      id: 'f',
      userId: 'owner-1',
      bucket: 'ci',
      key: KEY,
      contentType: 'application/pdf',
    });
    const { service } = makeService(repo);

    const signed = await service.findById(ownerCtx, 'f');

    // infrastructure/gateway/nginx.conf, the /static/ location for signed links, matches this exact text.
    expect(signed?.url).toMatch(/[?&]response-content-type=application%2Fpdf(&|$)/);
  });
});

describe('FileService.resignLinks — a fresh link for one that expired', () => {
  const KEY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const row = {
    id: 'file-1',
    userId: 'owner-1',
    bucket: 'ci',
    key: KEY,
    contentType: 'image/jpeg',
    filename: null,
  };

  function serviceWith(rows: Array<Record<string, unknown>>) {
    const repo = { ...makeRepo(), find: jest.fn().mockResolvedValue(rows) };
    const { service } = makeService(repo);

    return { service, repo };
  }

  it('re-signs the same object, whatever form the app holds the old link in', async () => {
    const { service, repo } = serviceWith([row]);
    const old = `/ci/${KEY}?X-Amz-Expires=300&X-Amz-Signature=old`;

    const fresh = await service.resignLinks(ownerCtx, [
      `https://memory.example/static${old}`,
      `/static${old}`,
      old,
    ]);

    for (const link of fresh) {
      expect(link).toMatch(new RegExp(`^/ci/${KEY}\\?`));
      expect(link).toContain('X-Amz-Signature=');
      expect(link).not.toContain('X-Amz-Signature=old');
    }

    // One lookup, scoped to the caller's own rows.
    expect(repo.find).toHaveBeenCalledTimes(1);
    expect(repo.find.mock.calls[0][0].where.userId).toBe('owner-1');
  });

  it('answers null for a link to someone else’s file, or to nothing of ours', async () => {
    // The repository only returns the caller's rows; OTHER is not among them.
    const { service } = serviceWith([row]);

    const fresh = await service.resignLinks(ownerCtx, [
      `/static/ci/${OTHER}?X-Amz-Signature=x`,
      'https://elsewhere.example/picture.jpg',
      `/static/ci/not-a-uuid?X-Amz-Signature=x`,
      `/static/ci/${KEY}/extra?X-Amz-Signature=x`,
      `/static/ci/${KEY}?X-Amz-Signature=x`,
    ]);

    expect(fresh.slice(0, 4)).toEqual([null, null, null, null]);
    expect(fresh[4]).toMatch(new RegExp(`^/ci/${KEY}\\?`));
  });

  it('does not query at all when no link could name a file', async () => {
    const { service, repo } = serviceWith([]);

    await expect(service.resignLinks(ownerCtx, ['https://elsewhere.example/a.jpg', ''])).resolves.toEqual([
      null,
      null,
    ]);
    expect(repo.find).not.toHaveBeenCalled();
  });

  it('returns null for a link with malformed path encoding', async () => {
    const { service, repo } = serviceWith([row]);

    await expect(service.resignLinks(ownerCtx, ['/static/ci/%E0%A4%A'])).resolves.toEqual([null]);
    expect(repo.find).not.toHaveBeenCalled();
  });

  it('a row in another bucket is not the object the link named', async () => {
    const { service } = serviceWith([{ ...row, bucket: 'other-bucket' }]);

    await expect(service.resignLinks(ownerCtx, [`/static/ci/${KEY}?X-Amz-Signature=x`])).resolves.toEqual([
      null,
    ]);
  });
});

describe('FileService.openObjectWriter writes an object a piece at a time', () => {
  const MiB = 1024 * 1024;
  const ctx = { userId: SYSTEM_USER } as unknown as UserServiceContext;

  /** The commands the writer sent, by name, with their input. */
  function storeAnswering(s3Send: jest.Mock) {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];

    s3Send.mockImplementation(
      async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: command.constructor.name, input: command.input });

        if (command instanceof CreateMultipartUploadCommand) {
          return { UploadId: 'upload-1' };
        }

        if (command instanceof UploadPartCommand) {
          return { ETag: `"etag-${String(command.input.PartNumber)}"` };
        }

        return {};
      },
    );

    return sent;
  }

  const bodySize = (input: Record<string, unknown>) => (input.Body as Buffer).length;

  describe('camera originals larger than one PUT', () => {
    const singlePutLimit = 5 * 1024 * MiB;
    const video = { path: 'synthetic.mov', size: singlePutLimit + 1, contentType: 'video/quicktime' };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    function largeSource(pieces: number) {
      const harness = makeService(makeRepo());
      jest.spyOn(harness.service, 'getFileHash').mockResolvedValue('synthetic-hash');
      // Reuse a single part so the full logical transfer costs only 5 MiB.
      const repeated = Buffer.alloc(5 * MiB);
      const stream = Readable.from([...Array<Buffer>(pieces).fill(repeated), Buffer.from('!')]);
      jest.spyOn(fs, 'createReadStream').mockReturnValueOnce(stream as fs.ReadStream);

      return harness;
    }

    it('keeps the MIME type, sends the short tail and completes before saving', async () => {
      const { service, s3Send, repo } = largeSource(1024);
      const sent = storeAnswering(s3Send);
      await service.create(ownerCtx, video);
      expect(sent[0].name).toBe('CreateMultipartUploadCommand');
      expect(sent[0].input.ContentType).toBe(video.contentType);
      expect(sent.filter((c) => c.name === 'UploadPartCommand')).toHaveLength(1025);
      expect(bodySize(sent[1025].input)).toBe(1);
      expect(sent[1026].name).toBe('CompleteMultipartUploadCommand');
      expect(s3Send.mock.invocationCallOrder[1026]).toBeLessThan(repo.save.mock.invocationCallOrder[0]);
      expect(repo.save).toHaveBeenCalledWith(
        expect.objectContaining({ size: video.size, key: sent[0].input.Key }),
      );
    });

    it('aborts truncated input without saving a phantom file', async () => {
      const { service, s3Send, repo } = largeSource(1);
      const sent = storeAnswering(s3Send);
      await expect(service.create(ownerCtx, video)).rejects.toThrow('ended early');
      expect(sent.map((c) => c.name)).toEqual([
        'CreateMultipartUploadCommand',
        'UploadPartCommand',
        'AbortMultipartUploadCommand',
      ]);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('refuses to finish when the stream outgrows the size captured at staging', async () => {
      const { service, s3Send, repo } = largeSource(1024);
      const sent = storeAnswering(s3Send);
      await expect(service.create(ownerCtx, { ...video, size: singlePutLimit })).rejects.toThrow('grew');
      expect(sent.at(-1)?.name).toBe('AbortMultipartUploadCommand');
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('aborts on a rejected part and propagates the cause', async () => {
      const { service, s3Send, repo } = largeSource(1);
      s3Send.mockResolvedValueOnce({ UploadId: 'id' }).mockRejectedValueOnce(new Error('store down'));
      await expect(service.create(ownerCtx, video)).rejects.toThrow('store down');
      expect(s3Send.mock.calls[2][0].constructor.name).toBe('AbortMultipartUploadCommand');
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('rejects impossible sizes before starting an upload', async () => {
      const { service, s3Send, repo } = makeService(makeRepo());
      jest.spyOn(service, 'getFileHash').mockResolvedValue('synthetic-hash');
      await expect(service.create(ownerCtx, { ...video, size: 10_000 * 64 * MiB + 1 })).rejects.toThrow(
        'exceeds',
      );
      expect(s3Send).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });
  });

  it('stores an object smaller than one part with a single PutObject', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');

    await writer.write(Buffer.from('hello '));
    await writer.write(Buffer.from('world'));
    await writer.finish();

    expect(sent.map((command) => command.name)).toEqual(['PutObjectCommand']);
    expect((sent[0].input.Body as Buffer).toString('utf8')).toBe('hello world');
  });

  it('hands a lone piece to the store as it is, without a copy', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');
    const piece = Buffer.from('one chunk');

    await writer.write(piece);
    await writer.finish();

    expect(sent[0].input.Body).toBe(piece);
  });

  it('stores an empty object', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');

    await writer.write(Buffer.alloc(0));
    await writer.finish();

    expect(sent.map((command) => command.name)).toEqual(['PutObjectCommand']);
    expect(bodySize(sent[0].input)).toBe(0);
  });

  it('sends a larger object in parts as it fills them, holding no more than one', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1', 10 * MiB);

    await writer.write(Buffer.alloc(3 * MiB, 1));
    expect(sent).toHaveLength(0);

    // Past the 5 MiB minimum: the first part goes out before the next piece.
    await writer.write(Buffer.alloc(3 * MiB, 2));
    expect(sent.map((command) => command.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
    ]);

    await writer.write(Buffer.alloc(3 * MiB, 3));
    await writer.write(Buffer.alloc(1 * MiB, 4));
    await writer.finish();

    expect(sent.map((command) => command.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'UploadPartCommand',
      'CompleteMultipartUploadCommand',
    ]);
    expect(
      sent.filter((command) => command.name === 'UploadPartCommand').map((c) => bodySize(c.input)),
    ).toEqual([6 * MiB, 4 * MiB]);
    expect(sent[3].input).toEqual({
      Bucket: 'bucket',
      Key: 'key-1',
      UploadId: 'upload-1',
      MultipartUpload: {
        Parts: [
          { ETag: '"etag-1"', PartNumber: 1 },
          { ETag: '"etag-2"', PartNumber: 2 },
        ],
      },
    });
  });

  it('aborts an upload it has started, so none of its parts stay in the store', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');

    await writer.write(Buffer.alloc(6 * MiB));
    await writer.abort();
    await writer.abort();

    expect(sent.map((command) => command.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'AbortMultipartUploadCommand',
    ]);
    expect(sent[2].input).toEqual({ Bucket: 'bucket', Key: 'key-1', UploadId: 'upload-1' });
  });

  it('has nothing to abort before the first part and stores nothing', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');

    await writer.write(Buffer.from('partial'));
    await writer.abort();

    expect(sent).toHaveLength(0);
  });

  it('refuses a second finish, which would store an empty object over the first', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');

    await writer.write(Buffer.alloc(6 * MiB));
    await writer.finish();

    await expect(writer.finish()).rejects.toThrow('is closed');
    await expect(writer.write(Buffer.from('more'))).rejects.toThrow('is closed');
    expect(sent.map((command) => command.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'CompleteMultipartUploadCommand',
    ]);
  });

  it('closes after a part fails to go out, so a finish cannot store the object without it', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');

    await writer.write(Buffer.alloc(6 * MiB, 1));
    await writer.write(Buffer.alloc(3 * MiB, 2));
    // The second part: its 6 MiB are dropped from memory before the request.
    s3Send.mockRejectedValueOnce(new Error('store down'));
    await expect(writer.write(Buffer.alloc(3 * MiB, 3))).rejects.toThrow('store down');

    await expect(writer.finish()).rejects.toThrow('is closed');
    await expect(writer.write(Buffer.alloc(1))).rejects.toThrow('is closed');
    await writer.abort();

    expect(sent.map((command) => command.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'AbortMultipartUploadCommand',
    ]);
  });

  it('aborts an upload whose finish failed', async () => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1');

    await writer.write(Buffer.alloc(6 * MiB));
    s3Send.mockRejectedValueOnce(new Error('store down'));

    await expect(writer.finish()).rejects.toThrow('store down');
    await writer.abort();

    expect(sent.map((command) => command.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
      'AbortMultipartUploadCommand',
    ]);
  });

  it.each([
    ['a 100 GiB object', 100 * 1024 * MiB, Math.ceil((100 * 1024 * MiB) / 10_000)],
    ['a 10 TiB object, capped at 64 MiB', 10 * 1024 * 1024 * MiB, 64 * MiB],
  ])('sizes the parts of %s to stay within the part count', async (_, expected, partBytes) => {
    const { service, s3Send } = makeService(makeRepo());
    const sent = storeAnswering(s3Send);
    const writer = service.openObjectWriter(ctx, 'bucket', 'key-1', expected);

    await writer.write(Buffer.alloc(partBytes - 1));
    expect(sent).toHaveLength(0);

    await writer.write(Buffer.alloc(1));
    expect(sent.map((command) => command.name)).toEqual([
      'CreateMultipartUploadCommand',
      'UploadPartCommand',
    ]);

    await writer.abort();
  });
});

describe('FileService.checkStorage — whether photos and attachments can be stored right now', () => {
  it('asks the object store about the configured bucket, under a deadline of its own', async () => {
    const { service, s3Send } = makeService(makeRepo());

    await service.checkStorage();

    expect(s3Send).toHaveBeenCalledTimes(1);

    const [command, options] = s3Send.mock.calls[0];

    expect(command).toBeInstanceOf(HeadBucketCommand);
    expect(command.input).toEqual({ Bucket: config.staticfiles.bucket });
    // A store that accepts the connection and goes quiet must not hold the status page.
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('lets a store that cannot be reached fail the check', async () => {
    const { service, s3Send } = makeService(makeRepo());
    s3Send.mockRejectedValue(new Error('connect ECONNREFUSED'));

    await expect(service.checkStorage()).rejects.toThrow('connect ECONNREFUSED');
  });
});
