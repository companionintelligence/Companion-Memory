/**
 * Git for Windows writes CRLF on checkout unless .gitattributes says otherwise. The format check then fails on
 * every file, and an image built from that checkout stops with "no such file or directory" as soon as it
 * starts: its entrypoint begins with `#!/bin/sh` plus a carriage return, a program that doesn't exist.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

/** Every tracked text file that keeps no line endings of its own (`-text`), as `git ls-files --eol` lists it. */
function textFiles() {
  const listed = execFileSync('git', ['ls-files', '-z', '--eol'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  return listed
    .split('\0')
    .map((line) => /^i\/(\S*)\s+w\/(\S*)\s+attr\/(.*?)\s*\t(.*)$/s.exec(line)?.slice(1) ?? [])
    .map(([stored, here, attributes, file]) => ({ stored, here, attributes, file }))
    .filter(({ stored, attributes }) => /^(lf|crlf|mixed)$/.test(stored) && !attributes.includes('-text'));
}

/** What a file has to have: batch files are read by cmd.exe, everything else also by programs on Linux. */
const wanted = (file: string) => (file.endsWith('.bat') ? 'crlf' : 'lf');

test('Git checks every text file out with LF, on Windows too', () => {
  const files = textFiles();
  assert.ok(files.length > 5000, `only ${files.length} text files found`);

  const uncovered = files.filter(({ file, attributes }) => !attributes.includes(`eol=${wanted(file)}`));

  assert.deepEqual(
    uncovered.slice(0, 20).map(({ file }) => file),
    [],
    `${uncovered.length} files have no line-ending rule in .gitattributes`,
  );
});

test('no text file has CRLF line endings in this checkout', () => {
  // The rule doesn't touch a file that is stored with CRLF, nor one that was checked out before the rule.
  const wrong = textFiles().filter(({ file, here }) => wanted(file) === 'lf' && /crlf|mixed/.test(here));

  assert.deepEqual(
    wrong.slice(0, 20).map(({ file, here }) => `${file}: ${here}`),
    [],
    `${wrong.length} files. New ones: git add --renormalize <file>. Everything, in an old clone: clone again`,
  );
});
