/**
 * Git for Windows writes CRLF on checkout unless .gitattributes says otherwise. A script then starts with
 * `#!/bin/sh` plus a carriage return, a program that doesn't exist, and an image built from that checkout stops
 * with "no such file or directory" as soon as it starts.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = process.cwd();

function git(args: string[], input = ''): string[] {
  const result = spawnSync('git', args, { cwd: ROOT, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);

  return result.stdout.split('\0').slice(0, -1);
}

/** Dockerfiles, compose files, env files and what else a container, make or Overmind reads. */
const READ_ON_LINUX =
  /(^|\/)(Dockerfile[^/]*|\.dockerignore|docker-compose[^/]*\.yml|\.env\.[^/]+|[^/]+\.env|Makefile|Procfile[^/]*)$|^(\.husky|infrastructure|backend\/apps\/api\/bin)\//;

function runsOnLinux(file: string): boolean {
  if (file.endsWith('.sh') || READ_ON_LINUX.test(file)) {
    return true;
  }

  // A script without an extension says what it is in its first line.
  return (
    !path.basename(file).includes('.') && fs.readFileSync(path.join(ROOT, file), 'latin1').startsWith('#!')
  );
}

test('Git checks out everything that Bash or a container reads with LF, on Windows too', () => {
  const files = git(['ls-files', '-z']).filter(runsOnLinux);
  assert.ok(files.length > 80, `only ${files.length} files found`);

  // Three fields per file: its path, `eol` and the value.
  const attributes = git(['check-attr', '-z', '--stdin', 'eol'], files.join('\0'));
  const uncovered = files.filter((_, index) => attributes[index * 3 + 2] !== 'lf');
  assert.deepEqual(uncovered, [], 'add these to .gitattributes with eol=lf');

  // `i/` is what the repository stores. A file stored with CRLF comes out with CRLF whatever the rule says.
  const stored = git(['ls-files', '-z', '--eol', '--', ...files]);
  const withCarriageReturns = stored.filter((line) => /^i\/(crlf|mixed)/.test(line));
  assert.deepEqual(withCarriageReturns, [], 'store these with LF: git add --renormalize <file>');
});
