/*
 * A Google Takeout export in several parts, unpacked in one folder: the tree has
 * to be the one a single zip would have given, whichever part a file was in and
 * whatever order the parts arrived in.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';

import { itOnUnix } from '../../__tests__/support/unixOnly';
import { systemExtract } from '../systemExtract';
import { mergeFolder, sidecarNames, takeoutExportOf } from '../takeoutParts';
import { InsufficientDiskError, unpackArchives, type RejectedArchive } from '../unpack';

import { buildZip } from './zipFixtures';

// The real one, except where a test says what it leaves behind.
jest.mock('../systemExtract', () => {
  const actual = jest.requireActual<typeof import('../systemExtract')>('../systemExtract');

  return { ...actual, systemExtract: jest.fn(actual.systemExtract) };
});

const YEAR = 'Takeout/Google Photos/Photos from 2020';
const PART_1 = 'takeout-20260406T202814Z-9-001.zip';
const PART_2 = 'takeout-20260406T202814Z-11-001.zip';
const PART_3 = 'takeout-20260406T202814Z-11-002.zip';

function zipOf(entries: Record<string, string | Buffer>): Buffer {
  const zip = new AdmZip();

  for (const [entry, contents] of Object.entries(entries)) {
    zip.addFile(entry, typeof contents === 'string' ? Buffer.from(contents) : contents);
  }

  return zip.toBuffer();
}

/** The zip after a bad download: `photo b` in it is not what was put in. */
function damaged(zip: Buffer): Buffer {
  return Buffer.from(zip.toString('latin1').replace('photo b', 'phOto b'), 'latin1');
}

/** A copy of a name with an accent, in the bytes `unzip` on Debian makes of it: not UTF-8. */
function writeGarbledCopy(dir: string): void {
  spawnSync('sh', ['-c', `printf x > "$1/$(printf 'Caf+\\254.jpg')"`, 'sh', dir]);
}

describe('takeoutExportOf', () => {
  it.each([
    'takeout-20260406T202814Z-001.zip',
    'takeout-20260406T202814Z-11-002.zip',
    'takeout-20260406T202814Z-001 (1).zip',
    'takeout-20260406T202814Z-3-001(2).zip',
    'TAKEOUT-20260406t202814z-001.ZIP',
  ])('knows %s as a part of the export made at that second', (name) => {
    expect(takeoutExportOf(name)).toBe('takeout-20260406T202814Z');
  });

  it.each([
    'takeout.zip',
    'takeout-20260406T202814Z.zip',
    'takeout-20260406T202814Z-001.tgz',
    'my takeout-20260406T202814Z-001.zip',
    'iCloud Photos Part 1 of 3.zip',
  ])('leaves %s alone', (name) => {
    expect(takeoutExportOf(name)).toBeNull();
  });
});

describe('sidecarNames', () => {
  it.each([
    ['IMG_0001.jpg', 'IMG_0001.jpg.supplemental-metadata.json'],
    ['IMG_0001.jpg', 'IMG_0001.jpg.json'],
    ['Screenshot_20231027_123303_Facebook.jpg', 'Screenshot_20231027_123303_Facebook.jpg.supple.json'],
    ['IMG_0001(1).jpg', 'IMG_0001.jpg.supplemental-metadata(1).json'],
    ['DSC_0101(1).JPG', 'DSC_0101.JPG(1).json'],
    ['Screenshot_20231027_123303_Facebook(1).jpg', 'Screenshot_20231027_123303_Facebook.jpg.supple(1).json'],
    [
      'original_1d4caa6f-16c6-4c3d-901b-9387de10e528_P.jpg',
      'original_1d4caa6f-16c6-4c3d-901b-9387de10e528_.json',
    ],
    [
      'Backyard_ceremony_wedding_photography_xxxxxxx_m(494).jpg',
      'Backyard_ceremony_wedding_photography_xxxxxxx_(494).json',
    ],
  ])('finds the details of %s in %s', (photo, sidecar) => {
    expect(sidecarNames(photo)).toContain(sidecar);
  });

  it('does not take the details of the first photo for a numbered one', () => {
    expect(sidecarNames('Backyard_ceremony_wedding_photography_xxxxxxx_m(494).jpg')).not.toContain(
      'Backyard_ceremony_wedding_photography_xxxxxxx_.json',
    );
  });
});

describe('unpackArchives with the parts of a Takeout', () => {
  const dirs: string[] = [];

  /** A folder with these zips in it, written in the order given. */
  const folderWith = (zips: Record<string, Record<string, string> | Buffer>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-takeout-parts-'));
    dirs.push(dir);

    for (const [name, zip] of Object.entries(zips)) {
      fs.writeFileSync(path.join(dir, name), Buffer.isBuffer(zip) ? zip : zipOf(zip));
    }

    return dir;
  };

  /** Every file under `dir` with what is in it, by its path as Linux writes it. */
  const tree = (dir: string): Record<string, string> =>
    Object.fromEntries(
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort()
        .map((file) => [path.relative(dir, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')]),
    );

  const unpacked = async (
    zips: Record<string, Record<string, string> | Buffer>,
  ): Promise<Record<string, string>> => {
    const dir = folderWith(zips);
    await unpackArchives(dir, undefined, { deleteArchives: true });

    return tree(dir);
  };

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();

    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the tree one zip would have given, in any order', async () => {
    const parts = {
      [PART_1]: {
        [`${YEAR}/a.jpg`]: 'photo a',
        [`${YEAR}/b.jpg.supplemental-metadata.json`]: 'details of b',
      },
      [PART_2]: { [`${YEAR}/b.jpg`]: 'photo b', 'Takeout/Google Photos/Rome/c.jpg': 'photo c' },
      [PART_3]: {
        [`${YEAR}/a.jpg.supplemental-metadata.json`]: 'details of a',
        'Takeout/Google Photos/Rome/c.jpg.supplemental-metadata.json': 'details of c',
      },
    };
    const whole = await unpacked({ 'export.zip': Object.assign({}, ...Object.values(parts)) });

    expect(Object.keys(whole)).toHaveLength(6);
    expect(await unpacked(parts)).toEqual(whole);
    expect(await unpacked(Object.fromEntries(Object.entries(parts).reverse()))).toEqual(whole);
  });

  it('keeps one copy of a file that two parts both have', async () => {
    expect(
      await unpacked({
        [PART_1]: { [`${YEAR}/a.jpg`]: 'photo a', [`${YEAR}/metadata.json`]: 'about the album' },
        [PART_2]: { [`${YEAR}/a.jpg`]: 'photo a', [`${YEAR}/metadata.json`]: 'about the album' },
      }),
    ).toEqual({
      'Google Photos/Photos from 2020/a.jpg': 'photo a',
      'Google Photos/Photos from 2020/metadata.json': 'about the album',
    });
  });

  it('keeps different photos of one name, each beside the details it came with', async () => {
    const parts = {
      [PART_1]: {
        [`${YEAR}/a.jpg`]: 'one photo',
        [`${YEAR}/a.jpg.supplemental-metadata.json`]: 'details of the one',
      },
      [PART_2]: { [`${YEAR}/a.jpg`]: 'another photo' },
      [PART_3]: { [`${YEAR}/a(1).jpg`]: 'a third photo' },
    };
    const joined = await unpacked(parts);

    expect(joined).toEqual({
      // The parts are taken by name, so PART_2 comes first and PART_1 last.
      'Google Photos/Photos from 2020/a.jpg': 'another photo',
      'Google Photos/Photos from 2020/a(1).jpg': 'a third photo',
      'Google Photos/Photos from 2020/a(2).jpg': 'one photo',
      'Google Photos/Photos from 2020/a(2).jpg.supplemental-metadata.json': 'details of the one',
    });
    expect(await unpacked(Object.fromEntries(Object.entries(parts).reverse()))).toEqual(joined);
  });

  it('gives each export its own folder when there are two', async () => {
    expect(
      await unpacked({
        [PART_1]: { [`${YEAR}/a.jpg`]: 'mine' },
        [PART_2]: { [`${YEAR}/a.jpg.supplemental-metadata.json`]: 'mine' },
        'takeout-20260501T090000Z-001.zip': { [`${YEAR}/a.jpg`]: 'theirs' },
      }),
    ).toEqual({
      'takeout-20260406T202814Z/Google Photos/Photos from 2020/a.jpg': 'mine',
      'takeout-20260406T202814Z/Google Photos/Photos from 2020/a.jpg.supplemental-metadata.json': 'mine',
      'takeout-20260501T090000Z/Google Photos/Photos from 2020/a.jpg': 'theirs',
    });
  });

  it.each([
    ['one export', {}],
    ['two exports', { 'takeout-20260501T090000Z-001.zip': { [`${YEAR}/a.jpg`]: 'theirs' } }],
  ])('ends in the same tree when an attempt at %s was cut off and runs again', async (_what, others) => {
    const parts = {
      ...others,
      [PART_1]: { [`${YEAR}/a.jpg`]: 'one photo', [`${YEAR}/b.jpg`]: 'photo b' },
      [PART_2]: { [`${YEAR}/a.jpg`]: 'another photo' },
    };
    const dir = folderWith(parts);
    const lastPart = path.join(dir, PART_1);
    const zip = fs.readFileSync(lastPart);

    // Cut off right after the last part was merged.
    const cutOff = (message: string): void => {
      if (message.includes(PART_1)) {
        throw new Error('cut off');
      }
    };

    await expect(unpackArchives(dir, cutOff, { deleteArchives: true })).rejects.toThrow('cut off');
    expect(fs.existsSync(lastPart)).toBe(false);
    // Its zip was still there, and half a file in the folder it was unpacked in.
    fs.writeFileSync(lastPart, zip);
    fs.mkdirSync(path.join(dir, `.${PART_1}.part`));
    fs.writeFileSync(path.join(dir, `.${PART_1}.part`, 'b.jpg'), 'pho');

    await unpackArchives(dir, undefined, { deleteArchives: true });

    expect(tree(dir)).toEqual(await unpacked(parts));
  });

  it('puts zips that are not Takeout parts where it always did', async () => {
    expect(
      await unpacked({
        'one.zip': { 'notes.txt': 'one' },
        [PART_1]: { [`${YEAR}/a.jpg`]: 'photo a' },
      }),
    ).toEqual({ 'notes.txt': 'one', 'Google Photos/Photos from 2020/a.jpg': 'photo a' });
  });

  it('unpacks a zip that was inside a part', async () => {
    expect(
      await unpacked({
        [PART_1]: { [`${YEAR}/a.jpg`]: 'photo a' },
        [PART_2]: zipOf({ 'Takeout/Drive/backup.zip': zipOf({ 'notes.txt': 'a note' }) }),
      }),
    ).toEqual({ 'Drive/notes.txt': 'a note', 'Google Photos/Photos from 2020/a.jpg': 'photo a' });
  });

  it.each([
    ['is damaged', `${YEAR}/b.jpg`, { 'b.jpg': 'phOto b', 'c.jpg': 'photo c' }],
    ['has a file that would land outside', '../b.jpg', {}],
  ])('says so when a part %s, and keeps what did come out', async (_what, name, more) => {
    const dir = folderWith({
      [PART_1]: { [`${YEAR}/d.jpg`]: 'photo d' },
      [PART_2]: damaged(
        buildZip([
          { name: `${YEAR}/a.jpg`, contents: 'photo a' },
          { name, contents: 'photo b' },
          { name: `${YEAR}/c.jpg`, contents: 'photo c' },
        ]),
      ),
    });
    const rejected: RejectedArchive[] = [];

    const out = await unpackArchives(dir, undefined, {
      deleteArchives: true,
      onRejected: (archive) => rejected.push(archive),
    });

    // Kept, but where no importer takes it for one of the files in the export.
    expect(rejected).toEqual([
      {
        archive: path.join(dir, PART_2),
        movedTo: path.join(dir, '.rejected', PART_2),
        reason: expect.stringContaining('not all of its files could be unpacked'),
      },
    ]);
    expect(fs.existsSync(path.join(dir, '.rejected', PART_2))).toBe(true);
    expect(fs.existsSync(path.join(dir, PART_2))).toBe(false);
    expect(out.map(({ archive }) => path.basename(archive))).toEqual([PART_1]);
    expect(tree(path.join(dir, 'Google Photos/Photos from 2020'))).toEqual({
      'a.jpg': 'photo a',
      'd.jpg': 'photo d',
      ...more,
    });
  });

  itOnUnix('takes every file of a part in which `unzip` wrote a name in two ways', async () => {
    const dir = folderWith({
      // Damaged, because only then `unzip` opens a zip this small.
      [PART_1]: damaged(buildZip([{ name: `${YEAR}/Café.jpg`, contents: 'photo b' }])),
      [PART_2]: { [`${YEAR}/a.jpg`]: 'photo a' },
    });

    jest.mocked(systemExtract).mockImplementationOnce(async (_archive, own) => {
      fs.mkdirSync(path.join(own, YEAR), { recursive: true });
      writeGarbledCopy(path.join(own, YEAR));
      fs.writeFileSync(path.join(own, YEAR, 'Café.jpg'), 'photo b');

      return { ok: true, tool: 'unzip', detail: '' };
    });

    expect(await unpackArchives(dir, undefined, { deleteArchives: true })).toHaveLength(2);
    // It may clear such copies away, because only this part is in the folder.
    expect(systemExtract).toHaveBeenLastCalledWith(path.join(dir, PART_1), expect.any(String), {
      exclusiveDest: true,
    });
    expect(fs.readdirSync(dir)).toEqual(['Google Photos']);
    expect(tree(dir)).toEqual({
      'Google Photos/Photos from 2020/Café.jpg': 'photo b',
      'Google Photos/Photos from 2020/a.jpg': 'photo a',
    });
  });

  it('leaves a small part that unpacks to more than 1 GB to `unzip`, which needs no memory for it', async () => {
    const mail = buildZip([{ name: 'Takeout/Mail/All mail.mbox', contents: 'From ' }]);

    // The size of the mail, as the directory of the zip gives it.
    mail.writeUInt32LE(2_000_000_000, mail.indexOf(Buffer.from('PK\u0001\u0002')) + 24);
    jest.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 9e9, bsize: 1 } as fs.StatsFs);
    jest.mocked(systemExtract).mockImplementationOnce(async (_archive, own) => {
      fs.writeFileSync(path.join(own, 'All mail.mbox'), 'streamed');

      return { ok: true, tool: 'unzip', detail: '' };
    });

    expect(await unpacked({ [PART_1]: mail, [PART_2]: { [`${YEAR}/a.jpg`]: 'photo a' } })).toEqual({
      'All mail.mbox': 'streamed',
      'Google Photos/Photos from 2020/a.jpg': 'photo a',
    });
  });

  it('needs room for a part and for what comes out of it', async () => {
    const dir = folderWith({
      [PART_1]: buildZip([{ name: `${YEAR}/a.jpg`, contents: 'x'.repeat(1_000_000) }]),
    });
    const free = (bytes: number) =>
      jest.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1024 ** 3 + bytes, bsize: 1 } as fs.StatsFs);

    free(900_000);
    await expect(unpackArchives(dir, undefined, { deleteArchives: true })).rejects.toThrow(
      InsufficientDiskError,
    );
    expect(fs.readdirSync(dir)).toEqual([PART_1]);

    free(1_100_000);
    expect(await unpackArchives(dir, undefined, { deleteArchives: true })).toHaveLength(1);
  });
});

describe('mergeFolder', () => {
  itOnUnix('passes over a file that no path leads to', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takeout-merge-'));
    const at = (...names: string[]) => path.join(root, ...names);

    try {
      fs.mkdirSync(at('from'));
      writeGarbledCopy(at('from'));
      fs.writeFileSync(at('from/Café.jpg'), 'photo c');
      fs.writeFileSync(at('from/z.jpg'), 'photo z');

      await mergeFolder(at('from'), at('to'));

      expect(fs.readdirSync(at('to')).sort()).toEqual(['Café.jpg', 'z.jpg']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  itOnUnix('never follows a link out of the two folders', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takeout-merge-'));
    const at = (...names: string[]) => path.join(root, ...names);

    try {
      for (const dir of ['outside', 'from/Photos', 'to/Album']) {
        fs.mkdirSync(at(dir), { recursive: true });
      }

      fs.writeFileSync(at('from/Photos/a.jpg'), 'photo a');
      fs.writeFileSync(at('to/Album/b.jpg'), 'photo b');
      fs.symlinkSync(at('outside'), at('to/Photos'));
      fs.symlinkSync(at('outside'), at('from/Album'));

      await mergeFolder(at('from'), at('to'));

      expect(fs.readdirSync(at('outside'))).toEqual([]);
      expect(fs.readFileSync(at('to/Photos(1)/a.jpg'), 'utf8')).toBe('photo a');
      expect(fs.readdirSync(at('to/Album'))).toEqual(['b.jpg']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
