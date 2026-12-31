import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { WINDOWS_BASH } from './stand-ins';

// Run from the repository root, as the root `yarn test` does.
const repo = process.cwd();
const script = path.join(repo, 'scripts/spec/install-quint.sh');
const BASH = WINDOWS_BASH ?? 'bash';

/** What the script reads out of spec-check.yml, without installing anything. */
function pins(): Record<string, string> {
  const out = execFileSync(BASH, [script, '--print-pins'], { encoding: 'utf8' });

  return Object.fromEntries(
    out
      .trim()
      .split('\n')
      .map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]),
  );
}

describe('scripts/spec/install-quint.sh', () => {
  // A template upgrade can reword the workflow's install step. The script must then stop,
  // so this fails first, rather than reading a pin that is not the one CI uses.
  it('reads every pin out of spec-check.yml, and each matches what the workflow says', () => {
    const workflow = readFileSync(path.join(repo, '.github/workflows/spec-check.yml'), 'utf8');
    const read = pins();

    assert.match(read.QUINT_VERSION, /^\d+\.\d+\.\d+$/);
    assert.match(read.QUINT_EVALUATOR_VERSION, /^v\d+\.\d+\.\d+$/);
    assert.match(read.QUINT_INTEGRITY, /^sha512-[A-Za-z0-9+/=]{86,}$/);
    assert.match(read.QUINT_EVALUATOR_SHA256, /^[0-9a-f]{64}$/);

    assert.ok(workflow.includes(`QUINT_VERSION: "${read.QUINT_VERSION}"`));
    assert.ok(workflow.includes(`QUINT_EVALUATOR_VERSION: "${read.QUINT_EVALUATOR_VERSION}"`));
    assert.ok(workflow.includes(`"@informalsystems/quint@\${QUINT_VERSION}" "${read.QUINT_INTEGRITY}"`));
    assert.ok(workflow.includes(`echo "${read.QUINT_EVALUATOR_SHA256}  $archive"`));
  });

  it('refuses an argument it does not know', () => {
    assert.throws(
      () => execFileSync(BASH, [script, '--bogus'], { encoding: 'utf8', stdio: 'pipe' }),
      /unknown argument --bogus/,
    );
  });
});
