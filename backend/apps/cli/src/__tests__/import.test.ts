import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { importCommand, parseStages, parseTimeout } from '../commands/import';
import { CliError } from '../context';

import { harness } from './support/harness';

const runDetail = (id: string) => ({
  id,
  label: 'takeout.zip',
  source: 'api',
  dataSources: [],
  declaredSources: null,
  status: 'queued',
  percent: 0,
  requestedStages: ['unpack', 'parse', 'media', 'push'],
  error: null,
  createdAt: '1970-01-01T00:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  stages: [],
});

describe('ci import', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ci-cli-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('uploads the file and starts a run over the drop it created', async () => {
    const archive = path.join(dir, 'takeout.zip');

    await writeFile(archive, 'not really a zip');

    const uploaded: string[] = [];
    const started: unknown[] = [];
    const ctx = harness({
      upload: async (file: string) => {
        uploaded.push(file);

        return [
          {
            dropId: 'drop-1',
            originalFilename: 'takeout.zip',
            sizeBytes: 16,
            status: 'staged',
            expiresAt: null,
          },
        ];
      },
      startRun: async (body: unknown) => {
        started.push(body);

        return runDetail('run-1');
      },
    });

    await importCommand(ctx, [archive]);

    expect(uploaded).toEqual([archive]);
    expect(started).toEqual([{ dropId: 'drop-1', label: undefined, stages: undefined }]);
    expect(ctx.term.text()).toContain('run-1');
    expect(ctx.term.text()).toContain('1 run(s) started');
  });

  it('refuses a directory and points at the inbox instead', async () => {
    const folder = path.join(dir, 'Takeout');

    await mkdir(folder);

    const ctx = harness({});

    await expect(importCommand(ctx, [folder])).rejects.toBeInstanceOf(CliError);
    expect(ctx.term.errorText()).toContain('ci inbox --start');
  });

  it('isolates one bad path from its siblings but still exits non-zero', async () => {
    const good = path.join(dir, 'good.zip');

    await writeFile(good, 'x');

    const ctx = harness({
      upload: async () => [
        { dropId: 'drop-1', originalFilename: 'good.zip', sizeBytes: 1, status: 'staged', expiresAt: null },
      ],
      startRun: async () => runDetail('run-1'),
    });

    await expect(importCommand(ctx, [good, path.join(dir, 'missing.zip')])).rejects.toMatchObject({
      // Some work landed, so this is the caller's-fault code, not ours.
      exitCode: 2,
    });

    expect(ctx.term.text()).toContain('run-1');
    expect(ctx.term.errorText()).toContain('missing.zip');
  });

  describe('the parts of one Takeout export', () => {
    const PART_1 = 'takeout-20260406T202814Z-9-001.zip';
    const PART_2 = 'takeout-20260406T202814Z-11-001.zip';
    const OTHER = 'takeout-20260407T090000Z-001.zip';
    const FOLDER = 'takeout-20260406T202814Z';

    /** An appliance that keeps the files of each upload, like the real one. */
    function appliance({ addsToUploads = true } = {}) {
      const uploads: Array<{ dropId: string; originalFilename: string; files: string[] }> = [];
      const runs: Array<{ files: string[]; label?: string }> = [];

      return {
        uploads,
        runs,
        client: {
          listUploads: async () => uploads.map((upload) => staged(upload)),
          upload: async (file: string, into?: { folder: string; dropId?: string }) => {
            const name = path.basename(file);
            const waiting = uploads.find(({ dropId }) => addsToUploads && dropId === into?.dropId);

            if (waiting != null) {
              waiting.files.push(name);

              return [staged(waiting)];
            }

            uploads.push({
              dropId: `drop-${uploads.length + runs.length + 1}`,
              originalFilename: into?.folder ?? name,
              files: [name],
            });

            return [staged(uploads[uploads.length - 1])];
          },
          startRun: async ({ dropId, label }: { dropId: string; label?: string }) => {
            const [{ files }] = uploads.splice(
              uploads.findIndex((upload) => upload.dropId === dropId),
              1,
            );

            runs.push({ files, label });

            return runDetail(`run-${runs.length}`);
          },
        },
      };
    }

    const staged = ({ dropId, originalFilename }: { dropId: string; originalFilename: string }) => ({
      dropId,
      originalFilename,
      sizeBytes: 1,
      status: 'staged',
      expiresAt: null,
    });

    const at = (name: string) => path.join(dir, name);

    beforeEach(async () => {
      for (const name of [PART_1, PART_2, OTHER]) {
        await writeFile(at(name), 'x');
      }
    });

    it('go into one run, and another export into its own', async () => {
      const { client, runs } = appliance();
      const ctx = harness(client);

      await importCommand(ctx, [at(PART_1), at(OTHER), at(PART_2)], { label: 'My photos' });

      expect(runs).toEqual([
        { files: [PART_1, PART_2], label: 'My photos' },
        { files: [OTHER], label: 'My photos' },
      ]);
      expect(ctx.term.text()).toContain('2 run(s) started');
    });

    it('wait for the one that could not be uploaded, and go in with it', async () => {
      const { client, runs, uploads } = appliance();
      const ctx = harness(client);

      await rm(at(PART_2));
      await expect(importCommand(ctx, [at(PART_1), at(PART_2), at(OTHER)])).rejects.toMatchObject({
        exitCode: 2,
      });

      expect(runs.map(({ files }) => files)).toEqual([[OTHER]]);
      expect(uploads).toEqual([{ dropId: 'drop-1', originalFilename: FOLDER, files: [PART_1] }]);
      expect(ctx.term.errorText()).toContain(
        `${PART_1}: is uploaded and waits for ${PART_2}, a part of the same export.`,
      );

      await writeFile(at(PART_2), 'x');
      await importCommand(harness(client), [at(PART_2)]);

      expect(runs.map(({ files }) => files)).toEqual([[OTHER], [PART_1, PART_2]]);
      expect(uploads).toEqual([]);
    });

    it('get a run each when the appliance cannot add to an upload', async () => {
      const { client, runs, uploads } = appliance({ addsToUploads: false });

      await importCommand(harness(client), [at(PART_1), at(PART_2)]);

      expect(runs.map(({ files }) => files)).toEqual([[PART_1], [PART_2]]);
      expect(uploads).toEqual([]);
    });
  });

  it('warns when --stages parses media without storing it', async () => {
    const archive = path.join(dir, 'photos.zip');

    await writeFile(archive, 'x');

    const ctx = harness({
      upload: async () => [
        { dropId: 'd', originalFilename: 'photos.zip', sizeBytes: 1, status: 'staged', expiresAt: null },
      ],
      startRun: async () => runDetail('run-2'),
    });

    await importCommand(ctx, [archive], { stages: 'unpack,parse' });

    expect(ctx.term.errorText()).toContain("--stages omits 'media'");
  });

  it('refuses a bad --timeout before uploading or starting anything', async () => {
    const archive = path.join(dir, 'contacts.vcf');

    await writeFile(archive, 'x');

    const uploaded: string[] = [];
    const ctx = harness({
      upload: async (file: string) => {
        uploaded.push(file);

        return [
          { dropId: 'd', originalFilename: 'contacts.vcf', sizeBytes: 1, status: 'staged', expiresAt: null },
        ];
      },
      startRun: async () => runDetail('run-4'),
    });

    await expect(importCommand(ctx, [archive], { wait: true, timeout: 'abc' })).rejects.toThrow(
      '--timeout takes a number of seconds, not "abc"',
    );
    expect(uploaded).toEqual([]);
    expect(ctx.term.text()).not.toContain('run(s) started');
  });

  it('counts a non-Error rejection as a failed path', async () => {
    const archive = path.join(dir, 'odd.zip');

    await writeFile(archive, 'x');

    const ctx = harness({
      upload: async () => {
        throw 'socket closed';
      },
    });

    await expect(importCommand(ctx, [archive])).rejects.toMatchObject({ exitCode: 1 });
    expect(ctx.term.errorText()).toContain('socket closed');
    expect(ctx.term.text()).not.toContain('run(s) started');
  });

  it('follows the runs with --wait', async () => {
    const archive = path.join(dir, 'a.zip');

    await writeFile(archive, 'x');

    let polls = 0;
    const ctx = harness({
      upload: async () => [
        { dropId: 'd', originalFilename: 'a.zip', sizeBytes: 1, status: 'staged', expiresAt: null },
      ],
      startRun: async () => runDetail('run-3'),
      getRun: async () => {
        polls += 1;

        return { ...runDetail('run-3'), status: 'completed', percent: 100 };
      },
    });

    await importCommand(ctx, [archive], { wait: true });

    expect(polls).toBe(1);
    expect(ctx.term.text()).toContain('completed');
  });

  it.each([
    ['failed', 'run-4 failed (cannot unpack a.zip: the file is truncated)'],
    ['cancelled', 'run-4 was cancelled'],
  ])('exits 1 when --wait sees the run end %s', async (status, named) => {
    const archive = path.join(dir, 'a.zip');

    await writeFile(archive, 'x');

    const ctx = harness({
      upload: async () => [
        { dropId: 'd', originalFilename: 'a.zip', sizeBytes: 1, status: 'staged', expiresAt: null },
      ],
      startRun: async () => runDetail('run-4'),
      getRun: async () => ({
        ...runDetail('run-4'),
        status,
        error: status === 'failed' ? 'cannot unpack a.zip: the file is truncated' : null,
      }),
    });

    const outcome = importCommand(ctx, [archive], { wait: true });

    await expect(outcome).rejects.toBeInstanceOf(CliError);
    await expect(outcome).rejects.toMatchObject({ exitCode: 1 });
    await expect(outcome).rejects.toThrow(`1 of 1 run(s) did not finish: ${named}.`);
  });

  it('exits 1, not 2, when a path was bad and the run it did start failed', async () => {
    const archive = path.join(dir, 'a.zip');

    await writeFile(archive, 'x');

    const ctx = harness({
      upload: async () => [
        { dropId: 'd', originalFilename: 'a.zip', sizeBytes: 1, status: 'staged', expiresAt: null },
      ],
      startRun: async () => runDetail('run-6'),
      getRun: async () => ({ ...runDetail('run-6'), status: 'failed', error: 'push failed' }),
    });

    const outcome = importCommand(ctx, [archive, path.join(dir, 'missing.zip')], { wait: true });

    // The bad path alone is the caller's to fix (2), but a followed run that
    // failed is the appliance's (1). A script branching on the code must
    // not read the second as the first.
    await expect(outcome).rejects.toMatchObject({ exitCode: 1 });
    await expect(outcome).rejects.toThrow(
      /1 of 2 path\(s\) could not be imported\. 1 of 1 run\(s\) did not finish/,
    );
  });

  it('still exits 0 without --wait, when nothing was followed', async () => {
    const archive = path.join(dir, 'a.zip');

    await writeFile(archive, 'x');

    const ctx = harness({
      upload: async () => [
        { dropId: 'd', originalFilename: 'a.zip', sizeBytes: 1, status: 'staged', expiresAt: null },
      ],
      startRun: async () => runDetail('run-5'),
    });

    await expect(importCommand(ctx, [archive], {})).resolves.toBeUndefined();
  });
});

describe('parseStages', () => {
  it('accepts the canonical vocabulary', () => {
    expect(parseStages('unpack,parse')).toEqual(['unpack', 'parse']);
    expect(parseStages(undefined)).toBeUndefined();
  });

  it('names the typo and the valid set', () => {
    expect(() => parseStages('unpack,parze')).toThrow(/parze/);
    expect(() => parseStages('unpack,parze')).toThrow(/unpack, parse, media, push/);
  });
});

describe('parseTimeout', () => {
  it('reads seconds and defaults to no limit', () => {
    expect(parseTimeout('30')).toBe(30_000);
    expect(parseTimeout(undefined)).toBe(0);
  });

  it('refuses nonsense', () => {
    expect(() => parseTimeout('soon')).toThrow(CliError);
  });

  it('refuses a blank value rather than reading it as no limit', () => {
    expect(() => parseTimeout('')).toThrow(CliError);
    expect(() => parseTimeout('  ')).toThrow(CliError);
  });

  it('never rounds a positive timeout down to no limit', () => {
    expect(parseTimeout('0.0001')).toBe(1);
    expect(parseTimeout('0')).toBe(0);
  });
});
