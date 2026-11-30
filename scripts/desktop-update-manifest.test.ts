/**
 * Memory Desktop's update manifest: built from the release artifacts with the server images it
 * runs, signed by a key the app pins and uploaded as it was signed, under memory/ only. The app
 * refuses anything else (frontend/apps/desktop/src-tauri/src/update_signature.rs), so a slip in any
 * of these leaves every desktop on its release. Copied from Companion Hub's
 * scripts/__tests__/desktop-update-manifest.test.ts and changed where Memory differs.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { buildManifest, cdnName } from './release/build-desktop-manifest.mjs';
import {
  platformsFromVerboseManifest,
  serverImages,
  uniqueImages,
} from './release/desktop-server-images.mjs';
import { listedKeys, publicKeyHex, signManifest } from './release/sign-desktop-manifest.mjs';

const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const BUILD = path.join(repoRoot, 'scripts/release/build-desktop-manifest.mjs');
const SIGN = path.join(repoRoot, 'scripts/release/sign-desktop-manifest.mjs');
const UPLOAD = path.join(repoRoot, 'scripts/release/upload-desktop-r2.sh');
const KEYS_FILE = path.join(repoRoot, 'frontend/apps/desktop/src-tauri/src/update_signature.rs');
const PREFIX = 'companion-memory desktop update manifest v1\n';
const BASE = 'https://dl-dev.ci.computer/memory';

/** An Ed25519 key from a 32-byte seed, as the Rust tests make theirs. */
function seededKey(seedByte: number) {
  const pkcs8 = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.alloc(32, seedByte),
  ]);

  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

function pem(key: crypto.KeyObject) {
  return key.export({ format: 'pem', type: 'pkcs8' }).toString();
}

function verify(manifest: Buffer, signatureHex: string, publicHex: string, prefix = PREFIX) {
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });

  return crypto.verify(
    null,
    Buffer.concat([Buffer.from(prefix), manifest]),
    publicKey,
    Buffer.from(signatureHex, 'hex'),
  );
}

const SERVER = {
  imageTag: '2026.11.26',
  images: [
    {
      ref: 'ghcr.io/companionintelligence/companion/api:2026.11.26',
      platforms: { 'linux/amd64': { size: 10, layers: [{ digest: 'sha256:aa', size: 10 }] } },
    },
    { ref: 'journeyapps/powersync-service:1.23.0', platforms: { 'linux/amd64': { size: 5, layers: [] } } },
  ],
};

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-desktop-manifest-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeArtifact(relative: string, contents: string) {
  const file = path.join(dir, 'artifacts', relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);

  return crypto.createHash('sha256').update(contents).digest('hex');
}

/** Every installer a full release has, in the folders desktop-release.yml's artifacts hold them. */
function writeFullRelease() {
  writeArtifact('release-macos/Companion Memory_2026.11.26_universal.dmg', 'dmg bytes');
  writeArtifact('release-windows/msi/Companion Memory_2026.11.26_x64_en-US.msi', 'msi bytes');
  writeArtifact('release-windows/nsis/Companion Memory_2026.11.26_x64-setup.exe', 'exe bytes');
  writeArtifact('release-linux/deb/Companion Memory_2026.11.26_amd64.deb', 'deb bytes');
  writeArtifact('release-linux/rpm/Companion Memory-2026.11.26-1.x86_64.rpm', 'rpm bytes');
}

function runBuild(baseUrl = BASE, version = '2026.11.26') {
  const server = path.join(dir, 'server-images.json');
  fs.writeFileSync(server, JSON.stringify(SERVER));
  const result = spawnSync(
    'node',
    [BUILD, path.join(dir, 'artifacts'), server, path.join(dir, 'manifest.json')],
    {
      env: {
        ...process.env,
        RELEASE_VERSION: version,
        DOWNLOAD_BASE_URL: baseUrl,
        DATE: '2026-11-26T12:00:00Z',
      },
      encoding: 'utf8',
    },
  );

  return { result, manifest: path.join(dir, 'manifest.json') };
}

function buildOk(baseUrl = BASE, version = '2026.11.26') {
  const { result, manifest } = runBuild(baseUrl, version);
  assert.equal(result.status, 0, result.stderr);

  return manifest;
}

/** update_signature.rs with `key` as the only production key. */
function keysFileListing(publicHex: string) {
  const file = path.join(dir, 'update_signature.rs');
  fs.writeFileSync(
    file,
    `pub(crate) const PRODUCTION_UPDATE_KEYS: &[&str] = &[\n    "${publicHex}",\n];\npub(crate) const DEV_UPDATE_KEYS: &[&str] = &[];\n`,
  );

  return file;
}

function sign(manifest: string, environment: string, keysFile: string, key: string | undefined) {
  return spawnSync('node', [SIGN, manifest, environment, keysFile], {
    env: { ...process.env, MEMORY_DESKTOP_UPDATE_SIGNING_KEY: key ?? '' },
    encoding: 'utf8',
  });
}

describe('build-desktop-manifest.mjs', () => {
  test("lists each installer's URL, size and SHA-256 under memory/, with the server images", () => {
    const dmg = writeArtifact('release-macos/Companion Memory_2026.11.26_universal.dmg', 'dmg bytes');
    // upload-artifact keeps msi/ and nsis/ (deb/ and rpm/) below the paths' common parent.
    const msi = writeArtifact('release-windows/msi/Companion Memory_2026.11.26_x64_en-US.msi', 'msi bytes');
    const exe = writeArtifact('release-windows/nsis/Companion Memory_2026.11.26_x64-setup.exe', 'exe bytes!');
    const deb = writeArtifact('release-linux/deb/Companion Memory_2026.11.26_amd64.deb', 'deb bytes');

    const manifest = JSON.parse(fs.readFileSync(buildOk(BASE, '2026.11.26.1'), 'utf8'));

    assert.equal(manifest.version, '2026.11.26.1');
    assert.equal(manifest.date, '2026-11-26T12:00:00Z');
    assert.deepEqual(manifest.server, SERVER);
    const universal = {
      url: `${BASE}/v2026.11.26.1/macos/universal/Companion.Memory_2026.11.26_universal.dmg`,
      size: 9,
      sha256: dmg,
    };
    // One universal DMG, under both keys the app looks up.
    assert.deepEqual(manifest.platforms['darwin-aarch64'], { dmg: universal });
    assert.deepEqual(manifest.platforms['darwin-x86_64'], { dmg: universal });
    assert.deepEqual(manifest.platforms['windows-x86_64'], {
      msi: {
        url: `${BASE}/v2026.11.26.1/windows/x64/Companion.Memory_2026.11.26_x64_en-US.msi`,
        size: 9,
        sha256: msi,
      },
      exe: {
        url: `${BASE}/v2026.11.26.1/windows/x64/Companion.Memory_2026.11.26_x64-setup.exe`,
        size: 10,
        sha256: exe,
      },
    });
    assert.deepEqual(manifest.platforms['linux-x86_64'], {
      deb: {
        url: `${BASE}/v2026.11.26.1/linux/deb/x64/Companion.Memory_2026.11.26_amd64.deb`,
        size: 9,
        sha256: deb,
      },
    });
  });

  test('refuses a base outside memory/, a version that climbs, no server images and no installers', () => {
    writeFullRelease();
    for (const base of [
      'https://dl.ci.computer',
      'https://dl.ci.computer/memory/../x',
      'http://dl.ci.computer/memory',
    ]) {
      assert.equal(runBuild(base).result.status, 1, base);
    }

    assert.equal(runBuild(BASE, '../2026.11.26').result.status, 1);
    assert.throws(
      () =>
        buildManifest({
          artifactsDir: path.join(dir, 'artifacts'),
          version: '2026.11.26',
          baseUrl: BASE,
          server: { images: [] },
        }),
      /server images/,
    );
    assert.throws(
      () =>
        buildManifest({
          artifactsDir: path.join(dir, 'nothing'),
          version: '2026.11.26',
          baseUrl: BASE,
          server: SERVER,
        }),
      /No installers/,
    );
  });

  test('takes plain http for a local feed on this computer only', () => {
    writeFullRelease();
    const local = JSON.parse(fs.readFileSync(buildOk('http://127.0.0.1:8765/memory'), 'utf8'));
    assert.match(
      local.platforms['linux-x86_64'].deb.url,
      /^http:\/\/127\.0\.0\.1:8765\/memory\/v2026\.11\.26\//,
    );
    assert.equal(runBuild('http://dl.ci.computer/memory').result.status, 1);
    assert.equal(runBuild('http://127.0.0.1.evil.com/memory').result.status, 1);
  });

  test('names files so no URL needs percent-encoding', () => {
    assert.equal(cdnName('Companion Memory_2026.11.26_amd64.deb'), 'Companion.Memory_2026.11.26_amd64.deb');
    assert.throws(() => cdnName('Companion Memory%2026.deb'));
    assert.throws(() => cdnName('Memória.deb'));
  });
});

describe('desktop-server-images.mjs', () => {
  test('lists each image compose names once, with sizes per platform and no attestations', () => {
    assert.deepEqual(uniqueImages('a:1\nb:1\n\na:1\n  c:2  \n'), ['a:1', 'b:1', 'c:2']);

    const verbose = [
      {
        Descriptor: { platform: { architecture: 'amd64', os: 'linux' } },
        OCIManifest: {
          layers: [
            { digest: 'sha256:aa', size: 7, mediaType: 'x' },
            { digest: 'sha256:bb', size: 3 },
          ],
        },
      },
      {
        Descriptor: { platform: { architecture: 'unknown', os: 'unknown' } },
        OCIManifest: { layers: [{ digest: 'sha256:cc', size: 1400 }] },
      },
      {
        Descriptor: { platform: { architecture: 'arm64', os: 'linux', variant: 'v8' } },
        SchemaV2Manifest: { layers: [{ digest: 'sha256:dd', size: 5 }] },
      },
    ];
    assert.deepEqual(platformsFromVerboseManifest(verbose), {
      'linux/amd64': {
        size: 10,
        layers: [
          { digest: 'sha256:aa', size: 7 },
          { digest: 'sha256:bb', size: 3 },
        ],
      },
      'linux/arm64': { size: 5, layers: [{ digest: 'sha256:dd', size: 5 }] },
    });
    // A single-platform image is one object, not a list.
    assert.deepEqual(Object.keys(platformsFromVerboseManifest(verbose[2])), ['linux/arm64']);
  });

  test("fails when an image isn't in its registry, so the release stays off the feed", () => {
    const list = () => [
      'ghcr.io/companionintelligence/companion/api:2026.11.26',
      'journeyapps/powersync-service:1.23.0',
    ];
    const result = serverImages('resources', '2026.11.26', {
      list,
      lookUp: () => ({ 'linux/amd64': { size: 1, layers: [] } }),
    });
    assert.equal(result.imageTag, '2026.11.26');
    assert.deepEqual(
      result.images.map((image: { ref: string }) => image.ref),
      list(),
    );
    assert.throws(
      () =>
        serverImages('resources', '2026.11.26', {
          list,
          lookUp: (ref: string) => {
            if (ref.startsWith('journeyapps')) {
              throw new Error('manifest unknown');
            }

            return { 'linux/amd64': { size: 1, layers: [] } };
          },
        }),
      /powersync-service:1.23.0 is not in its registry/,
    );
    assert.throws(
      () => serverImages('resources', 'x', { list: () => [], lookUp: () => ({}) }),
      /named no images/,
    );
  });

  test('reads the compose files the desktop app starts the stack with', () => {
    const stackManager = fs.readFileSync(
      path.join(repoRoot, 'frontend/apps/desktop/src-tauri/src/stack_manager.rs'),
      'utf8',
    );
    assert.match(
      stackManager,
      /const COMPOSE_FILES: \[&str; 3\] = \[\s*"docker-compose\.yml",\s*"docker-compose\.production\.yml",\s*"docker-compose\.desktop\.yml",\s*\];/,
    );
    assert.match(stackManager, /pub\(crate\) const PROJECT_NAME: &str = "ci-server-desktop";/);
    assert.match(stackManager, /cmd\.args\(\["--profile", "production"\]\);/);
  });
});

describe('sign-desktop-manifest.mjs', () => {
  test('signs with a key update_signature.rs lists, as the app verifies it', () => {
    writeFullRelease();
    const manifest = buildOk();
    const key = seededKey(1);
    const publicHex = publicKeyHex(key);

    const result = sign(manifest, 'production', keysFileListing(publicHex), pem(key));

    assert.equal(result.status, 0, result.stderr);
    const signature = fs.readFileSync(`${manifest}.sig`, 'utf8');
    assert.match(signature, /^[0-9a-f]{128}\n$/);
    assert.equal(verify(fs.readFileSync(manifest), signature.trim(), publicHex), true);
    // Never a Companion Hub signature.
    assert.equal(
      verify(
        fs.readFileSync(manifest),
        signature.trim(),
        publicHex,
        'companion-hub desktop update manifest v1\n',
      ),
      false,
    );
  });

  test("refuses a key the environment's list lacks, so a release never ships a manifest its own app refuses", () => {
    writeFullRelease();
    const manifest = buildOk();
    const listed = seededKey(1);
    const keysFile = keysFileListing(publicKeyHex(listed));

    for (const [environment, key] of [
      ['production', seededKey(2)],
      ['dev', listed],
    ] as const) {
      const result = sign(manifest, environment, keysFile, pem(key));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /is not in/);
    }

    assert.equal(fs.existsSync(`${manifest}.sig`), false);
  });

  test('refuses to run without a key, or with a key that is not Ed25519, naming the secret', () => {
    writeFullRelease();
    const manifest = buildOk();
    const keysFile = keysFileListing(publicKeyHex(seededKey(1)));

    assert.match(
      sign(manifest, 'production', keysFile, undefined).stderr,
      /MEMORY_DESKTOP_UPDATE_SIGNING_KEY secret is not set/,
    );
    assert.match(
      sign(manifest, 'dev', keysFile, undefined).stderr,
      /MEMORY_DESKTOP_UPDATE_SIGNING_KEY_DEV secret is not set/,
    );
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ec = sign(
      manifest,
      'production',
      keysFile,
      privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    );
    assert.equal(ec.status, 1);
    assert.match(ec.stderr, /must be Ed25519/);
  });

  test('makes the signature the Rust tests check (update_signature.rs, matches_the_release_workflow_signer)', () => {
    const key = seededKey(7);
    assert.equal(publicKeyHex(key), 'ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c');
    assert.equal(
      signManifest(Buffer.from('{"version":"2026.11.26","platforms":{}}'), key),
      '7da47b88e043aa48f1022245b8cda70123ea2f81c487a16bd6adf160cf228dd47edd52e5b0604e0e7cebe154c8ef99cc0c6127af20dfb0ae52f6ada47d636802',
    );
  });

  test('reads both key lists from the real update_signature.rs and they differ', () => {
    const source = fs.readFileSync(KEYS_FILE, 'utf8');
    const production = listedKeys(source, 'PRODUCTION_UPDATE_KEYS');
    const dev = listedKeys(source, 'DEV_UPDATE_KEYS');
    assert.equal(production.length, 1);
    assert.equal(dev.length, 1);
    assert.notDeepEqual(production, dev);
    assert.match(
      source,
      /SIGNED_MESSAGE_PREFIX: &\[u8\] = b"companion-memory desktop update manifest v1\\n";/,
    );
  });

  test('reads a list rustfmt has wrapped onto several lines, or with several keys', () => {
    const [a, b] = ['a'.repeat(64), 'B'.repeat(64)];
    const wrapped = `pub(crate) const PRODUCTION_UPDATE_KEYS: &[&str] =\n    &["${a}"];\n`;
    assert.deepEqual(listedKeys(wrapped, 'PRODUCTION_UPDATE_KEYS'), [a]);
    const several = `pub(crate) const DEV_UPDATE_KEYS: &[&str] = &[\n    "${a}",\n    "${b}",\n];\n`;
    assert.deepEqual(listedKeys(several, 'DEV_UPDATE_KEYS'), [a, b.toLowerCase()]);
  });
});

describe('upload-desktop-r2.sh', () => {
  const TOKEN = 'cf-test-token-value';
  const TOKEN_ID = '0123456789abcdef0123456789abcdef';

  /**
   * Runs the upload with an `aws` that records what it would put, a `curl` that answers
   * tokens/verify and a `docker` that finds every image but `missingImage` and returns the R2
   * paths plus the credentials and endpoint `aws` was handed.
   */
  function upload(
    env: Record<string, string> = {},
    { verifyStatus = 'active', missingImage = '', liveVersion = '', liveStatus = 0 } = {},
  ) {
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'aws.log');
    const creds = path.join(dir, 'aws.creds');
    fs.mkdirSync(bin, { recursive: true });
    fs.rmSync(log, { force: true });
    fs.rmSync(creds, { force: true });
    fs.writeFileSync(
      path.join(bin, 'aws'),
      `#!/bin/sh
for a in "$@"; do case "$a" in s3://*) echo "\${a#s3://}" >> "${log}";; esac; done
prev=""; for a in "$@"; do [ "$prev" = "--endpoint-url" ] && ep="$a"; prev="$a"; done
echo "$AWS_ACCESS_KEY_ID $AWS_SECRET_ACCESS_KEY $AWS_DEFAULT_REGION $ep" > "${creds}"
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(bin, 'curl'),
      `#!/bin/sh
case "$*" in
  *"/latest.json"*)
    # The live feed: the version given, or 404 when none; liveStatus stands in for a server that fails.
    echo "$*" >> "${path.join(dir, 'curl.log')}"
    out=""; prev=""; for a in "$@"; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; done
    if [ "${liveStatus}" != "0" ]; then echo 'oops' > "$out"; printf '${liveStatus}'
    elif [ -n "${liveVersion}" ]; then echo '{"version":"${liveVersion}","date":"2026-11-20T00:00:00Z"}' > "$out"; printf 200
    else echo 'not found' > "$out"; printf 404; fi
    exit 0;;
esac
case "$*" in *"Bearer ${TOKEN}"*"/accounts/acct123/tokens/verify"*) ;; *) exit 22;; esac
echo '{"success":true,"result":{"id":"${TOKEN_ID}","status":"${verifyStatus}"}}'
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(bin, 'docker'),
      `#!/bin/sh
[ "$1 $2" = "manifest inspect" ] || exit 2
[ -n "${missingImage}" ] && [ "$3" = "${missingImage}" ] && exit 1
echo '{}'
`,
      { mode: 0o755 },
    );
    const result = spawnSync('bash', [UPLOAD], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        R2_BUCKET: 'dl-dev',
        DOWNLOAD_BASE_URL: BASE,
        RELEASE_VERSION: '2026.11.26',
        MANIFEST_DIR: dir,
        ARTIFACTS_DIR: path.join(dir, 'artifacts'),
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: 'acct123',
        R2_ACCESS_KEY_ID: '',
        R2_SECRET_ACCESS_KEY: '',
        ...env,
      },
      encoding: 'utf8',
    });
    const paths = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    const [keyId, secret, region, endpoint] = fs.existsSync(creds)
      ? fs.readFileSync(creds, 'utf8').trim().split(' ')
      : [];

    return { result, paths, keyId, secret, region, endpoint };
  }

  function signedRelease(baseUrl = BASE) {
    writeFullRelease();
    const manifest = buildOk(baseUrl);
    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);

    return manifest;
  }

  test('writes under memory/ only: installers, then the signature, the manifest and latest.json last', () => {
    signedRelease();

    const { result, paths } = upload();

    assert.equal(result.status, 0, result.stderr);
    assert.ok(paths.length > 0);
    for (const written of paths) {
      assert.ok(written.startsWith('dl-dev/memory/'), written);
    }

    // The universal DMG is listed twice in the manifest and uploaded once.
    assert.equal(paths.filter((p) => p.endsWith('.dmg')).length, 1);
    assert.ok(
      paths.includes('dl-dev/memory/v2026.11.26/linux/rpm/x64/Companion.Memory-2026.11.26-1.x86_64.rpm'),
    );
    assert.ok(
      paths.includes('dl-dev/memory/v2026.11.26/windows/x64/Companion.Memory_2026.11.26_x64-setup.exe'),
    );
    const signatureAt = paths.indexOf('dl-dev/memory/v2026.11.26/manifest.json.sig');
    const manifestAt = paths.indexOf('dl-dev/memory/v2026.11.26/manifest.json');
    assert.ok(signatureAt > -1 && manifestAt > signatureAt);
    // Every installer before the manifest.
    assert.equal(signatureAt, paths.length - 3);
    assert.equal(paths.at(-1), 'dl-dev/memory/latest.json');
  });

  test('uploads nothing without a signature, or when the manifest names a file not being uploaded', () => {
    writeFullRelease();
    buildOk();

    const unsigned = upload();
    assert.equal(unsigned.result.status, 1);
    assert.match(unsigned.result.stdout + unsigned.result.stderr, /unsigned manifest/);
    assert.deepEqual(unsigned.paths, []);

    fs.writeFileSync(path.join(dir, 'manifest.json.sig'), `${'ab'.repeat(64)}\n`);
    writeArtifact('release-linux/deb/Companion Memory_2026.11.26_amd64.deb', 'different bytes');
    const mismatched = upload();
    assert.equal(mismatched.result.status, 1);
    assert.match(mismatched.result.stderr, /not among the artifacts/);
    assert.deepEqual(mismatched.paths, []);
  });

  test('refuses a base URL outside memory/ and a manifest whose URLs leave it', () => {
    signedRelease();
    const outside = upload({ DOWNLOAD_BASE_URL: 'https://dl-dev.ci.computer' });
    assert.equal(outside.result.status, 1);
    assert.deepEqual(outside.paths, []);

    // A manifest built for the Hub's folder: its URLs are not under the base this run uploads to.
    fs.rmSync(path.join(dir, 'artifacts'), { recursive: true });
    signedRelease('https://dl.ci.computer/memory');
    const elsewhere = upload();
    assert.equal(elsewhere.result.status, 1);
    assert.match(elsewhere.result.stderr, /is not under/);
    assert.deepEqual(elsewhere.paths, []);
  });

  test("leaves latest.json alone when a server image isn't in its registry", () => {
    signedRelease();

    const { result, paths } = upload({}, { missingImage: 'journeyapps/powersync-service:1.23.0' });

    assert.equal(result.status, 1);
    assert.match(result.stdout, /powersync-service:1.23.0/);
    assert.ok(paths.includes('dl-dev/memory/v2026.11.26/manifest.json'));
    assert.ok(!paths.includes('dl-dev/memory/latest.json'));
  });

  test('moves production latest.json only when every platform is in the manifest', () => {
    writeArtifact('release-linux/deb/Companion Memory_2026.11.26_amd64.deb', 'deb bytes');
    const manifest = buildOk('https://dl.ci.computer/memory');
    fs.writeFileSync(`${manifest}.sig`, `${'ab'.repeat(64)}\n`);

    const linuxOnly = upload({ R2_BUCKET: 'dl-prod', DOWNLOAD_BASE_URL: 'https://dl.ci.computer/memory' });
    assert.equal(linuxOnly.result.status, 0, linuxOnly.result.stderr);
    assert.match(linuxOnly.result.stdout, /missing: darwin-aarch64 darwin-x86_64 windows-x86_64/);
    assert.ok(!linuxOnly.paths.includes('dl-prod/memory/latest.json'));

    // The dev feed moves with whatever the run built.
    fs.rmSync(path.join(dir, 'artifacts'), { recursive: true });
    writeArtifact('release-linux/deb/Companion Memory_2026.11.26_amd64.deb', 'deb bytes');
    fs.writeFileSync(`${buildOk()}.sig`, `${'ab'.repeat(64)}\n`);
    assert.equal(upload().paths.at(-1), 'dl-dev/memory/latest.json');
  });

  test('reads the live latest.json past the CDN, and moves it forward from an older version', () => {
    signedRelease();

    const { result, paths } = upload({}, { liveVersion: '2026.11.19' });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(paths.at(-1), 'dl-dev/memory/latest.json');
    const asked = fs.readFileSync(path.join(dir, 'curl.log'), 'utf8');
    assert.match(asked, /https:\/\/dl-dev\.ci\.computer\/memory\/latest\.json\?upload=\d+-\d+/);
  });

  test('moves the feed to a re-cut of the live version', () => {
    writeFullRelease();
    fs.writeFileSync(`${buildOk(BASE, '2026.11.26.1')}.sig`, `${'ab'.repeat(64)}\n`);

    const { result, paths } = upload({ RELEASE_VERSION: '2026.11.26.1' }, { liveVersion: '2026.11.26' });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(paths.at(-1), 'dl-dev/memory/latest.json');
  });

  test('uploads nothing over the version that is live', () => {
    signedRelease();

    for (const live of ['2026.11.26', 'v2026.11.26', '2026.11.26.0']) {
      const { result, paths } = upload({}, { liveVersion: live });
      assert.equal(result.status, 1, live);
      assert.match(result.stdout, /2026\.11\.26 is live/);
      assert.match(result.stdout, /new \.N/);
      assert.deepEqual(paths, [], live);
    }
  });

  test('never moves latest.json backward unless the rollback is asked for', () => {
    signedRelease();

    const kept = upload({}, { liveVersion: '2026.12.3' });
    assert.equal(kept.result.status, 0, kept.result.stderr);
    assert.match(kept.result.stdout, /::warning::The feed is on 2026\.12\.3, newer than 2026\.11\.26/);
    // The version's own files still go up, so a later rollback finds them.
    assert.ok(kept.paths.includes('dl-dev/memory/v2026.11.26/manifest.json'));
    assert.ok(!kept.paths.includes('dl-dev/memory/latest.json'));

    // 2026.11.26.1 is newer than 2026.11.26, the way the app reads it.
    const recut = upload({}, { liveVersion: '2026.11.26.1' });
    assert.ok(!recut.paths.includes('dl-dev/memory/latest.json'));

    const off = upload({ ALLOW_FEED_ROLLBACK: 'false' }, { liveVersion: '2026.12.3' });
    assert.ok(!off.paths.includes('dl-dev/memory/latest.json'));

    const rolledBack = upload({ ALLOW_FEED_ROLLBACK: 'true' }, { liveVersion: '2026.12.3' });
    assert.equal(rolledBack.result.status, 0, rolledBack.result.stderr);
    assert.match(rolledBack.result.stdout, /::warning::ALLOW_FEED_ROLLBACK is set/);
    assert.equal(rolledBack.paths.at(-1), 'dl-dev/memory/latest.json');
  });

  test('uploads nothing when the live feed answers anything but the version or a 404', () => {
    signedRelease();

    for (const liveStatus of [500, 503, 403]) {
      const { result, paths } = upload({}, { liveStatus });
      assert.equal(result.status, 1, String(liveStatus));
      assert.match(result.stdout, new RegExp(`answered HTTP ${liveStatus}`));
      assert.deepEqual(paths, []);
    }
  });

  test("writes through R2's S3 endpoint with the token's S3 credentials, its secret masked", () => {
    signedRelease();

    const { result, keyId, secret, region, endpoint } = upload();

    assert.equal(result.status, 0, result.stderr);
    const derived = crypto.createHash('sha256').update(TOKEN).digest('hex');
    assert.equal(keyId, TOKEN_ID);
    assert.equal(secret, derived);
    assert.equal(region, 'auto');
    assert.equal(endpoint, 'https://acct123.r2.cloudflarestorage.com');
    assert.ok(result.stdout.includes(`::add-mask::${derived}`));
  });

  test('uploads nothing when Cloudflare rejects the token or reports it inactive', () => {
    signedRelease();

    const rejected = upload({ CLOUDFLARE_API_TOKEN: 'some-other-token' });
    assert.equal(rejected.result.status, 1);
    assert.match(rejected.result.stdout, /tokens\/verify failed/);
    assert.deepEqual(rejected.paths, []);

    const expired = upload({}, { verifyStatus: 'expired' });
    assert.equal(expired.result.status, 1);
    assert.match(expired.result.stdout, /not active/);
    assert.deepEqual(expired.paths, []);
  });

  test('writes nothing outside memory/ and deletes nothing, whatever the manifest says', () => {
    const script = fs.readFileSync(UPLOAD, 'utf8');
    // One way to the bucket, guarded.
    assert.equal((script.match(/aws s3 cp/g) ?? []).length, 1);
    assert.doesNotMatch(script, /aws s3 (rm|mv|sync)|s3api delete|delete-object/);
    assert.match(script, /R2_PREFIX="memory"/);
  });
});
