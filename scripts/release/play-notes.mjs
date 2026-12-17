#!/usr/bin/env node
// The "What's new" text Google Play shows for one phone release. It is kept in
// scripts/release/play-notes/<app version>.txt, one file per release, so notes left over from the
// last release can't go out with this one. scripts/play-notes.test.ts covers the rules.
//
//   node scripts/release/play-notes.mjs 2026.12.18                # check the notes
//   node scripts/release/play-notes.mjs 2026.12.18 <directory>    # and write them for the upload
//
// release.yml checks them before anything is published, mobile-release.yml before an Android build
// that uploads. r0adkll/upload-google-play reads <directory>/whatsnew-<language>.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { appVersion, isNumericVersion, stripPrefix } from './release-plan.mjs';

export const NOTES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'play-notes');
export const LANGUAGE = 'en-US';
// Play refuses longer notes, and only at the upload, after the build.
export const MAX_LENGTH = 500;

const VERSION = /^\d+(\.\d+){1,3}(-[0-9A-Za-z][0-9A-Za-z.]*)?$/;

// A re-cut such as 2026.12.18.1 ships an app numbered 2026.12.18, so it takes that version's notes.
export function notesName(version) {
  const v = stripPrefix(version);
  if (!VERSION.test(v)) {
    throw new Error(`Play notes need a version such as 2026.12.18, not ${v || 'an empty one'}`);
  }

  return `${isNumericVersion(v) ? appVersion(v) : v}.txt`;
}

export function readNotes(version, dir = NOTES_DIR) {
  const name = notesName(version);
  const shown = `scripts/release/play-notes/${name}`;
  let text;
  try {
    text = readFileSync(join(dir, name), 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }

    throw new Error(
      `No Play release notes for this version. Write ${shown} (${MAX_LENGTH} characters at most) and release from a commit that has it.`,
      { cause: error },
    );
  }

  if (!text) {
    throw new Error(`${shown} is empty.`);
  }

  const length = [...text].length;
  if (length > MAX_LENGTH) {
    throw new Error(`${shown} has ${length} characters. Play takes ${MAX_LENGTH} at most.`);
  }

  return text;
}

export function main(argv, out = console.log, dir = NOTES_DIR) {
  const [version, target, ...rest] = argv;
  if (!version || rest.length > 0) {
    out('usage: play-notes.mjs <version> [directory to write whatsnew-<language> to]');

    return 2;
  }

  try {
    const text = readNotes(version, dir);
    if (target) {
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, `whatsnew-${LANGUAGE}`), text);
    }

    out(text);
  } catch (error) {
    out(`::error::${error.message}`);

    return 1;
  }

  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
