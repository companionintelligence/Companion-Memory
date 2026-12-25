import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

/**
 * The database image takes PostgreSQL from its base image and the extensions from packages built for one
 * PostgreSQL major. #4032 moved only the base image, from 18.6 to 19.0. The image still built, but the
 * server did not start: `could not access file "timescaledb"`.
 *
 * Moving the packages as well would not be enough. The new image refuses to start on a data folder that an
 * older major wrote, and that folder holds everything an installed copy remembers. A new major needs a
 * migration for installed copies first.
 */
const ROOT = join(__dirname, '..');
const IMAGE_DIR = 'infrastructure/database';

test('the extensions in the database image are built for its PostgreSQL major', () => {
  const dockerfile = readFileSync(join(ROOT, IMAGE_DIR, 'Dockerfile'), 'utf8');
  const major = /^FROM postgres:(\d+)\./m.exec(dockerfile)?.[1];
  const packages = [...dockerfile.matchAll(/^\s*((?:timescaledb-2-)?postgresql-(\d+)\S*)/gm)];

  assert.ok(major, 'no pinned postgres base image found');
  assert.ok(packages.length >= 3, 'expected PostGIS, pgvector and TimescaleDB packages');

  for (const [, name, builtFor] of packages) {
    assert.equal(builtFor, major, `${name} does not fit the postgres:${major} base image`);
  }
});

test('Dependabot does not propose a new PostgreSQL major for the database image', () => {
  const { updates } = parse(readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8')) as {
    updates: Array<{
      'package-ecosystem': string;
      directory?: string;
      ignore?: Array<{ 'dependency-name': string; 'update-types'?: string[] }>;
    }>;
  };
  const entry = updates.find(
    (update) => update['package-ecosystem'] === 'docker' && update.directory === `/${IMAGE_DIR}`,
  );
  const rule = entry?.ignore?.find((ignored) => ignored['dependency-name'] === 'postgres');

  assert.deepEqual(rule?.['update-types'], ['version-update:semver-major']);
});
