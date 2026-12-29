#!/usr/bin/env node
/**
 * Opens the Homebrew cask and Scoop manifest PRs for a Memory Desktop Release.
 *
 *   GH_TOKEN=... GH_REPO=owner/repo PACKAGE_MANAGERS_TOKEN=... \
 *     node scripts/release/update-package-managers.mjs desktop-v2026.12.29
 *
 * desktop-release.yml runs it once the Release is out. It takes the universal .dmg and the x64 setup
 * .exe from the Release, with the SHA-256 GitHub keeps for each. For Casks/companion-memory.rb in
 * companionintelligence/homebrew-tap and companion-memory.json in companionintelligence/scoop-bucket
 * it pushes the new version, address and hash to a branch companion-memory-<version> and opens a PR
 * into main titled `companion-memory <version>`, the way homebrew-tap#26 and scoop-bucket#27 were
 * made by hand. It never merges them. Whoever runs the release does, from the links it writes to
 * the step summary.
 *
 * A re-run opens nothing twice. When the branch or the PR is already there it updates them if the
 * Release changed and otherwise says they're open. It never moves either file back to an older
 * version, on main or against a PR for a newer one that is still open. It leaves a file as it is
 * when the Release has nothing for it (a platform that wasn't signed).
 * scripts/package-managers.test.ts covers it.
 *
 * A re-cut such as desktop-v2026.12.29.1 ships files named 2026.12.29. Both files take the tag's
 * version, 2026.12.29.1, so `brew upgrade` and `scoop update` see something new. The cask's address
 * is then written out in full, because its #{version} template can't name a folder and a file that
 * differ; the next release puts the template back.
 *
 * Without PACKAGE_MANAGERS_TOKEN (Contents: Write and Pull requests: Write on both repositories) it
 * changes nothing and says so.
 */
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { compareVersions } from './release-plan.mjs';

export const TAP = { repo: 'companionintelligence/homebrew-tap', path: 'Casks/companion-memory.rb' };
export const BUCKET = { repo: 'companionintelligence/scoop-bucket', path: 'companion-memory.json' };
const BASE = 'main';
const COMMITTER = {
  name: 'github-actions[bot]',
  email: '41898282+github-actions[bot]@users.noreply.github.com',
};

const TAG = /^desktop-v(\d+(?:\.\d+){1,3})$/;

/** The one asset whose name ends with `suffix`, with the version in its name. */
export function findAsset(release, suffix) {
  const found = (release.assets ?? []).filter((asset) => asset.name.endsWith(suffix));
  if (found.length > 1) {
    throw new Error(
      `${release.tag_name} has ${found.length} files ending ${suffix}: ${found.map((a) => a.name).join(', ')}`,
    );
  }

  const [asset] = found;
  if (!asset) {
    return null;
  }

  const fileVersion = /_(\d+(?:\.\d+)+)_/.exec(asset.name)?.[1];
  if (!fileVersion) {
    throw new Error(`Can't read a version in ${asset.name}.`);
  }

  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '')?.[1] ?? null;

  return { name: asset.name, url: asset.browser_download_url, fileVersion, sha256 };
}

function replaceOne(text, pattern, value, what) {
  const count = [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].length;
  if (count !== 1) {
    throw new Error(`Expected one ${what}, found ${count}. The file has a shape this script doesn't know.`);
  }

  return text.replace(pattern, (_, before) => `${before}${value}`);
}

export const caskVersion = (text) => /^\s*version\s+"([^"]+)"/m.exec(text)?.[1] ?? null;

/** The cask at `version`. `url` is the .dmg's own address. */
export function updateCask(text, { version, fileVersion, url, sha256 }) {
  // A Ruby string: #{version} is filled in by Homebrew.
  const address = fileVersion === version ? url.replaceAll(version, '#{version}') : url;
  let out = replaceOne(text, /^(\s*version\s+)"[^"]*"/m, `"${version}"`, 'version line');
  out = replaceOne(out, /^(\s*sha256\s+)"[^"]*"/m, `"${sha256}"`, 'sha256 line');
  out = replaceOne(out, /^(\s*url\s+)"[^"]*"/m, `"${address}"`, 'url line');

  return out;
}

export const scoopVersion = (text) => JSON.parse(text).version ?? null;

/** The Scoop manifest at `version`. `url` is the setup .exe's own address. */
export function updateScoop(text, { version, url, sha256 }) {
  const address = `${url}#/dl.exe`;
  let out = replaceOne(text, /^(\s*"version":\s*)"[^"]*"/m, `"${version}"`, '"version"');
  out = replaceOne(out, /^(\s*"hash":\s*)"[^"]*"/m, `"${sha256}"`, '"hash"');
  // The installer's address, not autoupdate's template, which says $version.
  out = replaceOne(
    out,
    /^(\s*"url":\s*)"(?![^"]*\$version)[^"]*-setup\.exe#\/dl\.exe"/m,
    `"${address}"`,
    'installer "url"',
  );
  const parsed = JSON.parse(out);
  const x64 = parsed.architecture?.['64bit'];
  if (parsed.version !== version || x64?.url !== address || x64?.hash !== sha256) {
    throw new Error(
      'The Scoop manifest did not take the new version, address and hash where Scoop reads them.',
    );
  }

  return out;
}

async function api(method, path, { token, body } = {}) {
  const response = await fetch(`https://api.github.com/${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'release-workflow',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const error = new Error(
      `${method} ${path} answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );
    error.status = response.status;
    throw error;
  }

  return response.json();
}

/** A GET that may find nothing: null for a 404. */
async function find(call, path, options) {
  try {
    return await call('GET', path, options);
  } catch (err) {
    if (err?.status === 404) {
      return null;
    }

    throw err;
  }
}

// GitHub has kept a digest for every Release file since mid 2025. Older ones are hashed here.
async function hashDownload(url) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Downloading ${url} answered ${response.status}.`);
  }

  const hash = createHash('sha256');
  for await (const chunk of response.body) {
    hash.update(chunk);
  }

  return hash.digest('hex');
}

const TARGETS = [
  {
    label: 'Homebrew',
    ...TAP,
    suffix: '_universal.dmg',
    current: caskVersion,
    update: updateCask,
    hashName: 'sha256',
    upgrade: '`brew upgrade --cask companion-memory`',
    example: (name, from) =>
      `\`brew install --cask companionintelligence/tap/companion-memory\` downloads \`${name}\` from ${from}.`,
    check: '',
    tryIt: '`brew install --cask ./Casks/companion-memory.rb`',
  },
  {
    label: 'Scoop',
    ...BUCKET,
    suffix: '_x64-setup.exe',
    current: scoopVersion,
    update: updateScoop,
    hashName: 'hash',
    upgrade: '`scoop update companion-memory`',
    example: (name, from) => `The manifest now downloads \`${name}\` from ${from}.`,
    check: ' `python3 tools/check-manifests.py` checks the hash against the download.',
    tryIt: '`scoop install .\\companion-memory.json`',
  },
];

/** "a", "a and b", "a, b and c". */
function list(items) {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** The keys on the lines the update changed. The update keeps every other line where it was. */
export function changedFields(before, after) {
  const old = before.split('\n');

  return after
    .split('\n')
    .flatMap((line, i) => (line === old[i] ? [] : [/^\s*"?([A-Za-z0-9]+)"?[\s:]/.exec(line)?.[1] ?? '?']));
}

/** The PR's description, laid out like the ones made by hand. */
export function prBody(target, { tag, version, current, asset, sha256, digest, fields, releaseUrl, runUrl }) {
  const from = digest
    ? `is the digest GitHub recorded for \`${asset.name}\` on the Release`
    : `is the hash of \`${asset.name}\` as downloaded from the Release, which has no digest for it`;
  const wrote = runUrl ? `The [desktop release run](${runUrl})` : 'desktop-release.yml';

  return [
    '## Summary',
    '',
    `${target.upgrade} installs Memory Desktop ${version}${current ? ` instead of ${current}` : ''}.`,
    '',
    '## Example',
    '',
    target.example(asset.name, `[${tag}](${releaseUrl})`),
    '',
    '## What changed',
    '',
    `${list(fields.map((f) => `\`${f}\``))}. The ${target.hashName} \`${sha256}\` ${from}.`,
    '',
    '## How it was tested',
    '',
    `${wrote} wrote this from the Release and didn't install it.${target.check}`,
    '',
    '## How to try it locally',
    '',
    target.tryIt,
    '',
  ].join('\n');
}

const BRANCH = /^companion-memory-(\d+(?:\.\d+){1,3})$/;

/** One file: its branch and PR. Returns the line for the step summary. */
async function propose(target, { call, token, hash, out, tag, version, releaseUrl, runUrl, release }) {
  const asset = findAsset(release, target.suffix);
  if (!asset) {
    out(`::notice::${tag} has no *${target.suffix}, so ${target.label} keeps the version it has.`);

    return `${target.label}: ${tag} has no *${target.suffix}, so it keeps the version it has.`;
  }

  const sha256 = asset.sha256 ?? (await hash(asset.url));
  const contents = `repos/${target.repo}/contents/${target.path}`;
  const onMain = await call('GET', `${contents}?ref=${BASE}`, { token });
  const text = Buffer.from(onMain.content, 'base64').toString('utf8');
  const current = target.current(text);
  if (current && compareVersions(version, current) < 0) {
    out(`::notice::${target.label} has ${current}, newer than ${version}. Left as it is.`);

    return `${target.label} has ${current}, newer than ${version}. Left as it is.`;
  }

  const next = target.update(text, { version, fileVersion: asset.fileVersion, url: asset.url, sha256 });
  if (next === text) {
    out(`${target.label} already has ${version}.`);

    return `${target.label} already has ${version}.`;
  }

  const branch = `companion-memory-${version}`;
  const open = (
    await call('GET', `repos/${target.repo}/pulls?state=open&base=${BASE}&per_page=100`, { token })
  ).filter((pr) => pr.head?.repo?.full_name === target.repo && BRANCH.test(pr.head.ref));
  const ours = open.find((pr) => pr.head.ref === branch);
  const others = open.filter((pr) => pr !== ours).map((pr) => ({ pr, version: BRANCH.exec(pr.head.ref)[1] }));
  const newer = others.find((other) => compareVersions(other.version, version) > 0);
  if (newer) {
    out(
      `::notice::${target.label} has a PR open for ${newer.version}, newer than ${version}: ${newer.pr.html_url}. Left as it is.`,
    );

    return `${target.label} has [a PR open for ${newer.version}](${newer.pr.html_url}), newer than ${version}. Left as it is.`;
  }

  // The branch: made from main, or the one a run before this one pushed.
  let onBranch = await find(call, `repos/${target.repo}/git/ref/heads/${branch}`, { token });
  if (onBranch) {
    onBranch = await find(call, `${contents}?ref=${branch}`, { token });
  } else {
    const main = await call('GET', `repos/${target.repo}/git/ref/heads/${BASE}`, { token });
    await call('POST', `repos/${target.repo}/git/refs`, {
      token,
      body: { ref: `refs/heads/${branch}`, sha: main.object.sha },
    });
    onBranch = onMain;
  }

  const pushed = !onBranch || Buffer.from(onBranch.content, 'base64').toString('utf8') !== next;
  if (pushed) {
    await call('PUT', contents, {
      token,
      body: {
        message: `companion-memory ${version}`,
        content: Buffer.from(next).toString('base64'),
        ...(onBranch ? { sha: onBranch.sha } : {}),
        branch,
        committer: COMMITTER,
      },
    });
  }

  const body = prBody(target, {
    tag,
    version,
    current,
    asset,
    sha256,
    digest: Boolean(asset.sha256),
    fields: changedFields(text, next),
    releaseUrl,
    runUrl,
  });
  let pr = ours;
  let did = 'is already open';
  if (!pr) {
    pr = await call('POST', `repos/${target.repo}/pulls`, {
      token,
      body: { title: `companion-memory ${version}`, head: branch, base: BASE, body },
    });
    did = 'opened';
  } else if (pushed) {
    await call('PATCH', `repos/${target.repo}/pulls/${pr.number}`, { token, body: { body } });
    did = 'updated';
  }

  const older = others.map((other) => `[#${other.pr.number}](${other.pr.html_url}) for ${other.version}`);
  out(`::notice::${target.label}: ${pr.html_url} ${did} for ${version}. Merge it to ship it.`);

  return (
    `${target.label}: [${target.repo}#${pr.number}](${pr.html_url}) ${did} for ${version}. Merge it to ship it.` +
    (older.length ? ` Also open, for older versions: ${list(older)}. Close those without merging them.` : '')
  );
}

export async function main(
  argv,
  { env = process.env, call = api, hash = hashDownload, out = console.log } = {},
) {
  const [tag, ...rest] = argv;
  const version = TAG.exec(tag ?? '')?.[1];
  if (!version || rest.length > 0) {
    out('usage: update-package-managers.mjs desktop-v<version>');

    return 2;
  }

  const lines = [];
  const summary = () => {
    if (env.GITHUB_STEP_SUMMARY && lines.length > 0) {
      const text = ['### Homebrew and Scoop', '', ...lines.map((line) => `- ${line}`), ''].join('\n');
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
    }
  };

  const { GH_TOKEN: readToken, GH_REPO: repo, PACKAGE_MANAGERS_TOKEN: token } = env;
  if (!token) {
    const why = `CI_PACKAGE_MANAGERS_TOKEN isn't set, so no Homebrew or Scoop PR was opened. Add it to the production Environment with Contents: Write and Pull requests: Write on ${TAP.repo} and ${BUCKET.repo}, or update them by hand.`;
    out(`::notice::${why}`);
    lines.push(why);
    summary();

    return 0;
  }

  if (!repo) {
    out('::error::Set GH_REPO.');

    return 2;
  }

  const runUrl =
    env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : null;
  try {
    const release = await call('GET', `repos/${repo}/releases/tags/${tag}`, { token: readToken });
    if (release.draft || release.prerelease) {
      out(`::notice::${tag} is a draft or a pre-release, so Homebrew and Scoop keep the last release.`);
      lines.push(`${tag} is a draft or a pre-release, so Homebrew and Scoop keep the last release.`);

      return 0;
    }

    const releaseUrl = `https://github.com/${repo}/releases/tag/${tag}`;
    for (const target of TARGETS) {
      lines.push(
        await propose(target, { call, token, hash, out, tag, version, releaseUrl, runUrl, release }),
      );
    }
  } catch (err) {
    out(`::error::${err.message}`);
    lines.push(`Failed: ${err.message}`);

    return 1;
  } finally {
    summary();
  }

  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((status) => {
    process.exitCode = status;
  });
}
