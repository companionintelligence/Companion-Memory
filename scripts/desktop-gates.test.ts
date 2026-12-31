/**
 * desktop-release.yml's gates, and desktop-build.yml's platform choice.
 *
 *   1. The wiring: a dispatch is a dry run that signs nothing; secrets reach a job only on a run
 *      that signs; the build jobs hold no signing environment or OIDC token; a Release and the
 *      update feed need dry_run=false and take only signed artifacts, by exact name.
 *   2. The shell: the workflow's own run blocks, executed under /bin/bash (3.2 on a Mac).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

import { standInEnv, WINDOWS_BASH } from './stand-ins';

const ROOT = process.cwd();
const FILE = 'desktop-release.yml';

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Job {
  if?: string;
  uses?: string;
  needs?: string | string[];
  environment?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  'continue-on-error'?: string;
  steps?: Step[];
}

interface Workflow {
  on: {
    workflow_dispatch?: { inputs?: Record<string, { default?: unknown }> };
    workflow_call?: { outputs?: Record<string, unknown> };
  };
  concurrency?: { group?: string };
  jobs: Record<string, Job>;
}

const workflow = (name: string) =>
  parse(readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8')) as Workflow;

const desktop = workflow(FILE);

function job(name: string) {
  const found = desktop.jobs[name];
  assert.ok(found, `${FILE} has no job ${name}`);

  return found;
}

function step(jobName: string, stepName: string) {
  const found = job(jobName).steps?.find((s) => s.name === stepName || s.id === stepName);
  assert.ok(found, `${FILE} ${jobName} has no step "${stepName}"`);

  return found;
}

const allSteps = () =>
  Object.entries(desktop.jobs).flatMap(([name, j]) => (j.steps ?? []).map((s) => ({ ...s, job: name })));

// ── The wiring ──────────────────────────────────────────────────────────────────────────────

test('a dispatch is a dry run that signs nothing', () => {
  const inputs = desktop.on.workflow_dispatch?.inputs ?? {};
  assert.equal(inputs.dry_run?.default, true);
  assert.equal(inputs.sign?.default, false);
});

test('in every release workflow a dry run queues apart from releases', () => {
  for (const file of [FILE, 'mobile-release.yml', 'release.yml']) {
    assert.ok(
      workflow(file).concurrency?.group?.endsWith(
        "${{ github.event_name != 'push' && inputs.dry_run != false && '-dry-run' || '' }}",
      ),
      file,
    );
  }
});

test('the build and release workflows read only steps and jobs they declare', () => {
  for (const file of [FILE, 'desktop-build.yml', 'mobile-build.yml', 'mobile-release.yml', 'release.yml']) {
    const { jobs } = workflow(file);
    for (const [name, found] of Object.entries(jobs)) {
      const text = JSON.stringify(found);
      const ids = new Set((found.steps ?? []).map((s) => s.id));
      for (const [, id] of text.matchAll(/steps\.([\w-]+)\.(?:outputs|outcome|conclusion)/g)) {
        assert.ok(ids.has(id), `${file} ${name} reads steps.${id}, which it doesn't have`);
      }

      const needs = new Set([found.needs ?? []].flat());
      for (const [, dep, key] of text.matchAll(/needs\.([\w-]+)\.(?:result|outputs\.([\w-]+))/g)) {
        assert.ok(needs.has(dep ?? ''), `${file} ${name} reads needs.${dep} without needing it`);
        if (key) {
          const from = jobs[dep ?? ''];
          const declared = from?.uses?.startsWith('./')
            ? workflow(from.uses.split('/').pop() ?? '').on.workflow_call?.outputs
            : from?.outputs;
          assert.ok(key in (declared ?? {}), `${file} ${name} reads ${dep}.outputs.${key}`);
        }
      }
    }
  }
});

test('no expression is spliced into a run block', () => {
  for (const s of allSteps()) {
    assert.doesNotMatch(s.run ?? '', /\$\{\{/, `${s.job}: ${s.name}`);
  }
});

const APPLE = [
  'APPLE_CERTIFICATE',
  'APPLE_CERTIFICATE_PASSWORD',
  'APPLE_ID',
  'APPLE_PASSWORD',
  'APPLE_TEAM_ID',
];
const AZURE = [
  'AZURE_TENANT_ID',
  'AZURE_CLIENT_ID',
  'AZURE_SUBSCRIPTION_ID',
  'AZURE_SIGNING_ENDPOINT',
  'AZURE_SIGNING_ACCOUNT',
  'AZURE_CERTIFICATE_PROFILE',
];

test('the jobs that only decide learn whether each secret is set, never its value', () => {
  const env = step('signing', 'Check the macOS and Windows signing secrets').env ?? {};
  const asked = Object.keys(env).filter((key) => key.startsWith('HAS_'));
  assert.deepEqual(asked.map((key) => key.slice(4)).sort(), [...APPLE, ...AZURE].sort());

  for (const [jobName, stepName] of [
    ['signing', 'Check the macOS and Windows signing secrets'],
    ['update-manifest', 'Check the production signing keys'],
    ['update-manifest', 'Check the dev signing keys'],
    ['update-feed', 'Check the upload secrets'],
  ]) {
    for (const [key, value] of Object.entries(step(jobName ?? '', stepName ?? '').env ?? {})) {
      if (value.includes('secrets.')) {
        assert.match(value, /^\$\{\{ secrets\.\w+ != '' \}\}$/, `${jobName}: ${key}`);
      }
    }
  }
});

test('Apple secrets reach the macOS job only through expressions gated on signing it', () => {
  const found = (job('macos').steps ?? []).flatMap((s) =>
    Object.values({ ...s.env, ...s.with }).filter((v) => String(v).includes('secrets.')),
  );
  assert.equal(found.length, 6);
  for (const value of found) {
    assert.match(
      String(value),
      /^\$\{\{ needs\.signing\.outputs\.macos == 'true' && secrets\.APPLE_\w+ \|\| '' \}\}$/,
    );
  }
});

test('only windows-sign, which a run that signs Windows creates, can reach Azure', () => {
  const build = job('windows');
  assert.equal(build.environment, undefined);
  assert.doesNotMatch(JSON.stringify(build), /secrets\./);
  const sign = job('windows-sign');
  assert.equal(sign.if, "needs.signing.outputs.windows == 'true'");
  assert.equal(sign.environment, 'production');
  assert.deepEqual(sign.permissions, { 'id-token': 'write' });
  assert.ok(!(sign.steps ?? []).some((s) => s.uses?.startsWith('actions/checkout@')));
  for (const [name, found] of Object.entries(desktop.jobs)) {
    assert.equal(found.permissions?.['id-token'], name === 'windows-sign' ? 'write' : undefined, name);
    if (name !== 'windows-sign') {
      // Another job may ask whether an Azure value is set, never for the value.
      assert.doesNotMatch(JSON.stringify(found), /secrets\.AZURE_\w+\b(?! != '')/, name);
    }
  }

  // It isn't alone in the `production` Environment: the signing check and a production feed
  // upload use it too.
  assert.equal(job('signing').environment, 'production');
  assert.equal(job('update-feed').environment, '${{ needs.version.outputs.update_feed }}');
});

test('every artifact is named by attempt and downloaded by exact name', () => {
  for (const s of allSteps()) {
    if (s.uses?.startsWith('actions/upload-artifact@')) {
      assert.match(String(s.with?.name), /-attempt-\$\{\{ github\.run_attempt \}\}$/, `${s.job}: ${s.name}`);
    }

    if (s.uses?.startsWith('actions/download-artifact@')) {
      assert.equal(s.with?.pattern, undefined, `${s.job}: ${s.name}`);
      const name = String(s.with?.name);
      const output = /^\$\{\{ (needs\.[\w-]+\.outputs\.\w+) \}\}$/.exec(name)?.[1];
      assert.ok(output, `${s.job}: ${s.name} downloads ${name}`);
      // An empty name would download every artifact of the run.
      if (s.job !== 'windows-sign') {
        assert.ok(String(s.if).includes(`${output} != ''`), `${s.job}: ${s.name}`);
      }
    }
  }
});

test('only a signed disk image or installer is ever named for a release', () => {
  assert.match(String(job('macos').outputs?.release_artifact), /needs\.signing\.outputs\.macos == 'true'/);
  assert.match(String(job('windows-sign').outputs?.release_artifact), /'release-windows-attempt-\{0\}'/);
  for (const s of allSteps().filter((s) => s.job === 'release' || s.job === 'update-feed')) {
    assert.doesNotMatch(String(s.with?.name ?? ''), /unsigned_artifact/);
  }
});

test('a Release and the update feed need dry_run=false, and a signed platform must not fail', () => {
  for (const name of ['release', 'update-manifest']) {
    const condition = String(job(name).if);
    assert.match(condition, /needs\.verify-desktop-build-passed\.outputs\.live == 'true'/);
    assert.match(
      condition,
      /\(needs\.macos\.result != 'failure' \|\| needs\.signing\.outputs\.macos != 'true'\)/,
    );
    assert.match(condition, /needs\.windows-sign\.result != 'failure'/);
    // Under !cancelled() a failed job doesn't stop this one by itself.
    assert.match(condition, / && needs\.server-images\.result == 'success' && /, name);
  }

  assert.match(String(job('update-feed').if), /needs\.update-manifest\.result == 'success'/);
});

test('nothing is released without its signed manifest', (t) => {
  // The installed app starts only the server images its own signed manifest lists (image_pins.rs).
  assert.ok(job('release').needs?.includes('update-manifest'));
  assert.match(String(job('release').if), / && needs\.update-manifest\.result == 'success' && /);
  assert.ok(!job('update-manifest').needs?.includes('release'));
  assert.equal(
    step('release', 'Download the signed manifest').with?.name,
    '${{ needs.update-manifest.outputs.manifest_artifact }}',
  );
  // The feed still moves only once the production Release is out.
  assert.match(
    String(job('update-feed').if),
    /\(needs\.release\.result == 'success' \|\| needs\.version\.outputs\.update_feed == 'dev'\)/,
  );

  const script = step('update-manifest', 'Stop without both signing keys').run;
  const env = { FEED: 'production', VERSION: '2026.12.1' };
  assert.equal(runStep(sandbox(t), script, { ...env, READY: 'true' }).status, 0);
  for (const READY of ['false', '']) {
    const stopped = runStep(sandbox(t), script, { ...env, READY });
    assert.equal(stopped.status, 1);
    assert.match(stopped.stdout, /MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA are not both set/);
  }
});

test("only a dry run's builds are marked as no release", () => {
  for (const name of ['macos', 'windows', 'linux']) {
    const builds = (job(name).steps ?? []).filter((s) => s.env?.CI_MEMORY_BUILD_VERSION);
    assert.ok(builds.length > 0, name);
    for (const s of builds) {
      assert.equal(
        s.env?.CI_MEMORY_UNRELEASED_BUILD,
        "${{ needs.verify-desktop-build-passed.outputs.live != 'true' && 'true' || '' }}",
        name,
      );
    }

    assert.ok(job(name).needs?.includes('verify-desktop-build-passed'), name);
  }
});

test('the builds take a pin whose images are still building, and server-images checks it', () => {
  const syncs = allSteps().filter((s) => s.run?.includes('sync-compose-resources.cjs'));
  const pending = "${{ inputs.server_images_run != '' && '1' || '' }}";
  assert.deepEqual(
    syncs.map((s) => [s.job, s.env?.CI_SERVER_IMAGES_PENDING]),
    [
      ['version', pending],
      ['macos', pending],
      ['windows', pending],
      ['linux', pending],
      // These run once the images exist.
      ['server-images', undefined],
      ['update-manifest', undefined],
    ],
  );

  const steps = job('server-images').steps ?? [];
  const wait = steps.findIndex((s) => s.run?.includes('wait-for-server-images.mjs'));
  assert.equal(steps[wait]?.if, "inputs.server_images_run != ''");
  assert.ok(wait >= 0 && wait < steps.findIndex((s) => s.run?.includes('sync-compose-resources.cjs')));
  assert.equal(job('server-images').permissions?.actions, 'read');
});

test('a cancelled run runs neither the release job nor update-manifest', () => {
  for (const name of ['release', 'update-manifest']) {
    const condition = String(job(name).if);
    assert.match(condition, /^!cancelled\(\) && /, name);
    assert.doesNotMatch(condition, /always\(\)/, name);
  }
});

// ── The shell ───────────────────────────────────────────────────────────────────────────────

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['bin', 'temp']) {
    mkdirSync(join(dir, name));
  }

  return dir;
}

function stub(dir: string, name: string, body: string) {
  writeFileSync(join(dir, 'bin', name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(dir, 'bin', name), 0o755);
}

/** Runs a run block the way the runner does (`bash -e`), with the runner's files. */
function runStep(dir: string, script: string | undefined, env: Record<string, string>, cwd = dir) {
  assert.ok(script, 'the step has no run block');
  for (const name of ['output', 'env', 'summary']) {
    writeFileSync(join(dir, name), '');
  }

  writeFileSync(join(dir, 'step.sh'), script);
  const result = spawnSync(WINDOWS_BASH ?? '/bin/bash', ['-e', join(dir, 'step.sh')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...standInEnv(join(dir, 'bin')),
      RUNNER_TEMP: join(dir, 'temp'),
      GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_ENV: join(dir, 'env'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
      ...env,
    },
  });

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: readFileSync(join(dir, 'output'), 'utf8'),
    summary: readFileSync(join(dir, 'summary'), 'utf8'),
  };
}

test('a run releases only on the literal dry_run=false; sign=true signs a dry run', (t) => {
  const dir = sandbox(t);
  const script = step('verify-desktop-build-passed', 'Dry run or release').run;
  for (const [event, dryRun, sign, live, signs] of [
    ['workflow_dispatch', 'true', 'false', 'false', 'false'],
    ['workflow_dispatch', '', '', 'false', 'false'],
    ['workflow_dispatch', 'FALSE', 'false', 'false', 'false'],
    ['workflow_dispatch', 'true', 'true', 'false', 'true'],
    ['workflow_dispatch', 'false', 'false', 'true', 'true'],
    ['push', '', '', 'true', 'true'],
  ]) {
    const result = runStep(dir, script, {
      EVENT_NAME: event ?? '',
      DRY_RUN: dryRun ?? '',
      SIGN: sign ?? '',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, `live=${live}\nsign=${signs}\n`, `${event} ${dryRun} ${sign}`);
    assert.equal(result.summary.includes('Dry run'), live === 'false');
  }
});

test('a platform signs only in a signing run with its whole set; part of it fails that run', (t) => {
  const dir = sandbox(t);
  const script = step('signing', 'Check the macOS and Windows signing secrets').run;
  const run = (sign: string, ...set: string[]) =>
    runStep(dir, script, {
      SIGN: sign,
      ...Object.fromEntries([...APPLE, ...AZURE].map((n) => [`HAS_${n}`, String(set.includes(n))])),
    });

  const dry = run('false', 'APPLE_ID');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.output, 'macos=false\nwindows=false\n');

  assert.equal(run('true', ...APPLE, ...AZURE).output, 'macos=true\nwindows=true\n');

  const shared = run('true', 'APPLE_TEAM_ID', ...AZURE);
  assert.equal(shared.status, 0, shared.stderr);
  assert.equal(shared.output, 'macos=false\nwindows=true\n');
  assert.match(shared.stdout, /::warning::macOS signing secrets are not configured/);

  const half = run('true', 'APPLE_CERTIFICATE', 'APPLE_TEAM_ID');
  assert.equal(half.status, 1);
  assert.match(
    half.stdout,
    /::error::macOS lane is partially configured\. Missing: APPLE_CERTIFICATE_PASSWORD APPLE_ID APPLE_PASSWORD$/m,
  );
});

test('only dotted numbers become a desktop version', (t) => {
  const dir = sandbox(t);
  const script = step('version', 'v').run;
  const run = (VERSION_NAME: string, GITHUB_REF = 'refs/heads/main') =>
    runStep(dir, script, { VERSION_NAME, GITHUB_REF }, ROOT);
  assert.match(run('2026.11.17').output, /^name=2026\.11\.17$/m);
  assert.equal(run('2026.11.17.1').status, 0);
  assert.match(run('', 'refs/tags/desktop-v2026.12.1').output, /^version=2026\.12\.1$/m);
  for (const bad of ['1.0.0-rc1', '2026.01.1', '2026', "1.0'; echo owned", '1.0\nname=evil']) {
    const result = run(bad);
    assert.equal(result.status, 1, bad);
    assert.equal(result.output, '', bad);
  }
});

test('each platform bumps both version files from the environment', (t) => {
  for (const name of ['macos', 'windows', 'linux']) {
    const dir = sandbox(t);
    writeFileSync(join(dir, 'tauri.conf.json'), '{ "version": "0.1.0" }\n');
    // BSD and GNU sed differ, so only what the step asks of it is checked.
    stub(dir, 'sed', 'printf "%s\\n" "$@" > sed-args');
    const script = step(name, 'Bump version').run;
    const result = runStep(dir, script, { APP_VERSION: '2026.11.17' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(join(dir, 'tauri.conf.json'), 'utf8')).version, '2026.11.17');
    assert.match(
      readFileSync(join(dir, 'sed-args'), 'utf8'),
      /^s\/\^version = "\.\*"\/version = "2026\.11\.17"\/\nCargo\.toml$/m,
    );
    assert.notEqual(runStep(dir, script, { APP_VERSION: '' }).status, 0);
  }
});

test('the certificate import hands signing-identity.sh no key material', (t) => {
  const dir = sandbox(t);
  mkdirSync(join(dir, 'repo', 'scripts', 'release'), { recursive: true });
  writeFileSync(
    join(dir, 'repo', 'scripts', 'release', 'signing-identity.sh'),
    'if env | grep -qE "^(CERT_B64|CERT_PASSWORD|KEYCHAIN_PASSWORD)="; then exit 3; fi\n' +
      'printf "%s|" "$@" > "$RUNNER_TEMP/identity-args"\n',
  );
  stub(dir, 'security', 'exit 0');
  stub(dir, 'uuidgen', 'echo 0000');
  const result = runStep(dir, step('macos', 'Import signing certificate').run, {
    CERT_B64: Buffer.from('p12').toString('base64'),
    CERT_PASSWORD: 'secret',
    GITHUB_WORKSPACE: join(dir, 'repo'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(join(dir, 'temp', 'identity-args'), 'utf8'),
    `${join(dir, 'temp')}/signing.keychain-db|Developer ID Application|APPLE_SIGNING_IDENTITY|`,
  );
  assert.equal(existsSync(join(dir, 'temp', 'dist.p12')), false);
});

test('only security import is handed the macOS certificate password, as its argument', (t) => {
  const dir = sandbox(t);
  mkdirSync(join(dir, 'repo', 'scripts', 'release'), { recursive: true });
  // Every stand-in notes whether the password is in its environment.
  const look = `env | grep -q 'stand-in-password' && echo "$0" >> "$RUNNER_TEMP/saw"`;
  writeFileSync(join(dir, 'repo', 'scripts', 'release', 'signing-identity.sh'), `${look}\nexit 0\n`);
  stub(dir, 'security', `${look}\necho "$*" >> "$RUNNER_TEMP/security"`);
  stub(dir, 'uuidgen', `${look}\necho 0000`);
  stub(dir, 'base64', `${look}\nexec /usr/bin/base64 "$@"`);
  const result = runStep(dir, step('macos', 'Import signing certificate').run, {
    CERT_B64: Buffer.from('p12').toString('base64'),
    CERT_PASSWORD: 'stand-in-password',
    GITHUB_WORKSPACE: join(dir, 'repo'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(dir, 'temp', 'saw')), false);
  assert.match(
    readFileSync(join(dir, 'temp', 'security'), 'utf8'),
    /^import \S+ -k \S+ -P stand-in-password /m,
  );
});

test('windows-sign refuses a download without both installers', (t) => {
  const dir = sandbox(t);
  const script = step('windows-sign', 'Check the installers').run;
  mkdirSync(join(dir, 'installers', 'msi'), { recursive: true });
  writeFileSync(join(dir, 'installers', 'msi', 'app.msi'), 'msi');
  assert.equal(runStep(dir, script, {}).status, 1);
  mkdirSync(join(dir, 'installers', 'nsis'));
  writeFileSync(join(dir, 'installers', 'nsis', 'app-setup.exe'), 'exe');
  const result = runStep(dir, script, {});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /app\.msi\ninstallers\/nsis\/app-setup\.exe/);
});

test('the release notes list what was downloaded, and why anything is missing', (t) => {
  const dir = sandbox(t);
  const script = step('release', 'Describe included platforms').run;
  const env = {
    MACOS_SIGNED: 'false',
    MACOS_RESULT: 'success',
    WINDOWS_SIGNED: 'true',
    WINDOWS_RESULT: 'cancelled',
  };
  assert.equal(runStep(dir, script, env).status, 1);
  mkdirSync(join(dir, 'artifacts', 'release-linux'), { recursive: true });
  const partial = runStep(dir, script, env);
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.output, /^names=Linux$/m);
  assert.match(partial.output, /macOS — NOT INCLUDED: the APPLE_\* signing secrets/);
  assert.match(partial.output, /Windows — NOT INCLUDED: the signing job ended as cancelled/);
  mkdirSync(join(dir, 'artifacts', 'release-macos'));
  mkdirSync(join(dir, 'artifacts', 'release-windows'));
  assert.match(runStep(dir, script, env).output, /^names=macOS, Windows, Linux$/m);
});

test('the feed upload names the secret it lacks', (t) => {
  const dir = sandbox(t);
  const script = step('update-feed', 'Check the upload secrets').run;
  const run = (token: string, account: string) =>
    runStep(dir, script, {
      HAS_CF_R2_DL_API_TOKEN: token,
      HAS_CF_ACCOUNT_ID: account,
      FEED: 'production',
      VERSION: '2026.12.1',
    });
  assert.equal(run('true', 'true').output, 'ready=true\n');
  const missing = run('true', 'false');
  assert.equal(missing.output, 'ready=false\n');
  assert.match(missing.stdout, /Not set on the production Environment: CF_ACCOUNT_ID\./);
});

test('desktop-build adds the experimental ARM legs only on request, and they cannot fail it', (t) => {
  const build = workflow('desktop-build.yml');
  assert.equal(build.on.workflow_dispatch?.inputs?.arm?.default, false);
  assert.equal(build.jobs.build?.['continue-on-error'], '${{ matrix.experimental == true }}');
  const legs = (ARM: string) => {
    const result = runStep(sandbox(t), build.jobs.plan?.steps?.[0]?.run, { ARM });
    assert.equal(result.status, 0, result.stderr);

    return JSON.parse(result.output.replace(/^matrix=/, '')) as {
      target: string;
      experimental?: boolean;
    }[];
  };

  const released = [
    'aarch64-apple-darwin',
    'x86_64-apple-darwin',
    'x86_64-unknown-linux-gnu',
    'x86_64-pc-windows-msvc',
  ];
  assert.deepEqual(
    legs('false').map((leg) => leg.target),
    released,
  );
  const all = legs('true');
  assert.deepEqual(
    all.filter((leg) => !leg.experimental).map((leg) => leg.target),
    released,
  );
  assert.deepEqual(
    all.filter((leg) => leg.experimental).map((leg) => leg.target),
    ['aarch64-unknown-linux-gnu', 'aarch64-pc-windows-msvc'],
  );
});

test('the unsigned build names bundles only where the leg does', (t) => {
  const script = workflow('desktop-build.yml').jobs.build?.steps?.find(
    (s) => s.name === 'Build (Tauri, unsigned)',
  )?.run;
  for (const [bundles, flags] of [
    ['', ''],
    ['deb,rpm', '-b\ndeb,rpm\n'],
  ]) {
    const dir = sandbox(t);
    stub(dir, 'yarn', 'printf "%s\\n" "$@" > args');
    const result = runStep(dir, script, { TARGET: 'a-target', BUNDLES: bundles ?? '' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(dir, 'args'), 'utf8'),
      `tauri\nbuild\n--target\na-target\n-c\n{"bundle":{"createUpdaterArtifacts":false}}\n${flags}`,
    );
  }
});
