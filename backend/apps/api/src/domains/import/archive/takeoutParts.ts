/*
 * The parts of one Google Takeout export.
 *
 * Google splits a larger export into several zips. Each holds a piece of the
 * same `Takeout/` folder, and the small .json with a photo's date, place, title
 * and people can be in another zip than the photo itself. The parts are only
 * complete as one tree, and this is what puts that tree back together.
 */
import { lstat, mkdir, readdir, rename } from 'node:fs/promises';
import path from 'node:path';

import { digestFile } from '../staging/contentDigest';

/**
 * `takeout-20260406T202814Z-001.zip`. Newer exports have one more number, which
 * is not the same in every part: `takeout-20260406T202814Z-11-002.zip`. A
 * browser adds ` (1)` when it already has a file of that name.
 *
 * The web app and the command line tool share no code with the server, so they
 * have their own copy: `groupImportFiles.ts` and `commands/import.ts`.
 */
const TAKEOUT_PART = /^takeout-(\d{8}T\d{6}Z)(?:-\d+)+(?: ?\(\d+\))?\.zip$/i;

/**
 * The export a Takeout zip is a part of (`takeout-20260406T202814Z`), or null
 * for any other file. The name holds the second the export was made, so parts
 * with the same one belong together and two exports never share one.
 */
export function takeoutExportOf(filename: string): string | null {
  const madeAt = TAKEOUT_PART.exec(filename)?.[1];

  return madeAt == null ? null : `takeout-${madeAt.toUpperCase()}`;
}

/** Whether a folder has the name {@link takeoutExportOf} gives an export. */
export function isTakeoutExport(folder: string): boolean {
  return takeoutExportOf(`${folder}-001.zip`) === folder;
}

/** What Takeout leaves of the name of a photo's .json, before its number and `.json`. */
export const SIDECAR_NAME_LENGTH = 46;

/**
 * `IMG_0001(2).jpg` as the name the photo had and the number Takeout added
 * because the folder already held a file of that name.
 */
export function splitNumber(filename: string): { name: string; number: string } {
  const match = /^(.+)(\(\d+\))(\.[^.]+)$/.exec(filename);

  return match == null
    ? { name: filename, number: '' }
    : { name: `${match[1]}${match[3]}`, number: match[2] };
}

/**
 * The names Takeout can give the .json of the photo or video `filename`.
 *
 * It is the name of the file, in newer exports with `.supplemental-metadata`
 * after it, cut at 46 characters: `Screenshot_20231027_123303_Facebook.jpg.supple.json`.
 * The number of a second file with the same name comes after the cut:
 * `IMG_0001(1).jpg` has `IMG_0001.jpg.supplemental-metadata(1).json`.
 */
export function sidecarNames(filename: string): string[] {
  const cut = (name: string, number: string): string[] =>
    [`${name}.supplemental-metadata`, name].map(
      (full) => `${full.slice(0, SIDECAR_NAME_LENGTH)}${number}.json`,
    );
  const { name, number } = splitNumber(filename);

  // The `(1)` can also be part of the name the photo always had. A cut that
  // takes it off would leave the .json of the first file, so not then.
  return number !== '' && filename.length <= SIDECAR_NAME_LENGTH
    ? [...cut(filename, ''), ...cut(name, number)]
    : cut(name, number);
}

/**
 * Move everything in `from` into `to`, as if both had come in one archive.
 *
 * A folder both have becomes one folder. A file both have is kept once when it
 * is the same file. When it is another one it gets the next free number, as
 * Takeout does with a second file of one name, and the .json that came with it
 * follows, so that it is not read as the details of the first one.
 *
 * Moves rather than copies, so it needs no room of its own. After an attempt
 * that was cut off, doing it again ends in the same tree. What stays in `from`
 * is empty folders and files that `to` has already.
 */
export async function mergeFolder(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });

  // Photos before the .json files, because a photo decides the name of its own.
  // By name, so that the outcome never depends on the order a disk lists them in.
  const isJson = (name: string): number => (name.toLowerCase().endsWith('.json') ? 1 : 0);
  const entries = (await readdir(from, { withFileTypes: true })).sort(
    (a, b) => isJson(a.name) - isJson(b.name) || (a.name < b.name ? -1 : 1),
  );
  const sidecarNow = new Map<string, string>();

  for (const entry of entries) {
    const source = path.join(from, entry.name);
    const wanted = sidecarNow.get(entry.name) ?? entry.name;

    // `unzip` can leave a second copy of an accented name, in bytes that are not
    // UTF-8 (see repairEntryNames.ts). No path leads to it, for an importer either.
    if (!(await isThere(source))) {
      continue;
    }

    for (let number = 0; ; number += 1) {
      const name = number === 0 ? wanted : withNumber(wanted, number);
      const target = path.join(to, name);
      const there = await lstat(target).catch(() => null);

      if (there == null) {
        await rename(source, target);
      } else if (entry.isDirectory() && there.isDirectory()) {
        await mergeFolder(source, target);
      } else if (!entry.isFile() || !there.isFile() || !(await isSameFile(source, target))) {
        continue;
      }

      if (name !== entry.name) {
        for (const sidecar of sidecarNames(entry.name)) {
          sidecarNow.set(sidecar, sidecarNames(name)[0]);
        }
      }

      break;
    }
  }
}

/** Whether this path, which came from a listing of its folder, leads to anything. */
async function isThere(file: string): Promise<boolean> {
  try {
    await lstat(file);

    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }

    throw err;
  }
}

/** `IMG_0001.jpg` as `IMG_0001(1).jpg`, and `IMG_0001.jpg.json` as `IMG_0001.jpg(1).json`. */
function withNumber(filename: string, number: number): string {
  const { name, ext } = path.parse(filename);

  return `${name}(${number})${ext}`;
}

/** The same bytes. A file too big to be read for this counts as another one, so both are kept. */
async function isSameFile(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([lstat(a), lstat(b)]);

  if (first.size !== second.size) {
    return false;
  }

  const digest = await digestFile(a);

  return digest != null && digest.sha256 === (await digestFile(b))?.sha256;
}
