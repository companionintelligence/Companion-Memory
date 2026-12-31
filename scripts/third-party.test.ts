import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * THIRD_PARTY.md has to name every package that this repository asks for, with its licence. This
 * leaves the versions alone, or every pull request from Dependabot would fail here.
 */
const ROW = /^\d+\. \[`(.+?)`\]\(.+?\) .+ — (?:runtime|dev)(?: — (cargo|pypi))?$/gm;
const listed = new Set(
  [...readFileSync('THIRD_PARTY.md', 'utf8').matchAll(ROW)].map(
    ([, name, kind = 'npm']) => `${kind} ${name}`,
  ),
);

function assertListed(kind: string, manifest: string, names: (text: string) => string[]): void {
  const files = execFileSync('git', ['ls-files', '-z', '--', manifest, `*/${manifest}`], { encoding: 'utf8' })
    .split('\0')
    .filter((file) => file && !/(?:^|\/)(?:vendor|\.yarn)\//.test(file));
  assert.ok(files.length > 0, `no ${manifest} found`);
  const missing = files.flatMap((file) =>
    names(readFileSync(file, 'utf8'))
      .filter((name) => !listed.has(`${kind} ${name}`))
      .map((name) => `${name} (${file})`),
  );
  assert.deepEqual(missing, [], 'Add these to THIRD_PARTY.md, under their licence.');
}

test('THIRD_PARTY.md names every npm package', () => {
  assertListed('npm', 'package.json', (text) => {
    const { dependencies, devDependencies } = JSON.parse(text) as Record<string, Record<string, string>>;

    return Object.entries({ ...dependencies, ...devDependencies })
      .filter(([, range]) => !/^(?:workspace|file|link|portal):/.test(range))
      .map(([name, range]) => /^npm:(@?[^@]+)/.exec(range)?.[1] ?? name);
  });
});

test('THIRD_PARTY.md names every Rust crate', () => {
  assertListed('cargo', 'Cargo.toml', (text) =>
    [...text.matchAll(/^\[.*dependencies\]\n((?:(?!\[).*\n?)*)/gm)]
      .flatMap(([, lines]) => lines.split('\n'))
      .filter((line) => !/\bpath = /.test(line))
      .flatMap((line) => /^([\w-]+) *=/.exec(line)?.[1] ?? []),
  );
});

test('NOTICE.md keeps the LGPL package that its generator does not find', () => {
  // The generator reads package.json files only, so running it again would drop this row.
  const notice = readFileSync('NOTICE.md', 'utf8');

  assert.match(notice, /^\d+\. \[`psycopg2-binary`\].*LGPL with exceptions/m);
  assert.doesNotMatch(notice, /Regenerate rather than editing/);
});

test('THIRD_PARTY.md names every Python package', () => {
  assertListed('pypi', 'pyproject.toml', (text) => {
    const tables = text.split(/^(?=\[)/m);
    const table = (name: string) => tables.find((part) => part.startsWith(`[${name}]`)) ?? '';
    const wanted = [
      /^dependencies = \[([^]*?)^\]/m.exec(table('project'))?.[1],
      table('project.optional-dependencies'),
      table('dependency-groups'),
    ].join('\n');

    return [...wanted.matchAll(/^\s*"([\w.-]+)/gm)]
      .map(([, name]) => name.toLowerCase().replace(/[_.]+/g, '-'))
      .filter((name) => !name.startsWith('ci-'));
  });
});
