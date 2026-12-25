import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import type { RequestContext } from '@ci/common/context';
import config from '@ci/configuration';

import { ImportUploadsController } from '../ImportUploadsController';

/**
 * Intake behaviour worth pinning down:
 *  - the file sits at its FINAL `<uploadsDir>/<dropId>/` path before the
 *    registry hears about it, so the registry never advertises bytes that are
 *    not there;
 *  - the incoming copy is gone on BOTH paths — renamed away on success,
 *    unlinked on failure. An aborted upload that leaves its incoming file
 *    fills the disk, and these files are multi-GB;
 *  - a `../`-bearing client filename cannot escape the upload's own
 *    directory: `originalname` is attacker-controlled text landing on a real
 *    filesystem.
 */

const ctx = { userId: 'user-1' } as RequestContext;

let uploadsDir: string;
let previousUploadsDir: string;

beforeEach(() => {
  uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-uploads-ctl-'));
  previousUploadsDir = config.import.uploadsDir;
  (config.import as { uploadsDir: string }).uploadsDir = uploadsDir;
  fs.mkdirSync(path.join(uploadsDir, 'incoming'), { recursive: true });
});

afterEach(() => {
  (config.import as { uploadsDir: string }).uploadsDir = previousUploadsDir;
});

function incomingUpload(name: string, contents = 'zip bytes'): Express.Multer.File {
  const filePath = path.join(uploadsDir, 'incoming', `${Math.random().toString(36).slice(2)}`);

  fs.writeFileSync(filePath, contents);

  return {
    originalname: name,
    mimetype: 'application/zip',
    size: Buffer.byteLength(contents),
    path: filePath,
  } as Express.Multer.File;
}

function makeController() {
  const order: string[] = [];

  const registerUpload = jest.fn(
    async (_ctx: unknown, input: { dropId: string; sourcePath: string; sizeBytes?: number | null }) => {
      // The ordering contract, checked at the only moment it can be: the
      // staged file must already sit at its final path when the registry
      // first hears about it.
      order.push(fs.existsSync(input.sourcePath) ? `register:present` : `register:MISSING`);

      return {
        dropId: input.dropId,
        originalFilename: 'export.zip',
        sizeBytes: input.sizeBytes ?? null,
        status: 'staged',
        expiresAt: new Date('2026-08-15T00:00:00Z'),
      };
    },
  );

  const sources = {
    registerUpload,
    findByDropId: jest.fn(
      async (_ctx: unknown, dropId: string) =>
        registerUpload.mock.calls
          .map(([, input]) => input)
          .filter((input) => input.dropId === dropId)
          .map((input) => ({ kind: 'file', ...input, status: 'staged' }))[0] ?? null,
    ),
    extendUpload: jest.fn(async (_ctx: unknown, dropId: string, addedBytes: number) => ({
      dropId,
      originalFilename: 'extended',
      sizeBytes: addedBytes as number | null,
      status: 'staged',
      expiresAt: new Date('2026-08-16T00:00:00Z'),
    })),
    listStagedUploads: jest.fn(async () => []),
    releaseUpload: jest.fn(async () => true),
  };

  return { controller: new ImportUploadsController(sources as never), sources, order };
}

describe('ImportUploadsController.upload', () => {
  it('stages the file at its final path before registering it', async () => {
    const { controller, order } = makeController();
    const file = incomingUpload('export.zip');

    const staged = await controller.upload(ctx, [file]);

    expect(staged).toHaveLength(1);
    expect(staged[0].status).toBe('staged');
    expect(order).toEqual(['register:present']);
    // The incoming copy was renamed away, not left behind.
    expect(fs.existsSync(file.path)).toBe(false);
    // And the staged copy lives under <uploadsDir>/<dropId>/.
    expect(fs.readdirSync(uploadsDir).filter((name) => name !== 'incoming')).toHaveLength(1);
  });

  it('contains a traversal-bearing filename inside the upload directory', async () => {
    const { controller, sources } = makeController();
    const file = incomingUpload('../../etc/passwd');

    await controller.upload(ctx, [file]);

    const sourcePath = sources.registerUpload.mock.calls[0][1].sourcePath as string;

    // Sanitized into the drop dir — never resolved upward out of it.
    expect(path.relative(uploadsDir, sourcePath).startsWith('..')).toBe(false);
    expect(sourcePath).not.toContain('..');
    expect(fs.existsSync(path.resolve(uploadsDir, '../etc/passwd'))).toBe(false);
  });

  it('stages the remaining files when one registration fails, and unlinks the failed incoming copy', async () => {
    const { controller, sources } = makeController();

    sources.registerUpload.mockRejectedValueOnce(new Error('registry down'));

    const failed = incomingUpload('a.zip');
    const survivor = incomingUpload('b.zip');

    await expect(controller.upload(ctx, [failed, survivor])).rejects.toThrow('registry down');

    // Both incoming copies are gone: a.zip was renamed before its registration
    // failed (the orphan sweep owns that stranded drop dir), b.zip never staged
    // and its incoming copy was unlinked by the finally.
    expect(fs.existsSync(failed.path)).toBe(false);
    expect(fs.existsSync(survivor.path)).toBe(false);
  });

  it('stages a folder as one directory drop when relative paths are sent', async () => {
    const { controller, sources } = makeController();
    const conversations = incomingUpload('conversations.json', '{"mapping":{}}');
    const html = incomingUpload('chat.html', '<html></html>');

    const staged = await controller.upload(ctx, [conversations, html], {
      paths: ['chatgpt-export/conversations.json', 'chatgpt-export/chat.html'],
    });

    expect(staged).toHaveLength(1);
    expect(sources.registerUpload).toHaveBeenCalledTimes(1);
    expect(sources.registerUpload.mock.calls[0][1]).toMatchObject({
      kind: 'directory',
      originalFilename: 'chatgpt-export',
    });

    const sourcePath = sources.registerUpload.mock.calls[0][1].sourcePath as string;

    expect(fs.statSync(sourcePath).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(sourcePath, 'conversations.json'), 'utf8')).toBe('{"mapping":{}}');
    expect(fs.readFileSync(path.join(sourcePath, 'chat.html'), 'utf8')).toBe('<html></html>');
  });

  it('keeps the name a loose export file is recognized by', async () => {
    const { controller, sources } = makeController();

    await controller.upload(ctx, [incomingUpload('My Clippings.txt', '==========')]);

    const sourcePath = sources.registerUpload.mock.calls[0][1].sourcePath as string;

    expect(path.basename(sourcePath)).toBe('My Clippings.txt');
    expect(path.dirname(path.dirname(sourcePath))).toBe(uploadsDir);
  });

  it('keeps folder and file names with spaces in a folder upload', async () => {
    const { controller, sources } = makeController();

    await controller.upload(ctx, [incomingUpload('Saved Places.json', '{}')], {
      paths: ['Takeout/Maps (your places)/Saved Places.json'],
    });

    const sourcePath = sources.registerUpload.mock.calls[0][1].sourcePath as string;

    expect(fs.readFileSync(path.join(sourcePath, 'Maps (your places)', 'Saved Places.json'), 'utf8')).toBe(
      '{}',
    );
  });

  it('refuses a folder upload whose path count does not match the files', async () => {
    const { controller, sources } = makeController();

    await expect(
      controller.upload(ctx, [incomingUpload('a.json')], { paths: ['a/a.json', 'a/b.json'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(sources.registerUpload).not.toHaveBeenCalled();
  });

  describe('adding to a folder upload that has not been imported yet', () => {
    const PART_1 = 'takeout-20260406T202814Z-9-001.zip';
    const PART_2 = 'takeout-20260406T202814Z-11-001.zip';
    const FOLDER = 'takeout-20260406T202814Z';

    /** The first part uploaded as a folder of its own. */
    async function firstPart() {
      const made = makeController();
      const [{ dropId }] = await made.controller.upload(ctx, [incomingUpload(PART_1, 'one')], {
        paths: [`${FOLDER}/${PART_1}`],
      });

      return { ...made, dropId, folder: path.join(uploadsDir, dropId, FOLDER) };
    }

    it('puts the next part beside the first, in the same upload', async () => {
      const { controller, sources, dropId, folder } = await firstPart();

      const staged = await controller.upload(ctx, [incomingUpload(PART_2, 'second')], {
        paths: [`${FOLDER}/${PART_2}`],
        dropId,
      });

      expect(staged.map((drop) => drop.dropId)).toEqual([dropId]);
      expect(sources.registerUpload).toHaveBeenCalledTimes(1);
      expect(sources.extendUpload).toHaveBeenCalledWith({ userId: 'user-1' }, dropId, 6);
      expect(fs.readdirSync(folder).sort()).toEqual([PART_2, PART_1]);
    });

    it('replaces a part that is sent again, and counts it once', async () => {
      const { controller, sources, dropId, folder } = await firstPart();

      await controller.upload(ctx, [incomingUpload(PART_1, 'whole')], {
        paths: [`${FOLDER}/${PART_1}`],
        dropId,
      });

      expect(fs.readdirSync(folder)).toEqual([PART_1]);
      expect(fs.readFileSync(path.join(folder, PART_1), 'utf8')).toBe('whole');
      // Three bytes became five.
      expect(sources.extendUpload).toHaveBeenCalledWith({ userId: 'user-1' }, dropId, 2);
    });

    it.each([
      ['another folder', { paths: [`other/${PART_2}`] }, BadRequestException],
      ['no path', {}, BadRequestException],
      ['the path of another file', { paths: ['../../elsewhere.zip'] }, BadRequestException],
      ['an upload that is not there', { paths: [`${FOLDER}/${PART_2}`], dropId: '../x' }, NotFoundException],
    ])('refuses %s, and keeps what is there', async (_what, body, refusal) => {
      const { controller, dropId, folder } = await firstPart();
      const file = incomingUpload(PART_2, 'second');

      await expect(controller.upload(ctx, [file], { dropId, ...body })).rejects.toBeInstanceOf(refusal);

      expect(fs.readdirSync(folder)).toEqual([PART_1]);
      expect(fs.existsSync(file.path)).toBe(false);
      expect(fs.readdirSync(uploadsDir).sort()).toEqual([dropId, 'incoming'].sort());
    });

    it('refuses an upload whose import has started, also in between, or that is gone, and says which', async () => {
      const { controller, sources, dropId, folder } = await firstPart();
      const more = () =>
        controller.upload(ctx, [incomingUpload(PART_2, 'second')], {
          paths: [`${FOLDER}/${PART_2}`],
          dropId,
        });

      sources.extendUpload.mockResolvedValueOnce(null as never);
      await expect(more()).rejects.toBeInstanceOf(ConflictException);

      sources.findByDropId.mockResolvedValueOnce({
        ...(await sources.findByDropId(ctx, dropId)),
        status: 'claimed',
      } as never);
      await expect(more()).rejects.toThrow('has already started');

      sources.findByDropId.mockResolvedValueOnce({
        ...(await sources.findByDropId(ctx, dropId)),
        status: 'expired',
      } as never);
      await expect(more()).rejects.toThrow('waited for more than a day');

      expect(fs.readdirSync(folder)).toEqual([PART_1]);
    });

    it('refuses to add to an upload that is a file and not a folder', async () => {
      const { controller } = makeController();
      const [{ dropId }] = await controller.upload(ctx, [incomingUpload(PART_1, 'one')]);

      await expect(
        controller.upload(ctx, [incomingUpload(PART_2, 'second')], {
          paths: [`${FOLDER}/${PART_2}`],
          dropId,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  it('refuses an empty upload before touching anything', async () => {
    const { controller, sources } = makeController();

    await expect(controller.upload(ctx, [])).rejects.toBeInstanceOf(BadRequestException);
    expect(sources.registerUpload).not.toHaveBeenCalled();
  });
});

describe('ImportUploadsController.onModuleInit', () => {
  it('never throws when the uploads directory cannot be created — boot must survive', async () => {
    // Point the uploads dir under a directory this process cannot write.
    // Multer's string-dest form mkdirs at class definition and would crash
    // the whole API here; the function-destination form defers to request
    // time, and init only warns. (A real read-only dir, not /proc: recursive
    // mkdir under procfs spins forever on some kernels.)
    const readonly = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-readonly-'));

    fs.chmodSync(readonly, 0o555);
    (config.import as { uploadsDir: string }).uploadsDir = path.join(readonly, 'uploads');

    const { controller } = makeController();

    await expect(controller.onModuleInit()).resolves.toBeUndefined();

    fs.chmodSync(readonly, 0o755);
  });
});

describe('ImportUploadsController.list / remove', () => {
  it('lists staged uploads for the caller', async () => {
    const { controller, sources } = makeController();

    await controller.list(ctx);

    expect(sources.listStagedUploads).toHaveBeenCalledWith({ userId: 'user-1' });
  });

  it('404s a remove the service refused', async () => {
    const { controller, sources } = makeController();

    sources.releaseUpload.mockResolvedValueOnce(false);

    await expect(controller.remove(ctx, 'drop-x')).rejects.toBeInstanceOf(NotFoundException);
  });
});
