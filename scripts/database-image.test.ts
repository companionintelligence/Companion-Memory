import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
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
 *
 * Dependabot proposed 19.0 a second time (#4053) although a rule against it was on main. The file held the
 * same TypeScript rule twice, and Dependabot rejects the whole file for that, so no new rule in it counted.
 */
const ROOT = join(__dirname, '..');
const IMAGE_DIR = 'infrastructure/database';

const dockerfile = readFileSync(join(ROOT, IMAGE_DIR, 'Dockerfile'), 'utf8');
const major = /^FROM postgres:(\d+)\./m.exec(dockerfile)?.[1];

test('the extensions in the database image are built for its PostgreSQL major', () => {
  const packages = [...dockerfile.matchAll(/^\s*((?:timescaledb-2-)?postgresql-(\d+)\S*)/gm)];

  assert.ok(major, 'no pinned postgres base image found');
  assert.ok(packages.length >= 3, 'expected PostGIS, pgvector and TimescaleDB packages');

  for (const [, name, builtFor] of packages) {
    assert.equal(builtFor, major, `${name} does not fit the postgres:${major} base image`);
  }
});

const { updates } = parse(readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8')) as {
  updates: Array<{
    'package-ecosystem': string;
    directory?: string;
    ignore?: Array<{ 'dependency-name': string; versions?: string[] }>;
  }>;
};

test('no Dependabot entry holds the same ignore rule twice, which makes Dependabot reject the file', () => {
  for (const { 'package-ecosystem': ecosystem, directory, ignore = [] } of updates) {
    const rules = ignore.map((rule) => `${rule['dependency-name']} ${JSON.stringify(rule.versions ?? [])}`);

    assert.deepEqual(
      rules.filter((rule, index) => rules.indexOf(rule) !== index),
      [],
      `${ecosystem} ${directory}`,
    );
  }
});

test('Dependabot does not propose a new PostgreSQL major for the database image', () => {
  const entry = updates.find(
    (update) => update['package-ecosystem'] === 'docker' && update.directory === `/${IMAGE_DIR}`,
  );
  const rule = entry?.ignore?.find((ignored) => ignored['dependency-name'] === 'postgres');

  assert.deepEqual(rule?.versions, [`>=${Number(major) + 1}`]);
});

/**
 * The database suites, the consent gate and the restore drill run on a published release of this image,
 * pinned in three workflows. The pin stayed at 2026.8.20 (PostgreSQL 18.4) until 2026.12.29.1 shipped 18.7,
 * with newer TimescaleDB, PostGIS and pgvector, and nothing said that the tests ran on versions people no
 * longer get.
 *
 * A release runs its tests before it builds its images, so they can't use its own database image. The pin
 * may be this many days older than the newest release. It was 131 days behind when this check came in, so
 * the limit has room for that. Lower it with the next bump.
 */
const MAX_DAYS_BEHIND = 180;

const WORKFLOWS = join(ROOT, '.github/workflows');
const pins = readdirSync(WORKFLOWS).flatMap((file) =>
  [...readFileSync(join(WORKFLOWS, file), 'utf8').matchAll(/\/companion\/database:(\S+)/g)].map(
    ([, tag]) => ({ file, tag }),
  ),
);

/** Every release has its notes in docs/release-notes, from the one after 2026.12.29.1 on. */
const releases = [
  '2026.12.29.1',
  ...readdirSync(join(ROOT, 'docs/release-notes')).flatMap(
    (file) => /^(\d{4}(?:\.\d+){2,3})\.md$/.exec(file)?.[1] ?? [],
  ),
];

/** A version is its release date: 2026.12.29, or 2026.12.29.1 for a re-cut. */
const dayOf = (version: string): number => {
  const [year, month, day] = version.split('.').map(Number);

  return Date.UTC(year, month - 1, day) / 86_400_000;
};

test('every workflow that tests against a database pins the same image', () => {
  assert.ok(pins.length >= 4, `expected the four known pins, found ${pins.length}`);

  for (const { file, tag } of pins) {
    assert.equal(tag, pins[0].tag, `${file} pins another database image than ${pins[0].file}`);
  }
});

test('the database image the tests run on is not far behind the newest release', () => {
  const newest = Math.max(...releases.map(dayOf));

  for (const { file, tag } of pins) {
    const behind = newest - dayOf(tag);

    assert.ok(
      behind <= MAX_DAYS_BEHIND,
      `${file} tests against database:${tag}, ${behind} days older than the newest release. Move every pin to the ` +
        'newest database image (the comment above the pin in ci.yml has the command) and run those workflows on it.',
    );
  }
});
