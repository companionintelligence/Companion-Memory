import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

/**
 * Dependabot could never update our own @companionintelligence packages. Before `yarn install` it replaces
 * every variable in .yarnrc.yml with the token DUMMYCREDS. Yarn sent that to GitHub Packages, and
 * Dependabot's proxy adds the real login only to a request that has none, so GitHub answered 401.
 * https://github.com/dependabot/dependabot-core/issues/16910
 */
const yarnrc = readFileSync(join(__dirname, '..', '.yarnrc.yml'), 'utf8');

/** `sanitize_yarnrc_content` in Dependabot's yarn_lockfile_updater.rb. */
const asDependabotRewritesIt = (content: string) =>
  content.replace(/"\$\{.*?\}"/g, '"DUMMYCREDS"').replace(/\$\{.*?\}/g, '"DUMMYCREDS"');

const packagesToken = (content: string) =>
  (parse(content) as { npmScopes: Record<string, { npmAuthToken: string }> }).npmScopes.companionintelligence
    .npmAuthToken;

test('Yarn reads the GitHub Packages token from NODE_AUTH_TOKEN, and does without it when it is unset', () => {
  assert.equal(packagesToken(yarnrc), '${NODE_AUTH_TOKEN:-}');
});

test('Dependabot does not swap the GitHub Packages token for a made-up one', () => {
  assert.equal(packagesToken(asDependabotRewritesIt(yarnrc)), '${NODE_AUTH_TOKEN:-}');
});
