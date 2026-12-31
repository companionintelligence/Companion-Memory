#!/usr/bin/env node
// Writes a Memory Desktop release's manifest.json: each installer's download URL, size and
// SHA-256 and the server images the release runs (desktop-server-images.mjs).
//
// Copied from Companion Hub's .github/scripts/build-desktop-manifest.mjs. The app installs only
// what a signed manifest names (frontend/apps/desktop/src-tauri/src/update_signature.rs), so this
// runs in desktop-release.yml's `update-manifest` job, beside the signing key and away from the R2
// upload token. `update-feed` uploads the result as it is.
//
// Every file goes up under the `memory/` folder of the download host and under a name that needs
// no percent-encoding: GitHub's own spelling, a dot for each space ("Companion.Memory_…"). The
// Windows helper script reads a `%` as a batch argument and Companion Hub lost an update to that.
//
// Usage: build-desktop-manifest.mjs <artifacts dir> <server images json> <output file>
// Env:   RELEASE_VERSION (2026.11.26.1), DOWNLOAD_BASE_URL (https://dl.ci.computer/memory),
//        DATE (optional, ISO 8601)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Where desktop-release.yml's artifacts land and what each holds. The macOS DMG is universal, so
 * it is listed under both macOS keys the app looks up.
 * [artifact folder, manifest platform keys, { format: file suffix }, folder on the download host]
 */
export const LAYOUT = [
  ['release-macos', ['darwin-aarch64', 'darwin-x86_64'], { dmg: '.dmg' }, () => 'macos/universal'],
  ['release-windows', ['windows-x86_64'], { msi: '.msi', exe: '-setup.exe' }, () => 'windows/x64'],
  ['release-linux', ['linux-x86_64'], { deb: '.deb', rpm: '.rpm' }, (format) => `linux/${format}/x64`],
];

/** The platforms a production feed needs before latest.json moves (upload-desktop-r2.sh). */
export const REQUIRED_PLATFORMS = ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'linux-x86_64'];

/** The name a file goes up under: spaces become dots and nothing may need percent-encoding. */
export function cdnName(file) {
  const name = file.replace(/ /g, '.');
  if (encodeURIComponent(name) !== name) {
    throw new Error(`${file}: an installer name must be letters, digits, dots, dashes and underscores`);
  }

  return name;
}

/**
 * Every file under `dir`, as paths relative to it. upload-artifact keeps the folders below the
 * paths' common parent, so the Windows artifact holds `msi/…` and `nsis/…` and the Linux one
 * `deb/…` and `rpm/…`.
 */
export function filesUnder(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * The manifest for the installers under `artifactsDir`.
 *
 * @param {{ artifactsDir: string, version: string, baseUrl: string, date?: string, server: any }} options
 */
export function buildManifest({ artifactsDir, version, baseUrl, date, server }) {
  if (!/^[0-9A-Za-z][0-9A-Za-z.-]*$/.test(version) || version.includes('..')) {
    throw new Error(`${version} is not a version the app can put in a download path`);
  }

  const base = baseUrl.replace(/\/+$/, '');
  // Plain http only on this computer, for a local feed a debug build reads (SELF-UPDATE.md). Release builds
  // refuse http whatever the manifest says.
  if (!/^(https:\/\/[^/]+|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)\/memory$/.test(base)) {
    throw new Error(`DOWNLOAD_BASE_URL must be https://<host>/memory, not ${baseUrl}`);
  }

  if (!server || !Array.isArray(server.images) || server.images.length === 0) {
    throw new Error('The manifest needs the server images (desktop-server-images.mjs)');
  }

  // The app starts nothing from a manifest with a bare tag in it (src-tauri/src/updater/images.rs).
  const unpinned = server.images.find(({ ref }) => !/^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/.test(ref));
  if (unpinned) {
    throw new Error(`The manifest needs each server image's digest, and ${unpinned.ref} has none`);
  }

  const manifest = {
    version,
    date: date || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    platforms: {},
    server,
  };
  for (const [folder, platforms, formats, remoteDir] of LAYOUT) {
    const dir = path.join(artifactsDir, folder);
    if (!fs.existsSync(dir)) {
      continue;
    }

    const files = filesUnder(dir);
    for (const [format, suffix] of Object.entries(formats)) {
      const matches = files.filter((f) => f.endsWith(suffix));
      if (matches.length > 1) {
        throw new Error(`${folder} has more than one ${format}: ${matches.join(', ')}`);
      }

      const [file] = matches;
      if (!file) {
        continue;
      }

      const filePath = path.join(dir, file);
      const name = path.basename(file);
      const entry = {
        url: `${base}/v${version}/${remoteDir(format)}/${cdnName(name)}`,
        size: fs.statSync(filePath).size,
        sha256: sha256File(filePath),
      };
      for (const platform of platforms) {
        manifest.platforms[platform] = { ...manifest.platforms[platform], [format]: entry };
      }
    }
  }

  if (Object.keys(manifest.platforms).length === 0) {
    throw new Error(`No installers under ${artifactsDir}`);
  }

  return manifest;
}

function main() {
  const [artifactsDir, serverFile, outFile] = process.argv.slice(2);
  const { RELEASE_VERSION, DOWNLOAD_BASE_URL, DATE } = process.env;
  if (!artifactsDir || !serverFile || !outFile || !RELEASE_VERSION || !DOWNLOAD_BASE_URL) {
    console.error(
      'usage: RELEASE_VERSION=… DOWNLOAD_BASE_URL=… build-desktop-manifest.mjs <artifacts dir> <server images json> <output file>',
    );
    process.exit(2);
  }

  try {
    const manifest = buildManifest({
      artifactsDir,
      version: RELEASE_VERSION.replace(/^(desktop-)?v/, ''),
      baseUrl: DOWNLOAD_BASE_URL,
      date: DATE,
      server: JSON.parse(fs.readFileSync(serverFile, 'utf8')),
    });
    fs.writeFileSync(outFile, JSON.stringify(manifest, null, 2));
    const { server, ...rest } = manifest;
    console.log(JSON.stringify(rest, null, 2));
    console.log(`server images: ${server.images.map((image) => image.ref).join(', ')}`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
