/*
 * The recursive unpack pass (archive/unpack.ts): archive reclamation and the two
 * preflights. Default behavior (keep zip + `.unpacked` marker) is unchanged;
 * run-owned scratch passes `deleteArchives` so each staged zip is reclaimed the
 * moment its extraction succeeds.
 *
 * An archive that cannot be read as a zip (a truncated download) is moved to
 * `.rejected/` and reported through `onRejected` — it no longer sits in place
 * being silently skipped, and it no longer blocks its readable siblings. One
 * that opens but does not come out whole is reported as well, and kept. The
 * disk preflight still fails the whole pass before anything extracts, since
 * there is nothing to set aside and retrying cannot help.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';

import config from '@ci/configuration';

import { freeBytesAt, unpackArchives, InsufficientDiskError, type RejectedArchive } from '../unpack';

import { buildZip } from './zipFixtures';

function zipWith(entries: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) {
    zip.addFile(name, Buffer.from(content, 'utf8'));
  }

  return zip.toBuffer();
}

describe('unpackArchives', () => {
  const dirs: string[] = [];
  const dir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-unpack-'));
    dirs.push(d);

    return d;
  };

  afterEach(() => {
    jest.restoreAllMocks();
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('by default keeps the zip and writes the .unpacked marker (unchanged behavior)', async () => {
    const d = dir();
    const archive = path.join(d, 'export.zip');
    fs.writeFileSync(archive, zipWith({ 'walk.gpx': '<gpx/>' }));

    const res = await unpackArchives(d);
    expect(res).toHaveLength(1);
    expect(fs.existsSync(path.join(d, 'walk.gpx'))).toBe(true);
    expect(fs.existsSync(archive)).toBe(true);
    expect(fs.existsSync(`${archive}.unpacked`)).toBe(true);
  });

  it('deleteArchives reclaims each zip after its extraction and writes no marker', async () => {
    const d = dir();
    const a = path.join(d, 'part-1.zip');
    const b = path.join(d, 'part-2.zip');
    fs.writeFileSync(a, zipWith({ 'one.txt': '1' }));
    fs.writeFileSync(b, zipWith({ 'two.txt': '2' }));

    const res = await unpackArchives(d, undefined, { deleteArchives: true });
    expect(res).toHaveLength(2);
    expect(fs.existsSync(path.join(d, 'one.txt'))).toBe(true);
    expect(fs.existsSync(path.join(d, 'two.txt'))).toBe(true);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(false);
    expect(fs.existsSync(`${a}.unpacked`)).toBe(false);
    expect(fs.existsSync(`${b}.unpacked`)).toBe(false);
  });

  it('quarantines a TRUNCATED zip (the real OneDrive failure) and says the download did not finish', async () => {
    const d = dir();
    const full = zipWith({ 'photos/img.jpg': 'bytes', 'notes.txt': 'hello' });
    const archive = path.join(d, 'OneDrive_2.zip');
    // Cut the end-of-central-directory record off a VALID archive: complete
    // entries, no EOCD — exactly what a download that stopped early leaves.
    fs.writeFileSync(archive, full.subarray(0, full.length - 40));

    const rejected: RejectedArchive[] = [];
    const logs: string[] = [];
    expect(
      await unpackArchives(d, (m) => logs.push(m), { onRejected: (r) => rejected.push(r) }),
    ).toHaveLength(0);

    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatch(/truncated .* end-of-central-directory record is missing/);
    expect(rejected[0].movedTo).toBe(path.join(d, '.rejected', 'OneDrive_2.zip'));
    expect(logs.some((m) => m.startsWith('REJECTED OneDrive_2.zip'))).toBe(true);
    // Nothing was extracted from it, and its bytes are still recoverable.
    expect(fs.existsSync(path.join(d, 'notes.txt'))).toBe(false);
    expect(fs.existsSync(archive)).toBe(false);
    expect(fs.existsSync(path.join(d, '.rejected', 'OneDrive_2.zip'))).toBe(true);
  });

  it('reports every bad archive while the good ones still import', async () => {
    const d = dir();
    const full = zipWith({ 'a.txt': 'a' });
    fs.writeFileSync(path.join(d, 'part-1.zip'), full.subarray(0, full.length - 40));
    fs.writeFileSync(path.join(d, 'part-2.zip'), Buffer.alloc(0));
    fs.writeFileSync(path.join(d, 'part-3.zip'), zipWith({ 'c.txt': 'c' }));

    const rejected: RejectedArchive[] = [];
    const res = await unpackArchives(d, undefined, {
      deleteArchives: true,
      onRejected: (r) => rejected.push(r),
    });

    expect(res.map((r) => path.basename(r.archive))).toEqual(['part-3.zip']);
    expect(fs.existsSync(path.join(d, 'c.txt'))).toBe(true);
    expect(rejected.map((r) => path.basename(r.archive)).sort()).toEqual(['part-1.zip', 'part-2.zip']);
    expect(rejected.find((r) => r.archive.endsWith('part-2.zip'))?.reason).toMatch(/empty/);
    // deleteArchives reclaims the good one; the bad ones are kept, set aside.
    expect(fs.existsSync(path.join(d, 'part-3.zip'))).toBe(false);
    expect(fs.existsSync(path.join(d, '.rejected', 'part-1.zip'))).toBe(true);
    expect(fs.existsSync(path.join(d, '.rejected', 'part-2.zip'))).toBe(true);
  });

  it.each([
    ['needs a password', [{ name: 'taxes.pdf', contents: 'pdf', locked: true }], []],
    [
      'gives only some of its files',
      [
        { name: 'open.txt', contents: 'open' },
        { name: 'taxes.pdf', contents: 'pdf', locked: true },
      ],
      ['open.txt'],
    ],
  ])('keeps a zip that %s, says so and uses what did come out', async (_what, entries, cameOut) => {
    const d = dir();
    const locked = path.join(d, 'backup.zip');
    fs.writeFileSync(locked, buildZip(entries));
    fs.writeFileSync(path.join(d, 'letter.txt'), 'a letter');
    fs.writeFileSync(path.join(d, 'holiday.zip'), zipWith({ 'beach.txt': 'sand' }));

    const rejected: RejectedArchive[] = [];
    const out = await unpackArchives(d, undefined, {
      deleteArchives: true,
      onRejected: (r) => rejected.push(r),
    });

    // This run's folder can hold the only copy there is, so nothing may delete it.
    expect(fs.readFileSync(locked)).toEqual(buildZip(entries));
    expect(rejected).toEqual([
      { archive: locked, movedTo: locked, reason: expect.stringMatching(/It may have a password/) },
    ]);
    expect(out.map((r) => path.basename(r.archive))).toEqual(['holiday.zip']);
    expect(fs.readdirSync(d).sort()).toEqual(['backup.zip', 'beach.txt', 'letter.txt', ...cameOut].sort());
  });

  it('tries an archive that did not come out whole again, and ends with the same files', async () => {
    const d = dir();
    fs.writeFileSync(
      path.join(d, 'backup.zip'),
      buildZip([
        { name: 'open.txt', contents: 'open' },
        { name: 'taxes.pdf', contents: 'pdf', locked: true },
      ]),
    );

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const rejected: RejectedArchive[] = [];

      await unpackArchives(d, undefined, { onRejected: (r) => rejected.push(r) });

      expect(rejected).toHaveLength(1);
      expect(fs.readdirSync(d).sort()).toEqual(['backup.zip', 'open.txt']);
    }
  });

  it('keeps both files when a zip holds another one of a name that is there already', async () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'notes.txt'), 'the notes in the folder');
    fs.writeFileSync(path.join(d, 'backup.zip'), zipWith({ 'notes.txt': 'the notes in the zip' }));

    await unpackArchives(d, undefined, { deleteArchives: true });

    expect(fs.readdirSync(d).sort()).toEqual(['notes(1).txt', 'notes.txt']);
    expect(fs.readFileSync(path.join(d, 'notes.txt'), 'utf8')).toBe('the notes in the folder');
    expect(fs.readFileSync(path.join(d, 'notes(1).txt'), 'utf8')).toBe('the notes in the zip');
  });

  it('reports per-archive progress: a leading zero tick, then one per settled archive', async () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'part-1.zip'), zipWith({ 'one.txt': '1' }));
    fs.writeFileSync(path.join(d, 'part-2.zip'), zipWith({ 'two.txt': '2' }));

    const ticks: Array<{ done: number; total: number; current?: string }> = [];
    await unpackArchives(d, undefined, { onProgress: (progress) => void ticks.push(progress) });

    // "0 of 2" the moment the preflight admits the set, a tick before each
    // archive, and a final tick squaring done with total.
    expect(ticks[0]).toMatchObject({ done: 0, total: 2, current: 'part-1.zip' });
    expect(ticks[1]).toMatchObject({ done: 1, total: 2, current: 'part-2.zip' });
    expect(ticks[ticks.length - 1]).toEqual({ done: 2, total: 2 });
  });

  it('still flattens a Takeout/ wrapper when archives are reclaimed', async () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'takeout-001.zip'), zipWith({ 'Takeout/Google Photos/img.jpg': 'bytes' }));
    await unpackArchives(d, undefined, { deleteArchives: true });
    expect(fs.existsSync(path.join(d, 'Google Photos', 'img.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(d, 'Takeout'))).toBe(false);
  });

  it('fails the whole pass up front (nothing extracted) when free disk cannot fit the declared bytes', async () => {
    const d = dir();
    const archive = path.join(d, 'export.zip');
    fs.writeFileSync(archive, zipWith({ 'walk.gpx': '<gpx/>' }));

    jest.spyOn(fs, 'statfsSync').mockReturnValue({
      bavail: 1,
      bsize: 1,
    } as unknown as fs.StatsFsBase<number>);

    await expect(unpackArchives(d)).rejects.toThrow(InsufficientDiskError);
    await expect(unpackArchives(d)).rejects.toThrow(/not enough disk space/);
    expect(fs.existsSync(path.join(d, 'walk.gpx'))).toBe(false);
    expect(fs.existsSync(archive)).toBe(true);
  });

  it('skips the preflight (extracts normally) when statfs is unavailable', async () => {
    const d = dir();
    fs.writeFileSync(path.join(d, 'export.zip'), zipWith({ 'walk.gpx': '<gpx/>' }));
    jest.spyOn(fs, 'statfsSync').mockImplementation(() => {
      throw new Error('ENOSYS');
    });
    expect(await unpackArchives(d)).toHaveLength(1);
    expect(fs.existsSync(path.join(d, 'walk.gpx'))).toBe(true);
  });

  // The Windows desktop: scratch is a Docker volume whose statfs is the engine's
  // virtual disk (up to 1 TB free), while the bytes land on the host drive.
  describe('with import.hostDiskDir set', () => {
    const hostDiskDir = path.join(os.tmpdir(), 'ci-unpack-host-drive');
    let previous: string;

    beforeEach(() => {
      previous = config.import.hostDiskDir;
      (config.import as { hostDiskDir: string }).hostDiskDir = hostDiskDir;
    });

    afterEach(() => {
      (config.import as { hostDiskDir: string }).hostDiskDir = previous;
    });

    /** The volume reports 900GB free and the host drive `hostFree` bytes. */
    function drives(hostFree: number | 'unreadable') {
      jest.spyOn(fs, 'statfsSync').mockImplementation(((target: fs.PathLike) => {
        if (String(target) !== hostDiskDir) {
          return { bavail: 900e9, bsize: 1 };
        }

        if (hostFree === 'unreadable') {
          throw new Error('ENOENT');
        }

        return { bavail: hostFree, bsize: 1 };
      }) as unknown as typeof fs.statfsSync);
    }

    it('reports the smaller of the two figures', () => {
      const d = dir();

      drives(30e9);
      expect(freeBytesAt(d)).toBe(30e9);
    });

    it("keeps the folder's own figure when the host drive is the roomier one or cannot be read", () => {
      const d = dir();

      drives(2e12);
      expect(freeBytesAt(d)).toBe(900e9);
      jest.restoreAllMocks();
      drives('unreadable');
      expect(freeBytesAt(d)).toBe(900e9);
    });

    it('refuses an export that fits the volume but not the host drive, before extracting anything', async () => {
      const d = dir();
      const archive = path.join(d, 'export.zip');
      fs.writeFileSync(archive, zipWith({ 'walk.gpx': '<gpx/>' }));

      // Less than the preflight's 1GB margin: the volume alone would admit it.
      drives(1e6);

      await expect(unpackArchives(d)).rejects.toThrow(InsufficientDiskError);
      expect(fs.existsSync(path.join(d, 'walk.gpx'))).toBe(false);
      expect(fs.existsSync(archive)).toBe(true);
    });
  });
});
