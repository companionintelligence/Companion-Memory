import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import {
  DEFAULT_BASELINE_PATH,
  MAX_KNOWN_VIOLATIONS,
  validateDepcheckRatchet,
} from './check-depcheck-ratchet.mjs';
import {
  FREE_SELF_TRIGGERED_WORKFLOWS,
  checkGatedWorkflowsInvariant,
  checkMarkdownLinks,
  checkWorkflowReferences,
  runDocsCheck,
} from './docs-check.mjs';

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

test('dependency-cruiser ratchet passes on the committed baseline', () => {
  const baseline = JSON.parse(readFileSync(join(ROOT, DEFAULT_BASELINE_PATH), 'utf8'));
  const result = validateDepcheckRatchet(baseline, { rootDir: ROOT });

  assert.equal(result.ok, true, `Expected clean ratchet, got: ${result.problems.join('; ')}`);
  assert.ok(result.count <= MAX_KNOWN_VIOLATIONS);
});

test('dependency-cruiser ratchet rejects baselines exceeding MAX_KNOWN_VIOLATIONS or missing files', () => {
  const overLimit = Array.from({ length: 5 }, (_, i) => ({
    from: `src/a${i}.ts`,
    to: `src/b${i}.ts`,
    rule: { name: 'no-cross-domain-internals' },
  }));

  const resOver = validateDepcheckRatchet(overLimit, {
    rootDir: ROOT,
    maxViolations: 3,
    checkFilesExist: false,
  });
  assert.equal(resOver.ok, false);
  assert.match(resOver.problems[0], /ceiling is 3/);

  const resMissingFile = validateDepcheckRatchet(
    [
      {
        from: 'src/domains/nonexistent/foo.ts',
        to: 'src/domains/nonexistent/bar.ts',
        rule: { name: 'no-cross-domain-internals' },
      },
    ],
    { rootDir: ROOT, maxViolations: 10, checkFilesExist: true },
  );
  assert.equal(resMissingFile.ok, false);
  assert.ok(resMissingFile.problems.some((p) => p.includes('no longer exists')));
});

test('docs-check passes across all normative documentation in the repository', () => {
  const result = runDocsCheck({ rootDir: ROOT });
  assert.equal(result.ok, true, `Unexpected docs-check failures:\n${result.problems.join('\n')}`);
});

test('docs-check catches broken markdown links and non-existent workflow references', () => {
  const linkProblems = checkMarkdownLinks(
    'docs/README.md',
    'See [broken](./does-not-exist-anywhere.md) and ```\n[ignored](./also-missing.md)\n```',
    ROOT,
  );
  assert.equal(linkProblems.length, 1);
  assert.match(linkProblems[0], /does-not-exist-anywhere\.md/);

  const wfProblems = checkWorkflowReferences(
    'docs/CI.md',
    'Dispatched via `.github/workflows/imaginary-lane.yml` and retired `.github/workflows/pr-gate.yml`.',
    ROOT,
  );
  assert.equal(wfProblems.length, 1);
  assert.match(wfProblems[0], /imaginary-lane\.yml/);

  const gatedProblems = checkGatedWorkflowsInvariant(ROOT);
  assert.deepEqual(gatedProblems, []);
});

test('a CodeQL run uploads what it finds', () => {
  const { jobs } = parse(readFileSync(join(ROOT, '.github/workflows/codeql.yml'), 'utf8'));

  assert.equal(jobs.analyze.permissions['security-events'], 'write');

  // While the repository was private the upload was switched off, so a green run told nobody anything.
  const analyze = jobs.analyze.steps.find((step: { uses?: string }) => step.uses?.includes('/analyze@'));
  assert.equal(analyze.with.upload, undefined);
});

test('the quick checks run on every pull request and in ci.yml, which the release gate reads', () => {
  const read = (name: string) => parse(readFileSync(join(ROOT, '.github/workflows', name), 'utf8'));
  const quick = read('quick-checks.yml');

  // No path filter, so a pull request can't leave the checks out.
  assert.ok('pull_request' in quick.on);
  assert.equal(quick.on.pull_request, null);
  assert.ok('workflow_call' in quick.on);
  assert.deepEqual(Object.keys(quick.jobs), ['typecheck', 'lint', 'python']);

  const call = read('ci.yml').jobs['quick-checks'];
  assert.equal(call.uses, './.github/workflows/quick-checks.yml');
  assert.equal(call.if, undefined);
});

test('only the free workflows may trigger themselves, and only on standard runners', () => {
  assert.deepEqual(
    [...FREE_SELF_TRIGGERED_WORKFLOWS],
    [
      'spec-check.yml',
      'critical-capture.yml',
      'ios-podfile-lock.yml',
      'phone-yarn-locks.yml',
      'quick-checks.yml',
    ],
  );
  const root = mkdtempSync(join(tmpdir(), 'gated-workflows-'));
  try {
    const dir = join(root, '.github/workflows');
    mkdirSync(dir, { recursive: true });
    const workflow = (on: string, runner: string) =>
      [
        'name: x',
        'on:',
        on,
        'permissions:',
        '  contents: read',
        'jobs:',
        '  check:',
        `    runs-on: ${runner}`,
        '    steps:',
        '      - run: true',
        '',
      ].join('\n');
    const selfTriggered = '  workflow_dispatch:\n  pull_request:\n  push:\n    branches: ["main"]';

    writeFileSync(join(dir, 'spec-check.yml'), workflow(selfTriggered, 'ubuntu-24.04'));
    writeFileSync(
      join(dir, 'critical-capture.yml'),
      workflow('  pull_request:\n  schedule:\n    - cron: "17 4 * * *"', 'ubuntu-24.04'),
    );
    writeFileSync(join(dir, 'manual.yml'), workflow('  workflow_dispatch:', 'macos-15'));
    assert.deepEqual(checkGatedWorkflowsInvariant(root), []);

    writeFileSync(join(dir, 'other.yml'), workflow(selfTriggered, 'ubuntu-24.04'));
    const otherProblems = checkGatedWorkflowsInvariant(root);
    assert.equal(otherProblems.length, 1);
    assert.match(otherProblems[0], /other\.yml has an active self-trigger/);
    rmSync(join(dir, 'other.yml'));

    writeFileSync(join(dir, 'spec-check.yml'), workflow(selfTriggered, 'ubuntu-24.04-arm-4core'));
    const runnerProblems = checkGatedWorkflowsInvariant(root);
    assert.equal(runnerProblems.length, 1);
    assert.match(runnerProblems[0], /spec-check\.yml triggers itself.*names ubuntu-24\.04-arm-4core/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('@ci/be-api package.json separates test:unit and fail-loud test:integration (CI_REQUIRE_DB=1)', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'backend/apps/api/package.json'), 'utf8'));
  assert.ok(pkg.scripts['test:unit'], 'expected test:unit script in @ci/be-api');
  assert.ok(pkg.scripts['test:integration'], 'expected test:integration script in @ci/be-api');
  assert.match(pkg.scripts['test:integration'], /\bCI_REQUIRE_DB=1\b/);
  assert.ok(pkg.scripts['depcheck:ratchet'], 'expected depcheck:ratchet script in @ci/be-api');
});
