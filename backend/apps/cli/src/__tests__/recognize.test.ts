import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { recognizeCommand } from '../commands/recognize';
import { CliError } from '../context';

import { harness } from './support/harness';

describe('ci recognize', () => {
  it('tables the matches, best first', async () => {
    const ctx = harness({
      recognize: async () => ({
        allowed: true,
        path: '/srv/exports/Takeout',
        recognized: [
          {
            dataSource: 'google_photos',
            title: 'Google Photos',
            confidence: 0.9,
            matchedPath: '/srv/exports/Takeout/Photos',
          },
          { dataSource: 'gmail', title: 'Gmail', confidence: 0.6, matchedPath: '/srv/exports/Takeout/Mail' },
        ],
      }),
    });

    await recognizeCommand(ctx, '/srv/exports/Takeout');

    const text = ctx.term.text();

    expect(text.indexOf('google_photos')).toBeLessThan(text.indexOf('gmail'));
    expect(text).toContain('0.90');
    expect(text).toContain('2 match(es)');
  });

  it('shows matches relative to the queried root, not as one long repeated prefix', async () => {
    const ctx = harness({
      recognize: async () => ({
        allowed: true,
        path: '/srv/exports/Takeout',
        recognized: [
          {
            dataSource: 'google_photos',
            title: 'Google Photos',
            confidence: 0.9,
            matchedPath: '/srv/exports/Takeout/Google Photos/Trip',
          },
          {
            dataSource: 'generic',
            title: 'Generic',
            confidence: 1,
            matchedPath: '/srv/exports/Takeout',
          },
        ],
      }),
    });

    await recognizeCommand(ctx, '/srv/exports/Takeout');

    const text = ctx.term.text();

    // In the appliance's own spelling, on Windows too.
    expect(text).toContain('Google Photos/Trip');
    // The root itself, and no repeated absolute prefix in the table body.
    expect(text).toMatch(/generic\s+1\.00\s+Generic\s+\./);
  });

  it('sends an absolute path even when given a relative one', async () => {
    const seen: string[] = [];
    const ctx = harness({
      recognize: async (path: string) => {
        seen.push(path);

        return { allowed: true, path, recognized: [] };
      },
    });

    await recognizeCommand(ctx, './somewhere');

    expect(seen).toEqual([path.resolve('somewhere')]);
  });

  it("sends a path on the appliance's disk as it is, whatever this computer's own paths look like", async () => {
    const seen: string[] = [];
    const ctx = harness({
      recognize: async (path: string) => {
        seen.push(path);

        return { allowed: true, path, recognized: [] };
      },
    });

    await recognizeCommand(ctx, '/data/imports/takeout.zip');

    // Not C:\data\imports\takeout.zip, which no Linux container has.
    expect(seen).toEqual(['/data/imports/takeout.zip']);
  });

  describe('a refusal', () => {
    let dir: string;

    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'ci-recognize-'));
      await writeFile(path.join(dir, 'export.zip'), 'zip');
      await mkdir(path.join(dir, 'whatsapp'));
    });

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const refused = (target: string) =>
      recognizeCommand(
        harness({
          recognize: async () => ({
            allowed: false,
            reason: `${target} is outside the configured import roots (/srv/exports).`,
            recognized: [],
          }),
        }),
        target,
      ).then(
        () => {
          throw new Error('expected a refusal');
        },
        (err: unknown) => {
          expect(err).toBeInstanceOf(CliError);

          return (err as CliError).message;
        },
      );

    it('offers the two ways forward for a file', async () => {
      const file = path.join(dir, 'export.zip');
      const message = await refused(file);

      expect(message).toContain('outside the configured import roots');
      expect(message).toContain('ci inbox');
      // The upload route needs no root at all, which is the answer most people want.
      expect(message).toContain(`ci import ${file}`);
    });

    it('points a folder at the inbox only, since ci import refuses folders', async () => {
      const message = await refused(path.join(dir, 'whatsapp'));

      expect(message).toContain('outside the configured import roots');
      expect(message).toContain('Move the folder into the import inbox and run `ci inbox --start`');
      expect(message).not.toContain('ci import');
    });

    it('points a path this machine does not have at the inbox only', async () => {
      const message = await refused(path.join(dir, 'not-here'));

      expect(message).toContain('ci inbox --start');
      expect(message).not.toContain('ci import');
    });

    it('says a folder no importer recognizes can still go through the inbox', async () => {
      const folder = path.join(dir, 'whatsapp');
      const ctx = harness({
        recognize: async () => ({ allowed: true, path: folder, recognized: [] }),
      });

      await recognizeCommand(ctx, folder);

      expect(ctx.term.text()).toContain('the inbox (`ci inbox --start`) still stages it');
      expect(ctx.term.text()).not.toContain('ci import');
    });
  });

  it('says nothing matched without pretending that is fatal', async () => {
    const ctx = harness({
      recognize: async () => ({ allowed: true, path: '/srv/exports/mystery', recognized: [] }),
    });

    await recognizeCommand(ctx, '/srv/exports/mystery');

    expect(ctx.term.text()).toContain('No importer recognizes /srv/exports/mystery');
    expect(ctx.term.text()).toContain('not always a dead end');
  });

  it('still exits non-zero on a refusal under --json, after printing the payload', async () => {
    const ctx = harness({
      recognize: async () => ({ allowed: false, reason: 'nope', recognized: [] }),
    });

    await expect(recognizeCommand(ctx, '/etc', { json: true })).rejects.toBeInstanceOf(CliError);
    expect(JSON.parse(ctx.term.text())).toMatchObject({ allowed: false });
  });
});
