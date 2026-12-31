/**
 * scripts/release/signing-identity.sh, run under /bin/bash (3.2 on a Mac) with a stubbed
 * `security` and certificates made here with openssl: it masks the identity and its holder before
 * anything else names them, and says whether a Developer ID certificate came from Apple's G2
 * authority.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { standInEnv, WINDOWS_BASH } from './stand-ins';

const SCRIPT = join(process.cwd(), 'scripts', 'release', 'signing-identity.sh');
const HOLDER = 'Pat Example (ABCDE12345)';

let dir = '';
const certificates: Record<string, string> = {};

function openssl(...args: string[]) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, ...standInEnv(dir) } });
}

/** A leaf certificate from a throwaway CA whose organisational unit is `unit`. */
function leaf(name: string, unit: string, type: string) {
  openssl(
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
    ...['-keyout', `${name}-ca.key`, '-out', `${name}-ca.pem`],
    ...['-subj', `/C=US/O=Apple Inc./OU=${unit}/CN=Developer ID Certification Authority`],
  );
  openssl(
    ...['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`],
    ...['-subj', `/CN=${type}: ${HOLDER}`],
  );
  openssl(
    ...['x509', '-req', '-in', `${name}.csr`, '-days', '2', '-CA', `${name}-ca.pem`],
    ...['-CAkey', `${name}-ca.key`, '-CAcreateserial', '-out', `${name}.pem`],
  );

  return readFileSync(join(dir, `${name}.pem`), 'utf8');
}

const sha1 = (pem: string) =>
  createHash('sha1')
    .update(Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64'))
    .digest('hex')
    .toUpperCase();

/** Runs the script with a `security` that lists `identity` and holds `pems`. */
function run(args: string[], { identity = '', pems = [] as string[] } = {}) {
  const work = mkdtempSync(join(dir, 'run-'));
  const identities = identity
    ? `  1) ${sha1(pems[pems.length - 1] ?? '')} "${identity}"\n     1 valid identities found\n`
    : '     0 valid identities found\n';
  writeFileSync(join(work, 'identities'), identities);
  writeFileSync(
    join(work, 'certificates'),
    pems.map((pem) => `SHA-256 hash: 00\nSHA-1 hash: ${sha1(pem)}\n${pem}`).join(''),
  );
  writeFileSync(
    join(work, 'security'),
    '#!/bin/bash\nprintf "%s\\n" "$*" >> "$STUB/calls"\n' +
      'case "$1" in\n  find-identity) cat "$STUB/identities" ;;\n' +
      '  find-certificate) cat "$STUB/certificates" ;;\n  *) exit 99 ;;\nesac\n',
  );
  chmodSync(join(work, 'security'), 0o755);
  writeFileSync(join(work, 'calls'), '');
  writeFileSync(join(work, 'env'), '');
  const result = spawnSync(WINDOWS_BASH ?? '/bin/bash', [SCRIPT, ...args], {
    env: { ...standInEnv(work), STUB: work, GITHUB_ENV: join(work, 'env') },
    encoding: 'utf8',
  });

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    githubEnv: readFileSync(join(work, 'env'), 'utf8'),
    calls: readFileSync(join(work, 'calls'), 'utf8'),
  };
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'signing-identity-'));
  certificates.g2 = leaf('g2', 'G2', 'Developer ID Application');
  certificates.old = leaf('old', 'Apple Certification Authority', 'Developer ID Application');
});

after(() => rmSync(dir, { recursive: true, force: true }));

const DEVELOPER_ID = `Developer ID Application: ${HOLDER}`;

/** Everything the log shows outside the mask commands themselves. */
const unmasked = (stdout: string) =>
  stdout
    .split('\n')
    .filter((line) => !line.startsWith('::add-mask::'))
    .join('\n');

test('a G2 Developer ID certificate: names masked first, issuer printed, no warning', () => {
  // The decoy comes first; the certificate is picked by the identity's fingerprint.
  const result = run(['keychain', 'Developer ID Application', 'APPLE_SIGNING_IDENTITY'], {
    identity: DEVELOPER_ID,
    pems: [certificates.old ?? '', certificates.g2 ?? ''],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').slice(0, 3), [
    `::add-mask::${DEVELOPER_ID}`,
    `::add-mask::${HOLDER}`,
    '::add-mask::Pat Example',
  ]);
  assert.doesNotMatch(unmasked(result.stdout), /Pat Example/);
  assert.match(result.stdout, /Developer ID certificate issuer: .*OU=G2/);
  assert.doesNotMatch(result.stdout, /::warning::/);
  assert.equal(result.githubEnv, `APPLE_SIGNING_IDENTITY=${DEVELOPER_ID}\n`);
  assert.match(result.calls, /find-identity -v -p codesigning keychain/);
  assert.match(
    result.calls,
    new RegExp(`find-certificate -a -c Developer ID Application: .* -Z -p keychain`),
  );
});

test('a certificate from the previous Developer ID authority warns about 2027-02-01', () => {
  const result = run(['keychain', 'Developer ID Application'], {
    identity: DEVELOPER_ID,
    pems: [certificates.old ?? ''],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /issuer: .*OU=Apple Certification Authority/);
  assert.match(result.stdout, /^::warning::.*not issued by the G2 authority.*2027-02-01/m);
  assert.equal(result.githubEnv, '');
});

test('an Apple Distribution identity is masked and its issuer left alone', () => {
  const identity = `Apple Distribution: ${HOLDER}`;
  const result = run(['keychain', 'Apple Distribution'], { identity, pems: [certificates.g2 ?? ''] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^::add-mask::Apple Distribution: Pat`, 'm'));
  assert.doesNotMatch(unmasked(result.stdout), /Pat Example/);
  assert.doesNotMatch(result.calls, /find-certificate/);
});

test('no identity of the asked type, and an unknown type, fail', () => {
  const other = run(['keychain', 'Apple Distribution'], {
    identity: DEVELOPER_ID,
    pems: [certificates.g2 ?? ''],
  });
  assert.equal(other.status, 1);
  assert.match(other.stdout, /::error::The keychain holds no valid Apple Distribution identity/);
  assert.equal(run(['keychain', 'Developer ID Application']).status, 1);
  assert.equal(run(['keychain', 'Mac Developer']).status, 2);
  assert.equal(run(['keychain']).status, 2);
});
