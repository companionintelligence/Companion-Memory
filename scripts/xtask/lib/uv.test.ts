import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { parseUvVersion, readUvVersion } from './uv';

const ROOT = path.join(__dirname, '../../..');

test('parseUvVersion reads the pin out of [tool.uv]', () => {
  const toml = `[tool.uv]\nrequired-version = ">=0.9.17"\n\n[tool.uv.workspace]\nmembers = []\n`;

  assert.equal(parseUvVersion(toml), '0.9.17');
});

test('parseUvVersion returns empty when the field is absent', () => {
  assert.equal(parseUvVersion('[tool.uv.workspace]\nmembers = []\n'), '');
});

// `required-version` is a floor so that Dependabot's newer uv can run. setup-uv takes the newest version a
// range allows unless told otherwise, which would put CI on a different uv than the images.
test('every workflow installs the uv version the images use', () => {
  assert.match(readUvVersion(ROOT), /^\d+\.\d+\.\d+$/);

  const workflows = path.join(ROOT, '.github/workflows');
  const steps = fs
    .readdirSync(workflows)
    .filter((file) => file.endsWith('.yml'))
    .flatMap((file) =>
      fs
        .readFileSync(path.join(workflows, file), 'utf8')
        .split(/^ *- (?=name:|uses:)/m)
        .filter((step) => step.includes('uses: astral-sh/setup-uv@'))
        .map((step) => ({ file, lowest: /^ *resolution-strategy: lowest$/m.test(step) })),
    );

  assert.ok(steps.length > 0, 'no workflow uses setup-uv, so this test checks nothing');
  assert.deepEqual(
    steps.filter((step) => !step.lowest),
    [],
  );
});
