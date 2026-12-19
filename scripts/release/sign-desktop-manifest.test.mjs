/**
 * The tests of sign-desktop-manifest.mjs that make an SLH-DSA signature, which needs Node 26 or
 * newer. Plain JavaScript using Node's built-ins only, run with `node --test` and no Yarn: under Yarn
 * PnP, tsx and Node 26 every test file fails on a PnP error ("Some options passed to require()
 * aren't supported by PnP yet (conditions)"), while the root `yarn test` runs Node 22. ci.yml's
 * test-update-signing job runs this file on Node 26 with CI_REQUIRE_SLH_DSA set, which fails it
 * when the Node cannot sign. The rest of the signer's tests are in
 * scripts/desktop-update-manifest.test.ts.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { canSignSlhDsa, publicKeyHex, signManifest } from './sign-desktop-manifest.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SIGN = path.join(here, 'sign-desktop-manifest.mjs');
const SLH_DSA_VECTOR = path.join(
  here,
  '../../frontend/apps/desktop/src-tauri/testdata/update-manifest-vector.slh-dsa.sig',
);
const PREFIX = 'companion-memory desktop update manifest v1\n';
const SLH_DSA_PREFIX = 'companion-memory desktop update manifest slh-dsa-sha2-128s v1\n';
const VECTOR_MANIFEST = '{"version":"2026.11.26","platforms":{}}';
const slhDsa = canSignSlhDsa();

/** The SLH-DSA test key update_signature.rs's `test_key` derives from seeds 7, 8 and 9: its secret
 * key is those three 16-byte seeds and the public root. */
const SLH_DSA_TEST_SECRET = `${'07'.repeat(16)}${'08'.repeat(16)}${'09'.repeat(16)}44edf54d899bbbe92b1f041eb358f860`;
const SLH_DSA_TEST_PUBLIC = `${'09'.repeat(16)}44edf54d899bbbe92b1f041eb358f860`;

/** An Ed25519 key from a 32-byte seed, as the Rust tests make theirs. */
function seededKey(seedByte) {
  const pkcs8 = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.alloc(32, seedByte),
  ]);

  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}

function slhDsaTestKey() {
  return crypto.createPrivateKey({
    key: Buffer.concat([
      Buffer.from('3052020100300b06096086480165030403140440', 'hex'),
      Buffer.from(SLH_DSA_TEST_SECRET, 'hex'),
    ]),
    format: 'der',
    type: 'pkcs8',
  });
}

function pem(key) {
  return key.export({ format: 'pem', type: 'pkcs8' }).toString();
}

/** Whether `signatureHex` is the signature of `publicHex` over `prefix` and `manifest`. */
function verifies(manifest, signatureHex, publicHex, prefix, spkiPrefix) {
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from(spkiPrefix, 'hex'), Buffer.from(publicHex, 'hex')]),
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

const verifyEd25519 = (manifest, signature, publicHex, prefix = PREFIX) =>
  verifies(manifest, signature, publicHex, prefix, '302a300506032b6570032100');
const verifySlhDsa = (manifest, signature, publicHex, prefix = SLH_DSA_PREFIX) =>
  verifies(manifest, signature, publicHex, prefix, '3030300b0609608648016503040314032100');

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-desktop-signing-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** update_signature.rs with `ed25519` and `slhDsaKey` as the only production keys. */
function keysFileListing(ed25519, slhDsaKey) {
  const file = path.join(dir, 'update_signature.rs');
  fs.writeFileSync(
    file,
    `pub(crate) const PRODUCTION_UPDATE_KEYS: &[&str] = &["${ed25519}"];\npub(crate) const DEV_UPDATE_KEYS: &[&str] = &[];\n` +
      `pub(crate) const PRODUCTION_UPDATE_KEYS_SLH_DSA: &[&str] = &["${slhDsaKey}"];\npub(crate) const DEV_UPDATE_KEYS_SLH_DSA: &[&str] = &[];\n`,
  );

  return file;
}

function sign(manifest, environment, keysFile, keys) {
  return spawnSync(process.execPath, [SIGN, manifest, environment, keysFile], {
    env: {
      ...process.env,
      MEMORY_DESKTOP_UPDATE_SIGNING_KEY: keys.ed25519 ?? '',
      MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA: keys.slhDsa ?? '',
    },
    encoding: 'utf8',
  });
}

/** A manifest, the two keys it is signed with, and an update_signature.rs that lists them. The
 * signer reads the manifest's bytes only, so any bytes will do. */
function setUp() {
  const manifest = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifest, '{"version":"2026.12.1","platforms":{"linux-x86_64":{}}}');
  const ed25519 = seededKey(1);
  const slhDsaKey = slhDsaTestKey();
  const keysFile = keysFileListing(publicKeyHex(ed25519), publicKeyHex(slhDsaKey));

  return {
    manifest,
    ed25519,
    slhDsaKey,
    keysFile,
    pems: { ed25519: pem(ed25519), slhDsa: pem(slhDsaKey) },
  };
}

test('this Node can make an SLH-DSA signature where CI requires it', () => {
  if (process.env.CI_REQUIRE_SLH_DSA) {
    assert.equal(slhDsa, true, `Node ${process.version} cannot make SLH-DSA signatures`);
  }
});

// Only where Node can make SLH-DSA signatures. scripts/desktop-update-manifest.test.ts checks, on
// older Node, that the signer refuses to run.
(slhDsa ? describe : () => {})('sign-desktop-manifest.mjs', () => {
  test('signs with both keys update_signature.rs lists, as the app verifies them', () => {
    const { manifest, ed25519, slhDsaKey, keysFile, pems } = setUp();

    const result = sign(manifest, 'production', keysFile, pems);

    assert.equal(result.status, 0, result.stderr);
    const bytes = fs.readFileSync(manifest);
    const signature = fs.readFileSync(`${manifest}.sig`, 'utf8');
    assert.match(signature, /^[0-9a-f]{128}\n$/);
    assert.equal(verifyEd25519(bytes, signature.trim(), publicKeyHex(ed25519)), true);
    const slhDsaSignature = fs.readFileSync(`${manifest}.slh-dsa.sig`, 'utf8');
    assert.match(slhDsaSignature, /^[0-9a-f]{15712}\n$/);
    assert.equal(verifySlhDsa(bytes, slhDsaSignature.trim(), publicKeyHex(slhDsaKey)), true);
    // Never a Companion Hub signature.
    assert.equal(
      verifyEd25519(
        bytes,
        signature.trim(),
        publicKeyHex(ed25519),
        'companion-hub desktop update manifest v1\n',
      ),
      false,
    );
    assert.equal(
      verifySlhDsa(
        bytes,
        slhDsaSignature.trim(),
        publicKeyHex(slhDsaKey),
        'companion-hub desktop update manifest slh-dsa-sha2-128s v1\n',
      ),
      false,
    );
  });

  test("refuses a key the environment's list lacks, for either signature, and writes neither file", () => {
    const { manifest, keysFile, pems } = setUp();

    // Another key, and the production keys used for dev.
    for (const [environment, keys] of [
      ['production', { ...pems, ed25519: pem(seededKey(2)) }],
      ['production', { ...pems, slhDsa: pem(crypto.generateKeyPairSync('slh-dsa-sha2-128s').privateKey) }],
      ['dev', pems],
    ]) {
      const result = sign(manifest, environment, keysFile, keys);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /is not in/);
    }

    assert.equal(fs.existsSync(`${manifest}.sig`), false);
    assert.equal(fs.existsSync(`${manifest}.slh-dsa.sig`), false);
  });

  test('refuses to run without both keys, or with a key of the wrong type, naming the secret', () => {
    const { manifest, keysFile, pems } = setUp();

    assert.match(
      sign(manifest, 'production', keysFile, { slhDsa: pems.slhDsa }).stderr,
      /MEMORY_DESKTOP_UPDATE_SIGNING_KEY secret is not set/,
    );
    assert.match(
      sign(manifest, 'dev', keysFile, { slhDsa: pems.slhDsa }).stderr,
      /MEMORY_DESKTOP_UPDATE_SIGNING_KEY_DEV secret is not set/,
    );
    assert.match(
      sign(manifest, 'production', keysFile, { ed25519: pems.ed25519 }).stderr,
      /MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA secret is not set/,
    );
    // For dev, with the Ed25519 key listed for dev, so the signer gets as far as the second key.
    const devKeysFile = path.join(dir, 'dev_update_signature.rs');
    fs.writeFileSync(
      devKeysFile,
      fs
        .readFileSync(keysFile, 'utf8')
        .replace(
          'DEV_UPDATE_KEYS: &[&str] = &[]',
          `DEV_UPDATE_KEYS: &[&str] = &["${publicKeyHex(crypto.createPrivateKey(pems.ed25519))}"]`,
        ),
    );
    assert.match(
      sign(manifest, 'dev', devKeysFile, { ed25519: pems.ed25519 }).stderr,
      /MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA_DEV secret is not set/,
    );
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ec = sign(manifest, 'production', keysFile, { ...pems, ed25519: pem(privateKey) });
    assert.equal(ec.status, 1);
    assert.match(ec.stderr, /must be Ed25519/);
    // The two keys each in the other's secret.
    const swapped = sign(manifest, 'production', keysFile, {
      ed25519: pems.slhDsa,
      slhDsa: pems.ed25519,
    });
    assert.equal(swapped.status, 1);
    assert.match(swapped.stderr, /must be Ed25519/);
    const mlDsa = sign(manifest, 'production', keysFile, {
      ...pems,
      slhDsa: pem(crypto.generateKeyPairSync('ml-dsa-65').privateKey),
    });
    assert.match(mlDsa.stderr, /must be SLH-DSA-SHA2-128s/);
    assert.equal(fs.existsSync(`${manifest}.sig`), false);
  });

  test('makes the SLH-DSA signature the Rust tests check (update_signature.rs, matches_the_release_workflow_signer)', () => {
    const key = slhDsaTestKey();
    assert.equal(publicKeyHex(key), SLH_DSA_TEST_PUBLIC);
    const manifest = Buffer.from(VECTOR_MANIFEST);
    // SLH-DSA signing is randomized, so the vector is one signature this signer made, not the only one.
    assert.equal(verifySlhDsa(manifest, signManifest(manifest, key), SLH_DSA_TEST_PUBLIC), true);
    assert.equal(
      verifySlhDsa(manifest, fs.readFileSync(SLH_DSA_VECTOR, 'utf8').trim(), SLH_DSA_TEST_PUBLIC),
      true,
    );
  });
});
