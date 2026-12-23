/**
 * Play's release notes: scripts/release/play-notes.mjs finds the notes written for a version, and the
 * release workflows have to check them before anything is published and send them with the upload.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

import { LANGUAGE, main, MAX_LENGTH, NOTES_DIR, notesName, readNotes } from './release/play-notes.mjs';

const ROOT = process.cwd();

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

const steps = (file: string, job: string) =>
  (
    parse(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')) as {
      jobs: Record<string, { steps?: Step[] }>;
    }
  ).jobs[job]?.steps ?? [];

function notesDir(t: TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'play-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }

  return dir;
}

test("a version has its own notes, and a re-cut takes its app version's", () => {
  assert.equal(notesName('v2026.12.18'), '2026.12.18.txt');
  assert.equal(notesName('2026.12.18.1'), '2026.12.18.txt');
  assert.equal(notesName('1.4.0-rc.1'), '1.4.0-rc.1.txt');
  for (const bad of ['', '../../etc/passwd', '2026.12.18/../x', 'latest']) {
    assert.throws(() => notesName(bad), /need a version/, bad);
  }
});

test("another release's notes don't count", (t) => {
  const dir = notesDir(t, { '2026.12.5.txt': '- Old news\n' });
  assert.equal(readNotes('2026.12.5', dir), '- Old news');
  assert.throws(
    () => readNotes('2026.12.18', dir),
    /No Play release notes for this version\. Write scripts\/release\/play-notes\/2026\.12\.18\.txt/,
  );
});

test('empty notes and notes Play would refuse stop the run', (t) => {
  const dir = notesDir(t, {
    '1.0.0.txt': ' \n',
    '1.0.1.txt': 'x'.repeat(MAX_LENGTH + 1),
    '1.0.2.txt': `${'é'.repeat(MAX_LENGTH)}\n`,
  });
  assert.throws(() => readNotes('1.0.0', dir), /1\.0\.0\.txt is empty/);
  assert.throws(() => readNotes('1.0.1', dir), /has 501 characters/);
  assert.equal([...readNotes('1.0.2', dir)].length, MAX_LENGTH);
});

test('the command writes the file the upload action reads, and nothing when it fails', (t) => {
  const dir = notesDir(t, { '1.2.3.txt': '- One\n- Two\n' });
  const target = join(dir, 'out', 'play-notes');
  const lines: string[] = [];
  const say = (line: string) => void lines.push(line);
  assert.equal(main(['1.2.3', target], say, dir), 0);
  assert.deepEqual(readdirSync(target), [`whatsnew-${LANGUAGE}`]);
  assert.equal(readFileSync(join(target, `whatsnew-${LANGUAGE}`), 'utf8'), '- One\n- Two');

  assert.equal(main(['1.2.4', join(dir, 'none')], say, dir), 1);
  assert.match(lines.at(-1) ?? '', /^::error::No Play release notes/);
  assert.equal(readdirSync(dir).includes('none'), false);
  assert.equal(main([], say, dir), 2);
});

test('run as the workflows run it, with no dependencies installed', () => {
  const version =
    readdirSync(NOTES_DIR)
      .sort()
      .at(-1)
      ?.replace(/\.txt$/, '') ?? '';
  const result = spawnSync(process.execPath, ['scripts/release/play-notes.mjs', version], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {},
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('every notes file in the repository can be sent', () => {
  const names = readdirSync(NOTES_DIR);
  assert.ok(names.length > 0);
  for (const name of names) {
    assert.equal(notesName(name.replace(/\.txt$/, '')), name);
    readNotes(name.replace(/\.txt$/, ''));
  }
});

test('release.yml checks the notes before it makes a tag, in a dry run too', () => {
  const plan = steps('release.yml', 'plan');
  const at = (name: string) => plan.findIndex((s) => s.name === name);
  const check = at('Check the Play release notes');
  assert.ok(at('Decide on the phone apps') < check && check < at('Create the desktop tag'));
  assert.equal(plan[check]?.if, "steps.phones.outputs.build == 'true'");
  assert.match(plan[check]?.run ?? '', /^node scripts\/release\/play-notes\.mjs "\$\{APP_VERSION\}"$/);
});

test('mobile-release.yml checks the notes before it builds and sends them with the upload', () => {
  const check = steps('mobile-release.yml', 'version').find((s) => s.name === 'Check the Play release notes');
  assert.equal(check?.if, "steps.gates.outputs.android_upload == 'true'");

  const android = steps('mobile-release.yml', 'android-upload');
  const write = android.findIndex((s) => s.name === 'Write the Play release notes');
  const upload = android.findIndex((s) => s.uses?.startsWith('r0adkll/upload-google-play@'));
  assert.ok(write > -1 && write < upload);
  assert.equal(android[write]?.if, android[upload]?.if);
  assert.match(android[write]?.run ?? '', /play-notes\.mjs "\$NAME" "\$RUNNER_TEMP\/play-notes"$/);
  assert.equal(android[upload]?.with?.whatsNewDirectory, '${{ runner.temp }}/play-notes');
});
