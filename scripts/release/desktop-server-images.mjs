#!/usr/bin/env node
// Lists the server images one Memory Desktop release runs, each with its digest and its download
// size per platform, for its update manifest (build-desktop-manifest.mjs).
//
// Memory Desktop pulls these before it installs an update, while the old version keeps running
// (frontend/apps/desktop/src-tauri/src/updater/images.rs), so the list must be exactly what the
// new version's `docker compose up` pulls. It is read from the compose files the release bundles
// (scripts/sync-compose-resources.cjs writes them into src-tauri/resources/), at the image tag it
// bundles, with the same three files and the same profile stack_manager.rs starts the stack with.
// On Windows stack_manager.rs adds a fourth, docker-compose.desktop-windows.yml, whose one image is
// the api image these three already name (its own test in stack_manager.rs holds it to that).
// `--scale powersync=0` doesn't stop compose from pulling powersync's image, so that one is listed
// too.
//
// Each image is listed as `<name>:<tag>@sha256:<digest>`. The app runs exactly that image, on a first
// install and after an update (src-tauri/src/image_pins.rs), so a tag that is moved later changes
// nothing for it. The digest is the multi-platform index's (`docker buildx imagetools inspect`), the
// same on every computer. The sizes are read from that digest (`docker manifest inspect --verbose`).
// An image that isn't in its registry fails the run: a release whose images are missing must not go out.
//
// Usage: desktop-server-images.mjs <resources dir> <image tag> <output.json>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** The compose files stack_manager.rs passes on every platform, in its order (COMPOSE_FILES). */
export const COMPOSE_FILES = [
  'docker-compose.yml',
  'docker-compose.production.yml',
  'docker-compose.desktop.yml',
];

/** stack_manager.rs PROJECT_NAME. */
export const PROJECT_NAME = 'ci-server-desktop';

/** Each image `docker compose config --images` printed, once, in its order. */
export function uniqueImages(text) {
  return [
    ...new Set(
      String(text)
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Download size and layers per platform (`linux/amd64`) from `docker manifest inspect --verbose`,
 * which prints one object for a single-platform image and an array for a multi-platform one.
 * Attestations (platform `unknown/unknown`) are left out and so is a second variant of a platform
 * already seen.
 */
export function platformsFromVerboseManifest(json) {
  const entries = Array.isArray(json) ? json : [json];
  const platforms = {};
  for (const entry of entries) {
    const platform = entry?.Descriptor?.platform;
    const manifest = entry?.OCIManifest ?? entry?.SchemaV2Manifest;
    if (!platform?.os || !platform?.architecture || platform.os === 'unknown' || !manifest) {
      continue;
    }

    const key = `${platform.os}/${platform.architecture}`;
    if (platforms[key]) {
      continue;
    }

    const layers = (manifest.layers ?? []).map(({ digest, size }) => ({ digest, size }));
    platforms[key] = { size: layers.reduce((sum, layer) => sum + layer.size, 0), layers };
  }

  return platforms;
}

function composeImages(resourcesDir, imageTag) {
  const args = ['compose', '--project-name', PROJECT_NAME];
  for (const file of COMPOSE_FILES) {
    args.push('-f', file);
  }

  args.push('--profile', 'production', 'config', '--images');

  return uniqueImages(
    execFileSync('docker', args, {
      cwd: resourcesDir,
      encoding: 'utf8',
      env: { ...process.env, CI_SERVER_IMAGE_TAG: imageTag, COMPOSE_PROJECT_NAME: PROJECT_NAME },
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );
}

/** The digest a tag names now: the index of a multi-platform image, the manifest of any other. */
function digestOf(reference) {
  return execFileSync(
    'docker',
    ['buildx', 'imagetools', 'inspect', '--format', '{{.Manifest.Digest}}', reference],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function inspect(reference) {
  const text = execFileSync('docker', ['manifest', 'inspect', '--verbose', reference], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });

  return platformsFromVerboseManifest(JSON.parse(text));
}

export function serverImages(
  resourcesDir,
  imageTag,
  { list = composeImages, digest = digestOf, lookUp = inspect } = {},
) {
  const references = list(resourcesDir, imageTag);
  if (references.length === 0) {
    throw new Error(`docker compose named no images in ${resourcesDir}`);
  }

  const images = references.map((tagged) => {
    let ref;
    let platforms;
    try {
      const found = digest(tagged);
      if (!/^sha256:[0-9a-f]{64}$/.test(found)) {
        throw new Error(`the registry gave no digest for it (${JSON.stringify(found)})`);
      }

      ref = `${tagged}@${found}`;
      platforms = lookUp(ref);
    } catch (error) {
      throw new Error(`${tagged} is not in its registry, so this release can't go out: ${error.message}`, {
        cause: error,
      });
    }

    if (Object.keys(platforms).length === 0) {
      throw new Error(`${ref} lists no linux platform`);
    }

    return { ref, platforms };
  });

  return { imageTag, images };
}

function main() {
  const [resourcesDir, imageTag, outFile] = process.argv.slice(2);
  if (!resourcesDir || !imageTag || !outFile) {
    console.error('usage: desktop-server-images.mjs <resources dir> <image tag> <output.json>');
    process.exit(2);
  }

  for (const file of COMPOSE_FILES) {
    if (!fs.existsSync(path.join(resourcesDir, file))) {
      console.error(
        `::error::${file} is missing from ${resourcesDir}; run scripts/sync-compose-resources.cjs first`,
      );
      process.exit(1);
    }
  }

  try {
    const result = serverImages(resourcesDir, imageTag);
    fs.writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
    for (const { ref, platforms } of result.images) {
      const sizes = Object.entries(platforms)
        .map(([platform, { size }]) => `${platform} ${(size / 1e6).toFixed(0)} MB`)
        .join(', ');
      console.log(`${ref}: ${sizes}`);
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
