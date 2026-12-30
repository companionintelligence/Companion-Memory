/**
 * A release's own notes: scripts/release/release-notes.mjs finds the file written for a version and
 * builds the Release body around it. The release workflows check it before anything is built.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

import {
  BODY_LIMIT,
  main,
  MAX_LENGTH,
  NOTES_DIR,
  notesName,
  readNotes,
  releaseBody,
  SUMMARY,
} from './release/release-notes.mjs';

const ROOT = process.cwd();

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

const steps = (file: string, job: string) =>
  (
    parse(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')) as {
      jobs: Record<string, { steps?: Step[] }>;
    }
  ).jobs[job]?.steps ?? [];

function scratch(t: TestContext, files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }

  return dir;
}

test("a version has its own notes and a re-cut takes its app version's", () => {
  assert.equal(notesName('v2026.12.29'), '2026.12.29.md');
  assert.equal(notesName('2026.12.29.1'), '2026.12.29.md');
  assert.equal(notesName('desktop-v2026.12.29.1'), '2026.12.29.md');
  assert.equal(notesName('1.4.0-rc.1'), '1.4.0-rc.1.md');
  for (const bad of ['', 'README', '../../etc/passwd', '2026.12.18/../x', 'latest']) {
    assert.throws(() => notesName(bad), /need a version/, bad);
  }
});

test("another release's notes don't count and empty or long ones stop the run", (t) => {
  const dir = scratch(t, {
    '2026.12.5.md': '## What changed\n\n- Old news\n',
    '1.0.0.md': ' \n',
    '1.0.1.md': 'x'.repeat(MAX_LENGTH + 1),
    '1.0.2.md': `${'é'.repeat(MAX_LENGTH)}\n`,
  });
  assert.equal(readNotes('2026.12.5', dir), '## What changed\n\n- Old news');
  assert.throws(
    () => readNotes('2026.12.29', dir),
    /No release notes for this version\. Write docs\/release-notes\/2026\.12\.29\.md \(docs\/release-notes\/README\.md says how\)/,
  );
  assert.throws(() => readNotes('1.0.0', dir), /1\.0\.0\.md is empty/);
  assert.throws(() => readNotes('1.0.1', dir), /has 10001 characters/);
  assert.equal([...readNotes('1.0.2', dir)].length, MAX_LENGTH);
});

test('the Release opens with the notes and folds the list of pull requests under them', () => {
  const generated =
    "## What's Changed\n* Fix the map by @a in #1\n\n**Full Changelog**: https://x/compare/a...b\n";
  const body = releaseBody({
    notes: '- New map\n',
    platforms: 'Platforms in this release:\n\n- Linux\n',
    generated,
  });
  assert.equal(
    body,
    [
      '- New map',
      '',
      'Platforms in this release:',
      '',
      '- Linux',
      '',
      '<details>',
      `<summary>${SUMMARY}</summary>`,
      '',
      "## What's Changed",
      '* Fix the map by @a in #1',
      '',
      '**Full Changelog**: https://x/compare/a...b',
      '',
      '</details>',
      '',
    ].join('\n'),
  );
  assert.equal(releaseBody({ notes: '- New map', generated: ' \n' }), '- New map\n');
});

test('a list of pull requests too long for GitHub is cut at a line and keeps its link', () => {
  const link = '**Full Changelog**: https://x/compare/a...b';
  const lines = Array.from({ length: 4000 }, (_, i) => `* Change number ${i} by @someone in #${i}`);
  const body = releaseBody({ notes: '- Notes', generated: `${lines.join('\n')}\n\n${link}` });
  assert.ok(body.length <= BODY_LIMIT, String(body.length));
  assert.ok(body.startsWith('- Notes\n\n<details>'));
  assert.ok(body.endsWith(`stops here.\n\n${link}\n\n</details>\n`));
  const kept = body.split('\n').filter((line) => line.startsWith('* Change number'));
  assert.ok(kept.length > 100 && kept.length < lines.length);
  assert.ok(lines.includes(kept.at(-1) ?? ''), 'the last line kept is whole');
});

test('the command checks the notes or writes a Release body, but nothing when it fails', (t) => {
  const dir = scratch(t, { '1.2.3.md': '- One\n', 'gen.md': '* PR\n', 'platforms.md': '- Linux\n' });
  const lines: string[] = [];
  const say = (line: string) => void lines.push(line);

  assert.equal(main(['1.2.3'], say, dir), 0);
  assert.equal(lines.at(-1), '- One');

  const out = join(dir, 'out', 'notes.md');
  const gen = join(dir, 'gen.md');
  assert.equal(
    main(['1.2.3', '--generated', gen, '--platforms', join(dir, 'platforms.md'), '--out', out], say, dir),
    0,
  );
  assert.match(readFileSync(out, 'utf8'), /^- One\n\n- Linux\n\n<details>\n[\s\S]*\* PR\n\n<\/details>\n$/);

  const missing = join(dir, 'missing.md');
  assert.equal(main(['1.2.4', '--generated', gen, '--out', missing], say, dir), 1);
  assert.match(lines.at(-1) ?? '', /^::error::No release notes for this version/);
  assert.equal(existsSync(missing), false);

  for (const usage of [
    [],
    ['1.2.3', '--out', out],
    ['1.2.3', '--generated', gen],
    ['1.2.3', '--platforms', gen],
    ['1.2.3', '--generated', gen, '--out'],
    ['1.2.3', '--generated', gen, '--generated', gen, '--out', out],
    ['1.2.3', '--notes', gen],
  ]) {
    assert.equal(main(usage, say, dir), 2, usage.join(' '));
  }
});

test('run as the workflows run it, with no dependencies installed', () => {
  const run = (args: string[]) =>
    spawnSync(process.execPath, ['scripts/release/release-notes.mjs', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: {},
    });
  const missing = run(['1999.1.1']);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(
    missing.stdout,
    /^::error::No release notes for this version\. Write docs\/release-notes\/1999\.1\.1\.md/,
  );
  assert.equal(run([]).status, 2);
});

test('every notes file in the repository can go on a Release', () => {
  const names = readdirSync(NOTES_DIR).filter((name) => name !== 'README.md');
  for (const name of names) {
    assert.match(name, /\.md$/);
    assert.equal(notesName(name.replace(/\.md$/, '')), name);
    readNotes(name.replace(/\.md$/, ''));
  }
});

test('release.yml checks the notes in its first job (dry runs included) and both Releases open with them', () => {
  const plan = steps('release.yml', 'plan');
  const at = (name: string) => plan.findIndex((s) => s.name === name);
  const check = plan[at('Check the release notes')];
  assert.ok(at('Version') < at('Check the release notes'));
  assert.ok(at('Check the release notes') < at('Create the desktop tag'));
  assert.equal(check?.if, undefined);
  assert.equal(check?.env?.VERSION, '${{ steps.version.outputs.version }}');
  assert.equal(check?.run, 'node scripts/release/release-notes.mjs "${VERSION}"');

  const server = steps('release.yml', 'github-release');
  const checkout = server.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.match(String(checkout?.with?.['sparse-checkout']), /docs\/release-notes/);
  const create = server.at(-1)?.run ?? '';
  assert.match(create, /releases\/generate-notes/);
  assert.match(
    create,
    /release-notes\.mjs "\$\{VERSION\}" --generated "\$\{RUNNER_TEMP\}\/generated\.md" --out "\$\{RUNNER_TEMP\}\/notes\.md"/,
  );
  assert.match(create, /--notes-file "\$\{RUNNER_TEMP\}\/notes\.md"/);
  assert.doesNotMatch(create, /--generate-notes/);
});

test('desktop-release.yml checks the notes before it builds and opens its Release with them', () => {
  const version = steps('desktop-release.yml', 'version');
  const check = version.find((s) => s.name === 'Check the release notes');
  assert.equal(
    check?.if,
    "needs.verify-desktop-build-passed.outputs.live == 'true' && steps.stamp.outputs.update_feed == 'production'",
  );
  assert.equal(check?.env?.VERSION, '${{ steps.v.outputs.version }}');
  assert.equal(check?.run, 'node scripts/release/release-notes.mjs "${VERSION}"');
  assert.ok(version.findIndex((s) => s.id === 'stamp') < version.indexOf(check as Step));

  const release = steps('desktop-release.yml', 'release');
  const checkout = release.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.match(String(checkout?.with?.['sparse-checkout']), /docs\/release-notes/);
  const create = release.find((s) => s.name === 'Create release')?.run ?? '';
  assert.match(create, /releases\/generate-notes/);
  assert.match(
    create,
    /release-notes\.mjs "\$\{VERSION\}" --platforms "\$\{RUNNER_TEMP\}\/platforms\.md" --generated "\$\{RUNNER_TEMP\}\/generated\.md" --out "\$\{RUNNER_TEMP\}\/notes\.md"/,
  );
  assert.doesNotMatch(create, /--generate-notes/);
});
