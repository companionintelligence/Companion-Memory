#!/usr/bin/env node
// What a release says to the people who use it. It is written before the tag, one file per
// release in docs/release-notes/<app version>.md, so the words are reviewed with the code and a
// release can't go out with last time's. docs/release-notes/README.md says how to write one, and
// scripts/release-notes.test.ts covers the rules.
//
//   node scripts/release/release-notes.mjs 2026.12.29          # check the notes
//   node scripts/release/release-notes.mjs 2026.12.29 --generated <file> [--platforms <file>] --out <file>
//
// The second form writes a Release body: the notes, then the desktop Release's list of platforms,
// then GitHub's generated list of merged pull requests, folded under a <details> line.
//
// release.yml checks the notes in its first job (dry runs included) and desktop-release.yml before
// it builds. The server Release and the desktop Release both open with them.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { appVersion, isNumericVersion, stripPrefix } from './release-plan.mjs';

export const NOTES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'release-notes');
// Notes for people, not a changelog. The generated list carries the detail.
export const MAX_LENGTH = 10_000;
// GitHub refuses a Release body longer than this.
export const BODY_LIMIT = 125_000;
export const SUMMARY = 'Every pull request in this release';

const VERSION = /^\d+(\.\d+){1,3}(-[0-9A-Za-z][0-9A-Za-z.]*)?$/;

// A re-cut such as 2026.12.18.1 ships apps numbered 2026.12.18, so it takes that version's notes,
// the same rule scripts/release/play-notes.mjs follows.
export function notesName(version) {
  const v = stripPrefix(version);
  if (!VERSION.test(v)) {
    throw new Error(`Release notes need a version such as 2026.12.18, not ${v || 'an empty one'}`);
  }

  return `${isNumericVersion(v) ? appVersion(v) : v}.md`;
}

export function readNotes(version, dir = NOTES_DIR) {
  const name = notesName(version);
  const shown = `docs/release-notes/${name}`;
  let text;
  try {
    text = readFileSync(join(dir, name), 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }

    throw new Error(
      `No release notes for this version. Write ${shown} (docs/release-notes/README.md says how) and release from a commit that has it.`,
      { cause: error },
    );
  }

  if (!text) {
    throw new Error(`${shown} is empty.`);
  }

  const length = [...text].length;
  if (length > MAX_LENGTH) {
    throw new Error(
      `${shown} has ${length} characters. Keep it to ${MAX_LENGTH}: the list of pull requests follows it.`,
    );
  }

  return text;
}

// The notes first, then what the run adds. A generated list that would take the body past GitHub's
// limit is cut at a line, keeping its "Full Changelog" link.
export function releaseBody({ notes, platforms = '', generated = '' }) {
  const head = [notes.trim(), platforms.trim()].filter(Boolean).join('\n\n');
  let list = generated.trim();
  if (!list) {
    return `${head}\n`;
  }

  const open = `<details>\n<summary>${SUMMARY}</summary>\n\n`;
  const close = '\n\n</details>\n';
  const room = BODY_LIMIT - head.length - 2 - open.length - close.length;
  if (list.length > room) {
    const link = list.split('\n').findLast((line) => line.startsWith('**Full Changelog**')) ?? '';
    const cut = '\n\nThe list is too long for a Release and stops here.' + (link ? `\n\n${link}` : '');
    const kept = list.slice(0, Math.max(0, room - cut.length));
    list = kept.slice(0, Math.max(0, kept.lastIndexOf('\n'))) + cut;
  }

  return `${head}\n\n${open}${list}${close}`;
}

// None, or --generated and --out with --platforms as an extra. Anything else is a mistake.
function options(args) {
  const found = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = /^--(generated|platforms|out)$/.exec(args[i] ?? '')?.[1];
    if (!key || args[i + 1] === undefined || key in found) {
      return null;
    }

    found[key] = args[i + 1];
  }

  const writes = 'out' in found;
  if (writes !== 'generated' in found || (!writes && 'platforms' in found)) {
    return null;
  }

  return found;
}

export function main(argv, out = console.log, dir = NOTES_DIR) {
  const [version, ...rest] = argv;
  const opts = options(rest);
  if (!version || !opts) {
    out('usage: release-notes.mjs <version> [--generated <file> [--platforms <file>] --out <file>]');

    return 2;
  }

  try {
    const notes = readNotes(version, dir);
    if (opts.out) {
      const body = releaseBody({
        notes,
        platforms: opts.platforms ? readFileSync(opts.platforms, 'utf8') : '',
        generated: readFileSync(opts.generated, 'utf8'),
      });
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, body);
    }

    out(notes);
  } catch (error) {
    out(`::error::${error.message}`);

    return 1;
  }

  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
