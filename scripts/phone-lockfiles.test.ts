import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * The phone apps sit outside the Yarn workspaces, each with its own yarn.lock, and take the plugins in
 * frontend/packages through `portal:`. Their locks copy each plugin's dependency and peer ranges, so a
 * bump to a plugin's package.json (Dependabot's, at the root) leaves both locks stale. The next
 * `yarn install --immutable` there fails with YN0028, and only the phone builds run it: v2026.12.22
 * failed both phone apps that way, after its server images were out.
 *
 * phone-yarn-locks.yml updates both locks on Dependabot's pull requests. To fix a failure here by hand:
 * `yarn install --mode=update-lockfile` in frontend/apps/ios and frontend/apps/android, and commit both.
 */
const ROOT = join(__dirname, '..');

type Ranges = Record<string, string>;

/** Each `portal:` package in a lock: its path from the app, and the ranges the lock holds for it. */
function portalEntries(
  lock: string,
): Array<{ path: string; ranges: { dependencies: Ranges; peerDependencies: Ranges } }> {
  return lock
    .split('\n\n')
    .map((block) => ({ block, path: /^"[^"]+@portal:([^:"]+)::/.exec(block.trimStart())?.[1] }))
    .filter((entry): entry is { block: string; path: string } => entry.path !== undefined)
    .map(({ block, path }) => {
      const ranges = { dependencies: {} as Ranges, peerDependencies: {} as Ranges };
      let section: Ranges | undefined;

      for (const line of block.split('\n')) {
        const heading = /^ {2}(\w+):/.exec(line)?.[1];
        const [, name, range] = /^ {4}"?([^":]+)"?: "?([^"]+)"?$/.exec(line) ?? [];

        if (heading) {
          section =
            heading === 'dependencies' || heading === 'peerDependencies' ? ranges[heading] : undefined;
        } else if (section && name && range) {
          section[name] = range.replace(/^npm:/, '');
        }
      }

      return { path, ranges };
    });
}

for (const app of ['ios', 'android']) {
  test(`frontend/apps/${app}/yarn.lock has the ranges its in-repo plugins declare`, () => {
    const appDir = join(ROOT, 'frontend/apps', app);
    const entries = portalEntries(readFileSync(join(appDir, 'yarn.lock'), 'utf8'));
    const manifest = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
    const portals = Object.values({ ...manifest.dependencies, ...manifest.devDependencies } as Ranges)
      .filter((range) => range.startsWith('portal:'))
      .map((range) => range.slice('portal:'.length));

    assert.ok(portals.length > 0, 'the app takes no portal: package, so this test checks nothing');
    assert.deepEqual(entries.map((entry) => entry.path).sort(), portals.sort());

    for (const { path, ranges } of entries) {
      const plugin = JSON.parse(readFileSync(join(appDir, path, 'package.json'), 'utf8'));

      assert.deepEqual(
        ranges,
        { dependencies: plugin.dependencies ?? {}, peerDependencies: plugin.peerDependencies ?? {} },
        `${path}: run \`yarn install --mode=update-lockfile\` in frontend/apps/${app}`,
      );
    }
  });
}
