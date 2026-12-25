/*
 * A Google Photos export that Takeout split into several zips. The made-up
 * export here has the names Takeout really gives: a sidecar cut at 46
 * characters, a second file with a `(1)`, an album that is in every part, and
 * a photo whose sidecar is in another zip.
 */
import fs from 'node:fs';
import path from 'node:path';

import AdmZip from 'adm-zip';

/** Zip name, then entry name, then bytes. */
export type TakeoutZips = Record<string, Record<string, Buffer>>;

export const YEAR = 'Takeout/Google Photos/Photos from 2023';
export const ALBUM = 'Takeout/Google Photos/Trip to Rome';
export const LONG = 'original_1d4caa6f-16c6-4c3d-901b-9387de10e528_';

/** A picture nobody can open, with bytes of its own. None of them has a date inside. */
export const picture = (name: string): Buffer =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(name)]);

let minute = 0;

/** What Takeout writes beside a photo. Each gets a minute of its own. */
export const details = (title: string, person?: string): Buffer =>
  Buffer.from(
    JSON.stringify({
      title,
      photoTakenTime: { timestamp: String(1_691_600_000 + 60 * minute++) },
      geoData: { latitude: 41.9, longitude: 12.5, altitude: 20 },
      ...(person == null ? {} : { people: [{ name: person }] }),
    }),
  );

/** The export as Takeout splits it: seven photos and videos, in three zips. */
export const PARTS = {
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
} satisfies TakeoutZips;

/** The same export in one zip. */
export const WHOLE: TakeoutZips = {
  'takeout-20260406T202814Z-001.zip': Object.assign({}, ...Object.values(PARTS)),
};

export async function writeZips(dir: string, zips: TakeoutZips): Promise<void> {
  for (const [name, entries] of Object.entries(zips)) {
    const zip = new AdmZip();

    Object.entries(entries).forEach(([entry, bytes]) => zip.addFile(entry, bytes));
    await fs.promises.writeFile(path.join(dir, name), zip.toBuffer());
  }
}
