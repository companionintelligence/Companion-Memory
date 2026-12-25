/*
 * A Google Takeout export in several parts, unpacked in one folder: the tree has
 * to be the one a single zip would have given, whichever part a file was in and
 * whatever order the parts arrived in.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';

import { mergeFolder, sidecarNames, takeoutExportOf } from '../takeoutParts';
import { unpackArchives } from '../unpack';

const YEAR = 'Takeout/Google Photos/Photos from 2020';
const PART_1 = 'takeout-20260406T202814Z-9-001.zip';
const PART_2 = 'takeout-20260406T202814Z-11-001.zip';
const PART_3 = 'takeout-20260406T202814Z-11-002.zip';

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
  const folderWith = (zips: Record<string, Record<string, string>>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-takeout-parts-'));
    dirs.push(dir);

    for (const [name, entries] of Object.entries(zips)) {
      const zip = new AdmZip();

      for (const [entry, contents] of Object.entries(entries)) {
        zip.addFile(entry, Buffer.from(contents));
      }

      fs.writeFileSync(path.join(dir, name), zip.toBuffer());
    }

    return dir;
  };

  /** Every file under `dir` with what is in it, by its path. */
  const tree = (dir: string): Record<string, string> =>
    Object.fromEntries(
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort()
        .map((file) => [path.relative(dir, file), fs.readFileSync(file, 'utf8')]),
    );

  const unpacked = async (zips: Record<string, Record<string, string>>): Promise<Record<string, string>> => {
    const dir = folderWith(zips);
    await unpackArchives(dir, undefined, { deleteArchives: true });

    return tree(dir);
  };

  afterEach(() => {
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
});

describe('mergeFolder', () => {
  it('never follows a link out of the two folders', async () => {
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
