#!/usr/bin/env node
/**
 * Points the Homebrew cask and the Scoop manifest at a Memory Desktop Release.
 *
 *   GH_TOKEN=... GH_REPO=owner/repo PACKAGE_MANAGERS_TOKEN=... \
 *     node scripts/release/update-package-managers.mjs desktop-v2026.12.29
 *
 * desktop-release.yml runs it once the Release is out, as Companion Hub's release does for Hub. It
 * takes the universal .dmg and the x64 setup .exe from the Release, with the SHA-256 GitHub keeps
 * for each. It commits the new version, address and hash to Casks/companion-memory.rb in
 * companionintelligence/homebrew-tap and to companion-memory.json in companionintelligence/scoop-bucket.
 * It never moves either back to an older version. It leaves a file as it is when the Release has
 * nothing for it (a platform that wasn't signed). scripts/package-managers.test.ts covers it.
 *
 * A re-cut such as desktop-v2026.12.29.1 ships files named 2026.12.29. Both files take the tag's
 * version, 2026.12.29.1, so `brew upgrade` and `scoop update` see something new. The cask's address
 * is then written out in full, because its #{version} template can't name a folder and a file that
 * differ; the next release puts the template back.
 *
 * Without PACKAGE_MANAGERS_TOKEN (Contents: Write on both repositories) it changes nothing and says so.
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { compareVersions } from './release-plan.mjs';

export const TAP = { repo: 'companionintelligence/homebrew-tap', path: 'Casks/companion-memory.rb' };
export const BUCKET = { repo: 'companionintelligence/scoop-bucket', path: 'companion-memory.json' };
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
    throw new Error(
      `${method} ${path} answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );
  }

  return response.json();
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
  { label: 'Homebrew', ...TAP, suffix: '_universal.dmg', current: caskVersion, update: updateCask },
  { label: 'Scoop', ...BUCKET, suffix: '_x64-setup.exe', current: scoopVersion, update: updateScoop },
];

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

  const { GH_TOKEN: readToken, GH_REPO: repo, PACKAGE_MANAGERS_TOKEN: writeToken } = env;
  if (!writeToken) {
    out(
      `::notice::CI_PACKAGE_MANAGERS_TOKEN isn't set, so Homebrew and Scoop still have the last version. Add it to the production Environment, or update ${TAP.repo} and ${BUCKET.repo} by hand.`,
    );

    return 0;
  }

  if (!repo) {
    out('::error::Set GH_REPO.');

    return 2;
  }

  try {
    const release = await call('GET', `repos/${repo}/releases/tags/${tag}`, { token: readToken });
    if (release.draft || release.prerelease) {
      out(`::notice::${tag} is a draft or a pre-release, so Homebrew and Scoop keep the last release.`);

      return 0;
    }

    for (const target of TARGETS) {
      const asset = findAsset(release, target.suffix);
      if (!asset) {
        out(`::notice::${tag} has no *${target.suffix}, so ${target.label} keeps the version it has.`);
        continue;
      }

      const sha256 = asset.sha256 ?? (await hash(asset.url));
      const file = await call('GET', `repos/${target.repo}/contents/${target.path}`, { token: writeToken });
      const text = Buffer.from(file.content, 'base64').toString('utf8');
      const current = target.current(text);
      if (current && compareVersions(version, current) < 0) {
        out(`::notice::${target.label} has ${current}, newer than ${version}. Left as it is.`);
        continue;
      }

      const next = target.update(text, { version, fileVersion: asset.fileVersion, url: asset.url, sha256 });
      if (next === text) {
        out(`${target.label} already has ${version}.`);
        continue;
      }

      await call('PUT', `repos/${target.repo}/contents/${target.path}`, {
        token: writeToken,
        body: {
          message: `companion-memory ${version}`,
          content: Buffer.from(next).toString('base64'),
          sha: file.sha,
          committer: COMMITTER,
        },
      });
      out(`${target.label}: ${target.repo} ${target.path} now installs ${asset.name} (${version}).`);
    }
  } catch (err) {
    out(`::error::${err.message}`);

    return 1;
  }

  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((status) => {
    process.exitCode = status;
  });
}
