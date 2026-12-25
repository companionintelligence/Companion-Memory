/*
 * A Google Photos export that Takeout split into several zips. The made-up
 * export here has the names Takeout really gives: a sidecar cut at 46
 * characters, a second file with a `(1)`, an album that is in every part, and
 * a photo whose sidecar is in another zip.
 */
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import AdmZip from 'adm-zip';

import { unpackArchives } from '../../archive/unpack';
import { allDataSources } from '../registry';
import type { DirEntry } from '../registry';
import type { ImportParams } from '../timeline';
import '../google_photos';
import type { EmittedGraph } from './support/emitted';

const YEAR = 'Takeout/Google Photos/Photos from 2023';
const ALBUM = 'Takeout/Google Photos/Trip to Rome';

/** A picture nobody can open, with bytes of its own. None of them has a date inside. */
const picture = (name: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(name)]);

let minute = 0;
/** What Takeout writes beside a photo. Each gets a minute of its own. */
const details = (title: string, person?: string): Buffer =>
  Buffer.from(
    JSON.stringify({
      title,
      photoTakenTime: { timestamp: String(1_691_600_000 + 60 * minute++) },
      geoData: { latitude: 41.9, longitude: 12.5, altitude: 20 },
      ...(person == null ? {} : { people: [{ name: person }] }),
    }),
  );

const LONG = 'original_1d4caa6f-16c6-4c3d-901b-9387de10e528_';

/** The export as Takeout splits it: seven photos and videos, in three zips. */
const PARTS: Record<string, Record<string, Buffer>> = {
  'takeout-20260406T202814Z-9-001.zip': {
    [`${YEAR}/PXL_20230809_203449253.jpg`]: picture('pixel'),
    [`${YEAR}/Screenshot_20231027_123303_Facebook.jpg.supple(1).json`]: details('second screenshot'),
    [`${YEAR}/VID_0001.mp4.supplemental-metadata.json`]: details('video'),
    [`${YEAR}/metadata.json`]: Buffer.from('{"title":"Photos from 2023"}'),
    [`${ALBUM}/IMG_0001.jpg.supplemental-metadata.json`]: details('album photo', 'Made Up Person'),
  },
  'takeout-20260406T202814Z-11-001.zip': {
    [`${YEAR}/PXL_20230809_203449253.jpg.supplemental-metada.json`]: details('pixel', 'Made Up Person'),
    [`${YEAR}/Screenshot_20231027_123303_Facebook.jpg`]: picture('first screenshot'),
    [`${YEAR}/Screenshot_20231027_123303_Facebook(1).jpg`]: picture('second screenshot'),
    [`${YEAR}/${LONG}P.jpg`]: picture('long name'),
    [`${YEAR}/VID_0001.mp4`]: Buffer.from('not really a video'),
    [`${YEAR}/metadata.json`]: Buffer.from('{"title":"Photos from 2023"}'),
    [`${YEAR}/IMG_0002-edited.jpg`]: picture('edited'),
  },
  'takeout-20260406T202814Z-11-002.zip': {
    [`${YEAR}/Screenshot_20231027_123303_Facebook.jpg.supple.json`]: details('first screenshot'),
    [`${YEAR}/${LONG}.json`]: details('long name'),
    [`${YEAR}/IMG_0002.jpg`]: picture('second photo'),
    [`${YEAR}/IMG_0002.jpg.supplemental-metadata.json`]: details('second photo'),
    [`${ALBUM}/IMG_0001.jpg`]: picture('album photo'),
  },
};

const PHOTOS = 7;

describe('google_photos, an export in several parts', () => {
  const dirs: string[] = [];

  /** What one run makes of these zips, given in this order: unpack them, then import what that gives. */
  async function run(zips: Record<string, Record<string, Buffer>>) {
    const dir = await fs.promises.mkdtemp(path.join(tmpdir(), 'gp-parts-'));
    dirs.push(dir);

    for (const [name, entries] of Object.entries(zips)) {
      const zip = new AdmZip();
      Object.entries(entries).forEach(([entry, bytes]) => zip.addFile(entry, bytes));
      await fs.promises.writeFile(path.join(dir, name), zip.toBuffer());
    }

    await unpackArchives(dir, undefined, { deleteArchives: true });

    const emitted: EmittedGraph[] = [];
    const kept: string[] = [];
    const root = path.join(dir, 'Google Photos');
    await allDataSources().find((d) => d.name === 'google_photos')!.newFileImporter!().fileImport(
      {},
      { filename: root, fullPath: root } as DirEntry,
      {
        pipeline: { push: (g: EmittedGraph) => emitted.push(g), keep: (reason: string) => kept.push(reason) },
        timeframe: {},
        log: () => {},
      } as unknown as ImportParams,
    );

    const photos = emitted.map(({ item, edges }) => ({
      file: `${path.basename(path.dirname(item.intermediateLocation!))}/${path.basename(item.intermediateLocation!)}`,
      title: item.metadata.Title,
      time: item.metadata['Timestamp Source'] == null ? item.timestamp!.toISOString() : null,
      place: item.location,
      people: edges!.flatMap(({ to }) => to.entity?.name ?? []),
      edited: edges!.filter(({ relation }) => relation === 'edit').length,
    }));

    return { photos: photos.sort((a, b) => (a.file < b.file ? -1 : 1)), kept };
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it('imports the parts as if Takeout had made one file, in any order', async () => {
    const whole = await run({
      'takeout-20260406T202814Z-001.zip': Object.assign({}, ...Object.values(PARTS)),
    });

    expect(whole.photos).toHaveLength(PHOTOS);
    expect(whole.kept).toEqual([]);
    for (const { file, title, time, place } of whole.photos) {
      expect({ file, title, time, place }).toEqual({
        file,
        title: expect.any(String),
        time: expect.any(String),
        place: { latitude: 41.9, longitude: 12.5 },
      });
    }
    expect(whole.photos.map(({ file, title }) => [file, title])).toEqual([
      ['Photos from 2023/IMG_0002.jpg', 'second photo'],
      ['Photos from 2023/PXL_20230809_203449253.jpg', 'pixel'],
      ['Photos from 2023/Screenshot_20231027_123303_Facebook(1).jpg', 'second screenshot'],
      ['Photos from 2023/Screenshot_20231027_123303_Facebook.jpg', 'first screenshot'],
      ['Photos from 2023/VID_0001.mp4', 'video'],
      [`Photos from 2023/${LONG}P.jpg`, 'long name'],
      ['Trip to Rome/IMG_0001.jpg', 'album photo'],
    ]);

    expect(await run(PARTS)).toEqual(whole);
    expect(await run(Object.fromEntries(Object.entries(PARTS).reverse()))).toEqual(whole);
  });

  it('counts the photos that come without their details when a part is missing', async () => {
    const { 'takeout-20260406T202814Z-11-001.zip': _missing, ...others } = PARTS;
    const { photos, kept } = await run(others);

    // The Pixel photo has its .json in the missing part. The other two have theirs.
    expect(photos.map(({ file, title }) => [file, title])).toEqual([
      ['Photos from 2023/IMG_0002.jpg', 'second photo'],
      ['Photos from 2023/PXL_20230809_203449253.jpg', undefined],
      ['Trip to Rome/IMG_0001.jpg', 'album photo'],
    ]);
    expect(kept).toEqual(['kept_without_sidecar']);
  });

  it('does not give a photo the details of the (1) beside it', async () => {
    const { 'takeout-20260406T202814Z-11-002.zip': _missing, ...others } = PARTS;
    const { photos, kept } = await run(others);

    expect(photos.map(({ file, title }) => [file, title])).toEqual([
      ['Photos from 2023/PXL_20230809_203449253.jpg', 'pixel'],
      ['Photos from 2023/Screenshot_20231027_123303_Facebook(1).jpg', 'second screenshot'],
      ['Photos from 2023/Screenshot_20231027_123303_Facebook.jpg', undefined],
      ['Photos from 2023/VID_0001.mp4', 'video'],
      [`Photos from 2023/${LONG}P.jpg`, undefined],
    ]);
    expect(kept).toHaveLength(2);
  });

  it('takes no details that could be those of another photo with the same long start', async () => {
    const { photos, kept } = await run({
      'takeout-20260406T202814Z-001.zip': {
        [`${YEAR}/${LONG}P.jpg`]: picture('one'),
        [`${YEAR}/${LONG}Q.jpg`]: picture('other'),
        [`${YEAR}/${LONG}.json`]: details('one of the two'),
      },
    });

    expect(photos.map(({ title }) => title)).toEqual([undefined, undefined]);
    expect(kept).toHaveLength(2);
  });

  it('does not count what Takeout never gives a sidecar: a motion clip and an edited copy', async () => {
    const { photos, kept } = await run({
      'takeout-20260406T202814Z-001.zip': {
        [`${YEAR}/IMG_0003.HEIC`]: picture('still'),
        [`${YEAR}/IMG_0003.HEIC.supplemental-metadata.json`]: details('still'),
        [`${YEAR}/IMG_0003.MP4`]: Buffer.from('clip'),
        [`${YEAR}/IMG_0003-bearbeitet.HEIC`]: picture('edited in German'),
      },
    });

    expect(photos).toHaveLength(3);
    expect(kept).toEqual([]);
  });
});
