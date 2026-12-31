/**
 * The phone release's gates: scripts/release/mobile-gates.mjs decides what a mobile-release.yml run
 * signs and uploads, and the workflow has to obey it. Three groups:
 *
 *   1. The rules: a dry run uploads nothing, only dry_run=false releases, and a lane with half its
 *      secrets fails early.
 *   2. The wiring: secrets reach a step only through an expression gated on the decision, artifacts
 *      are stored before any store contact, release.yml is a dry run by default.
 *   3. The shell: the workflow's own run blocks, executed under /bin/bash (3.2 on a Mac) with the
 *      Apple and Android tools stubbed, so what the log shows and which files they write is checked
 *      without a runner.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { parse } from 'yaml';

import { decide, LANES, main, SECRET_NAMES } from './release/mobile-gates.mjs';
import { standInEnv, WINDOWS_BASH } from './stand-ins';

const ROOT = process.cwd();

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
  outputs?: Record<string, string>;
  needs?: string | string[];
  'runs-on'?: string;
  uses?: string;
  permissions?: Record<string, string>;
  steps?: Step[];
  secrets?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Inputs {
  inputs?: Record<string, { default?: unknown }>;
  secrets?: Record<string, unknown>;
}

interface Workflow {
  on: { workflow_dispatch?: Inputs; workflow_call?: Inputs };
  jobs: Record<string, Job>;
}

const workflow = (name: string) =>
  parse(readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8')) as Workflow;

function job(file: string, name: string) {
  const found = workflow(file).jobs[name];
  assert.ok(found, `${file} has no job ${name}`);

  return found;
}

function step(file: string, jobName: string, stepName: string) {
  const found = job(file, jobName).steps?.find((s) => s.name === stepName);
  assert.ok(found, `${file} ${jobName} has no step "${stepName}"`);

  return found;
}

// ── The rules ───────────────────────────────────────────────────────────────────────────────

const all = (...lanes: ('ios' | 'android')[]) =>
  Object.fromEntries(lanes.flatMap((l) => [...LANES[l].signing, ...LANES[l].upload]).map((n) => [n, true]));

const without = (has: Record<string, boolean>, ...names: string[]) =>
  Object.fromEntries(Object.entries(has).filter(([name]) => !names.includes(name)));

function gates(options: Record<string, unknown>) {
  const result = decide({ versionName: '2026.11.17', ...options });

  return { ...result, outputs: result.outputs as Record<string, string> };
}

test('a dry run is the default: anything but dry_run=false uploads nothing', () => {
  for (const dryRun of [undefined, '', 'true', 'False', 'no']) {
    const { outputs, errors } = gates({ dryRun, platform: 'both', has: all('ios', 'android') });
    assert.deepEqual(errors, []);
    assert.equal(outputs.dry_run, 'true');
    for (const key of ['ios_sign', 'ios_validate', 'ios_upload', 'android_sign', 'android_upload']) {
      assert.equal(outputs[key], 'false', `${key} with dry_run=${dryRun}`);
    }
  }
});

test('sign=true signs and validates a dry run without uploading', () => {
  const { outputs, errors } = gates({
    dryRun: 'true',
    sign: 'true',
    platform: 'both',
    has: all('ios', 'android'),
  });
  assert.deepEqual(errors, []);
  assert.equal(outputs.ios_sign, 'true');
  assert.equal(outputs.ios_validate, 'true');
  assert.equal(outputs.ios_upload, 'false');
  assert.equal(outputs.android_sign, 'true');
  assert.equal(outputs.android_upload, 'false');
});

test('dry_run=false with every secret signs and uploads', () => {
  const { outputs, errors, warnings } = gates({
    dryRun: 'false',
    platform: 'both',
    has: all('ios', 'android'),
  });
  assert.deepEqual([errors, warnings], [[], []]);
  for (const key of ['ios_sign', 'ios_validate', 'ios_upload', 'android_sign', 'android_upload']) {
    assert.equal(outputs[key], 'true', key);
  }
});

test('a lane with no secrets builds unsigned and says so; the shared team ID alone does not count', () => {
  for (const has of [{}, { APPLE_TEAM_ID: true }]) {
    const { outputs, errors, warnings } = gates({ dryRun: 'false', platform: 'both', has });
    assert.deepEqual(errors, []);
    assert.equal(outputs.run_ios, 'true');
    assert.equal(outputs.ios_sign, 'false');
    assert.equal(outputs.android_upload, 'false');
    assert.equal(warnings.length, 2);
    assert.match(outputs.ios_note ?? '', /unsigned build, nothing uploaded: no iOS signing secrets/);
  }
});

test('a half-configured lane fails the plan and names what is missing', () => {
  const half = gates({ dryRun: 'true', sign: 'true', has: without(all('ios'), 'IOS_DIST_CERT_PASSWORD') });
  assert.match(half.errors.join('\n'), /iOS signing is half-configured\. Missing: IOS_DIST_CERT_PASSWORD$/);

  const keysOnly = gates({ dryRun: 'false', has: { APPSTORE_ISSUER_ID: true, APPSTORE_KEY_ID: true } });
  assert.match(keysOnly.errors.join('\n'), /half-configured/);

  const partStore = gates({ dryRun: 'true', sign: 'true', has: without(all('ios'), 'APPSTORE_KEY_ID') });
  assert.match(
    partStore.errors.join('\n'),
    /TestFlight credentials are half-configured\. Missing: APPSTORE_KEY_ID/,
  );

  // Store secrets without any signing secret are a partial set too.
  const storeOnly = gates({
    dryRun: 'true',
    sign: 'true',
    platform: 'android',
    has: { PLAY_SERVICE_ACCOUNT_JSON: true },
  });
  assert.match(storeOnly.errors.join('\n'), /Android signing is half-configured\. Missing: ANDROID_/);

  // Not signing, so nothing is checked.
  assert.deepEqual(gates({ dryRun: 'true', has: { IOS_DIST_CERT_PASSWORD: true } }).errors, []);
});

test('signing without store credentials: allowed in a dry run, an error for a release', () => {
  const signingOnly = without(all('ios', 'android'), ...LANES.ios.upload, ...LANES.android.upload);
  const dry = gates({ dryRun: 'true', sign: 'true', platform: 'both', has: signingOnly });
  assert.deepEqual(dry.errors, []);
  assert.equal(dry.outputs.ios_sign, 'true');
  assert.equal(dry.outputs.ios_validate, 'false');
  assert.match(dry.warnings.join('\n'), /iOS: signed, not uploaded: dry run, and not validated/);

  const live = gates({ dryRun: 'false', platform: 'both', has: signingOnly });
  assert.equal(live.errors.length, 2);
  assert.match(live.errors.join('\n'), /PLAY_SERVICE_ACCOUNT_JSON is not set/);
});

test('platform choice, and the legacy tag push', () => {
  assert.equal(gates({}).outputs.run_android, 'false');
  assert.equal(gates({ platform: 'android' }).outputs.run_ios, 'false');
  assert.match(gates({ platform: 'windows' }).errors.join('\n'), /platform must be ios, android or both/);
  const push = gates({
    eventName: 'push',
    ref: 'refs/tags/mobile-release-v1.0.0',
    has: all('ios', 'android'),
  });
  assert.deepEqual(push.errors, []);
  assert.equal(push.outputs.dry_run, 'false');
  assert.equal(push.outputs.ios_upload, 'true');
  assert.equal(push.outputs.android_upload, 'true');
});

test('the Xcode version picks the runner; the iOS version must be App Store shaped', () => {
  assert.deepEqual([gates({}).outputs.xcode_version, gates({}).outputs.ios_runner], ['26.6', 'macos-26']);
  assert.equal(gates({ xcodeVersion: '27.1' }).outputs.ios_runner, 'xcode-27');
  for (const xcodeVersion of ['27', '28.0', '26.6; rm -rf /', 'latest']) {
    assert.match(gates({ xcodeVersion }).errors.join('\n'), /xcode_version must be/, xcodeVersion);
  }

  for (const versionName of ['2026.11.17.1', '1.4.0-rc.1']) {
    assert.match(gates({ versionName }).errors.join('\n'), /two or three numbers/);
    assert.deepEqual(gates({ versionName, platform: 'android', xcodeVersion: 'latest' }).errors, []);
  }
});

test('main reads only booleans and writes the outputs, or nothing when it fails', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-gates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const env = {
    GITHUB_OUTPUT: output,
    DRY_RUN_INPUT: 'false',
    PLATFORM_INPUT: 'ios',
    VERSION_NAME: '2026.11.17',
    ...Object.fromEntries(Object.keys(all('ios')).map((n) => [`HAS_${n}`, 'true'])),
  };
  const lines: string[] = [];
  assert.equal(
    main(env, (line: string) => lines.push(line)),
    0,
  );
  assert.match(readFileSync(output, 'utf8'), /^ios_upload=true$/m);

  writeFileSync(output, '');
  assert.equal(
    main({ ...env, HAS_APPSTORE_KEY_ID: 'false' }, (line: string) => lines.push(line)),
    1,
  );
  assert.equal(readFileSync(output, 'utf8'), '');
  assert.ok(lines.some((line) => line.startsWith('::error::')));
});

// ── The wiring ──────────────────────────────────────────────────────────────────────────────

const MOBILE = 'mobile-release.yml';

test('the plan job learns only whether each secret is set', () => {
  const env = step(MOBILE, 'version', 'Decide what this run builds, signs and uploads').env ?? {};
  for (const name of SECRET_NAMES) {
    assert.equal(env[`HAS_${name}`], `\${{ secrets.${name} != '' }}`);
  }

  const raw = JSON.stringify(job(MOBILE, 'version')).match(/secrets\.\w+\b(?! != '')/g);
  assert.equal(raw, null);
});

test('a secret reaches a lane only through an expression gated on the plan', () => {
  const gate: Record<string, RegExp> = {};
  for (const name of LANES.ios.signing) {
    gate[name] = /^\$\{\{ needs\.version\.outputs\.ios_sign == 'true' && secrets\.\w+ \|\| /;
  }

  for (const name of LANES.ios.upload) {
    gate[name] = /^\$\{\{ needs\.version\.outputs\.ios_(validate|upload) == 'true' && secrets\.\w+ \|\| /;
  }

  for (const name of LANES.android.signing) {
    gate[name] = /^\$\{\{ needs\.version\.outputs\.android_sign == 'true' && secrets\.\w+ \|\| /;
  }

  for (const name of LANES.android.upload) {
    gate[name] = /^\$\{\{ needs\.version\.outputs\.android_upload == 'true' && secrets\.\w+ \|\| /;
  }

  const seen = new Set<string>();
  for (const lane of ['ios', 'ios-upload', 'android', 'android-upload']) {
    for (const s of job(MOBILE, lane).steps ?? []) {
      for (const value of Object.values({ ...s.env, ...s.with }).map(String)) {
        const name = value.match(/secrets\.(\w+)/)?.[1];
        if (!name || name === 'GITHUB_TOKEN') {
          continue;
        }

        assert.match(value, gate[name] ?? /^never$/, `${lane}: ${s.name}`);
        seen.add(name);
      }

      assert.doesNotMatch(s.run ?? '', /\$\{\{/, `${lane}: ${s.name} puts an expression in its script`);
    }
  }

  assert.deepEqual([...seen].sort(), [...SECRET_NAMES].sort());
});

test('dry runs are the default, and the declared secrets match what the plan reads', () => {
  const { on } = workflow(MOBILE);
  for (const trigger of [on.workflow_dispatch, on.workflow_call]) {
    assert.equal(trigger?.inputs?.dry_run?.default, true);
    assert.equal(trigger?.inputs?.sign?.default, false);
    assert.equal(trigger?.inputs?.xcode_version?.default, '26.6');
  }

  assert.deepEqual(Object.keys(on.workflow_call?.secrets ?? {}).sort(), [...SECRET_NAMES].sort());
});

test('uploads happen only on the plan, in jobs that wait for the server images', () => {
  const upload = step(MOBILE, 'ios-upload', 'Upload to TestFlight');
  assert.match(upload.run ?? '', /altool --upload-package /);
  const play = (job(MOBILE, 'android-upload').steps ?? []).filter((s) =>
    s.uses?.startsWith('r0adkll/upload-google-play@'),
  );
  assert.equal(play.length, 1);
  assert.equal(play[0]?.with?.track, 'internal');

  for (const lane of ['ios', 'android'] as const) {
    const uploading = job(MOBILE, `${lane}-upload`);
    assert.deepEqual(uploading.needs, ['version', lane, 'server-images']);
    // No always() or !cancelled(): a failed build or a failed wait skips the upload. No other
    // condition either: a run that should upload and has no build must fail, not skip.
    assert.equal(uploading.if, `needs.version.outputs.${lane}_upload == 'true'`);

    const steps = job(MOBILE, lane).steps ?? [];
    const artifacts = steps.flatMap((s, i) => (s.uses?.startsWith('actions/upload-artifact@') ? [i] : []));
    assert.ok(artifacts.length > 0);
    for (const i of artifacts) {
      assert.match(String(steps[i]?.with?.name), /-attempt-\$\{\{ github\.run_attempt \}\}$/);
    }

    // The build job stores its artifact before App Store Connect validates it, and sends nothing.
    const store = steps.findIndex((s) => /secrets\.(APPSTORE|PLAY)_/.test(JSON.stringify(s)));
    assert.ok(store === -1 || artifacts.every((i) => i < store), lane);
    assert.doesNotMatch(JSON.stringify(steps), /--upload-package|upload-google-play|secrets\.PLAY_/, lane);
  }
});

test('the uploads get the artifact the build stored, by the name it stored it under', () => {
  for (const [lane, id] of [
    ['ios', 'ipa'],
    ['android', 'aab'],
  ] as const) {
    const stored = String(job(MOBILE, lane).steps?.find((s) => s.id === id)?.with?.name);
    const download = job(MOBILE, `${lane}-upload`).steps?.find((s) =>
      s.uses?.startsWith('actions/download-artifact@'),
    );
    // A bundle signed with the throwaway key has another name, so it can't reach the store.
    assert.equal(
      download?.with?.name,
      stored
        .replace(
          /\$\{\{ needs\.version\.outputs\.android_sign == 'true' && 'upload-key' \|\| 'THROWAWAY-SIGNED' \}\}/,
          'upload-key',
        )
        .replace('${{ github.run_attempt }}', `\${{ needs.${lane}.outputs.${id}_attempt }}`),
    );
    // GitHub empties an output that contains a secret's value, and the key alias is "upload". So
    // the build passes on only a number.
    assert.deepEqual(job(MOBILE, lane).outputs, {
      [`${id}_attempt`]: `\${{ steps.${id}.outcome == 'success' && github.run_attempt || '' }}`,
    });
  }
});

test('the phones count as released only when both apps were uploaded', () => {
  assert.equal(
    workflow('release.yml').jobs['phone-tag']?.if,
    "!cancelled() && needs.phones-ios.result == 'success' && needs.phones-android.result == 'success'" +
      " && needs.phones-ios.outputs.ios_ran == 'true' && needs.phones-android.outputs.android_ran == 'true'",
  );
});

test('neither iOS job keeps its token in a checkout', () => {
  for (const file of ['mobile-build.yml', MOBILE]) {
    const checkouts = (job(file, 'ios').steps ?? []).filter((s) => s.uses?.startsWith('actions/checkout@'));
    // The app and the pinned Safari extension.
    assert.equal(checkouts.length, 2, file);
    for (const s of checkouts) {
      assert.equal(s.with?.['persist-credentials'], false, `${file}: ${s.name}`);
    }
  }
});

test('an uploaded iOS build goes to the TestFlight testers once, from mobile-release.yml', () => {
  const callers = readdirSync(join(ROOT, '.github', 'workflows'))
    .filter((name) => name.endsWith('.yml'))
    .flatMap((name) =>
      Object.values(workflow(name).jobs)
        .filter((candidate) => candidate.uses?.endsWith('/testflight-distribute.yml'))
        .map((candidate) => ({ name, candidate })),
    );

  assert.deepEqual(
    callers.map(({ name }) => name),
    [MOBILE],
  );
  assert.equal(callers[0]?.candidate.if, "needs.ios-upload.outputs.uploaded == 'true'");
  assert.deepEqual(callers[0]?.candidate.with, { build_number: '${{ needs.version.outputs.code }}' });
});

test('no workflow calls the retired altool --upload-app', () => {
  for (const name of readdirSync(join(ROOT, '.github', 'workflows'))) {
    const text = readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8');
    assert.doesNotMatch(text, /altool\s+--upload-app/, name);
  }
});

test('release.yml is a dry run by default and releases only on dry_run=false', () => {
  const release = workflow('release.yml');
  assert.equal(release.on.workflow_dispatch?.inputs?.dry_run?.default, true);
  assert.equal(
    release.jobs.publish?.if,
    "!cancelled() && needs.plan.outputs.live == 'true' && needs.xcode.result == 'success' && needs.tests.result == 'success' && needs.build-images.result == 'success'",
  );
  assert.match(String(release.jobs['build-images']?.if), / && needs\.plan\.outputs\.live == 'true' && /);
  assert.match(String(release.jobs.check?.if), /needs\.plan\.outputs\.live == 'true'/);
  const tagStep = release.jobs.plan?.steps?.find((s) => s.name === 'Create the desktop tag');
  assert.match(String(tagStep?.if), /steps\.mode\.outputs\.live == 'true'/);
  assert.deepEqual(release.jobs['github-release']?.needs, ['plan', 'publish']);
  // The apps build once the tests pass, without waiting for the images, so nothing else keeps a dry run from
  // starting them.
  for (const name of ['desktop', 'phones-ios', 'phones-android']) {
    assert.deepEqual(release.jobs[name]?.needs, ['plan', 'xcode', 'tests'], name);
    assert.match(String(release.jobs[name]?.if), /^!cancelled\(\) && /, name);
    assert.match(String(release.jobs[name]?.if), / && needs\.tests\.result == 'success'( && |$)/, name);
    assert.match(
      String(release.jobs[name]?.if),
      /(^| && )needs\.plan\.outputs\.live == 'true'( && |$)/,
      name,
    );
    assert.doesNotMatch(String(release.jobs[name]?.if), /\|\|/, name);
  }

  // Each is told which run to wait for: this one.
  const desktop = release.jobs.desktop?.steps?.[0]?.run ?? '';
  assert.match(desktop, /gh workflow run desktop-release\.yml .*-f dry_run=false/);
  assert.match(
    desktop,
    /-f server_image_tag="\$\{VERSION\}" \\\n\s+-f server_images_run="\$\{GITHUB_RUN_ID\}"/,
  );

  const declared = Object.keys(workflow(MOBILE).on.workflow_call?.secrets ?? {});
  for (const name of ['phones-ios', 'phones-android']) {
    const phones = release.jobs[name];
    assert.equal(phones?.with?.dry_run, false);
    assert.equal(phones?.with?.server_images_run, '${{ github.run_id }}');
    assert.equal(phones?.permissions?.actions, 'read');
    for (const secret of Object.keys(phones?.secrets ?? {})) {
      assert.ok(
        declared.includes(secret),
        `${name} passes ${secret}, which mobile-release.yml doesn't declare`,
      );
    }
  }
});

// ── The shell ───────────────────────────────────────────────────────────────────────────────

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['bin', 'home', 'temp']) {
    mkdirSync(join(dir, name));
  }

  return dir;
}

function stub(dir: string, name: string, body: string) {
  writeFileSync(join(dir, 'bin', name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(dir, 'bin', name), 0o755);
}

/** Runs a run block the way the runner does (`bash -e`), with the runner's files. */
function runStep(dir: string, script: string, env: Record<string, string> = {}, cwd = dir) {
  const files = Object.fromEntries(['output', 'env', 'summary'].map((n) => [n, join(dir, n)]));
  for (const path of Object.values(files)) {
    writeFileSync(path, '');
  }

  writeFileSync(join(dir, 'step.sh'), script);
  const result = spawnSync(WINDOWS_BASH ?? '/bin/bash', ['-e', join(dir, 'step.sh')], {
    cwd,
    encoding: 'utf8',
    env: {
      ...standInEnv(join(dir, 'bin')),
      HOME: join(dir, 'home'),
      RUNNER_TEMP: join(dir, 'temp'),
      GITHUB_OUTPUT: files.output ?? '',
      GITHUB_ENV: files.env ?? '',
      GITHUB_STEP_SUMMARY: files.summary ?? '',
      ...env,
    },
  });
  const read = (n: string) => readFileSync(files[n] ?? '', 'utf8');

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: read('output'),
    env: read('env'),
    summary: read('summary'),
  };
}

test('the version step names the build from the input or the tag, and refuses anything else', (t) => {
  const dir = sandbox(t);
  const script = step(MOBILE, 'version', 'Version and build number').run ?? '';
  const run = (env: Record<string, string>) =>
    runStep(dir, script, { BUILD_NUMBER_EPOCH: '1767225600', VERSION_NAME_INPUT: '', ...env });
  assert.match(run({ GITHUB_REF: 'refs/tags/ios-v2026.11.17' }).output, /^name=2026\.11\.17\ncode=\d+\n$/);
  assert.match(run({ GITHUB_REF: 'refs/heads/main' }).output, /^name=0\.1\.0\n/);
  const bad = run({ GITHUB_REF: 'refs/heads/main', VERSION_NAME_INPUT: "1.0'; echo owned" });
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stdout, /^owned/m);
});

test('release.yml releases only on the literal dry_run=false', (t) => {
  const dir = sandbox(t);
  const script = step('release.yml', 'plan', 'Dry run or release').run ?? '';
  for (const [input, live] of [
    ['false', 'true'],
    ['true', 'false'],
    ['', 'false'],
    ['FALSE', 'false'],
  ]) {
    const result = runStep(dir, script, { DRY_RUN: input ?? '', GITHUB_REF_NAME: 'v2026.12.1' });
    assert.equal(result.output, `live=${live}\n`, `DRY_RUN=${input}`);
    assert.equal(result.summary.includes('Dry run'), live === 'false');
  }
});

test('release.yml refuses an xcode_version the iOS lane would refuse, before anything is published', (t) => {
  const check = step('release.yml', 'plan', 'Check the Xcode version');
  assert.equal(check.if, undefined);
  assert.equal(check.env?.XCODE_VERSION, "${{ inputs.xcode_version || '26.6' }}");
  assert.doesNotMatch(check.run ?? '', /\$\{\{/);
  const names = job('release.yml', 'plan').steps?.map((s) => s.name) ?? [];
  assert.ok(names.indexOf('Check the Xcode version') < names.indexOf('Create the desktop tag'));
  assert.ok([job('release.yml', 'publish').needs].flat().includes('plan'));

  const dir = sandbox(t);
  for (const version of ['26.6', '27.1', '27.0.1', '26', '16.4', '28.0', '26.6.app/..', 'latest']) {
    const refused = gates({ xcodeVersion: version }).errors.length > 0;
    const result = runStep(dir, check.run ?? '', { XCODE_VERSION: version });
    assert.equal(result.status, refused ? 1 : 0, `${version}: ${result.stdout}${result.stderr}`);
    assert.equal(/^::error::xcode_version must be/m.test(result.stdout), refused, version);
  }
});

test('release.yml looks for the Xcode on the iOS runner before anything is published', () => {
  const found = job('release.yml', 'xcode');
  assert.equal(found.needs, 'plan');
  assert.deepEqual(found.permissions, {});
  assert.doesNotMatch(JSON.stringify(found), /secrets|github\.token/);
  assert.deepEqual(job('release.yml', 'build-images').needs, ['plan', 'xcode']);
  assert.deepEqual(job('release.yml', 'publish').needs, ['plan', 'xcode', 'tests', 'build-images']);

  // The runner the iOS lane's gates pick for each major, and Ubuntu when no phones are built.
  const [older, newer] = ['26.6', '27.1'].map((xcodeVersion) => gates({ xcodeVersion }).outputs.ios_runner);
  assert.equal(
    found['runs-on'],
    `\${{ needs.plan.outputs.phones != 'true' && 'ubuntu-latest' || startsWith(inputs.xcode_version, '27') && '${newer}' || '${older}' }}`,
  );

  // The same check the iOS lane makes, of the same path.
  const check = step('release.yml', 'xcode', 'Check the selected Xcode');
  assert.equal(check.if, "needs.plan.outputs.phones == 'true'");
  assert.equal(
    check.env?.DEVELOPER_DIR,
    "/Applications/Xcode_${{ inputs.xcode_version || '26.6' }}.app/Contents/Developer",
  );
  assert.equal(check.run, step(MOBILE, 'ios', 'Check the selected Xcode').run);
});

test('provisioning profile and team names are masked before the log can show them', (t) => {
  if (process.platform === 'win32' && spawnSync('python3', ['--version']).status !== 0) {
    t.skip('needs python3, which on Windows often only opens the Microsoft Store');

    return;
  }

  const dir = sandbox(t);
  const group = 'group.com.companionintelligence.memory.widgets';
  const profile = (uuid: string, name: string, groups: string[]) =>
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>UUID</key><string>${uuid}</string>` +
        `<key>Name</key><string>${name}</string><key>TeamName</key><string>Example Team</string>` +
        `<key>Entitlements</key><dict><key>com.apple.security.application-groups</key><array>` +
        `${groups.map((g) => `<string>${g}</string>`).join('')}</array></dict></dict></plist>`,
    ).toString('base64');
  stub(dir, 'security', '[[ "$1 $2 $3" == "cms -D -i" ]] && cat "$4"');
  stub(
    dir,
    'plutil',
    `python3 -c 'import plistlib, sys; sys.stdout.write(str(plistlib.loads(sys.stdin.buffer.read())[sys.argv[1]]))' "$2"`,
  );
  const script = step(MOBILE, 'ios', 'Install provisioning profiles').run ?? '';
  const env = {
    PROFILE_B64: profile('UUID-APP', 'Memory App Store', [group]),
    EXTENSION_PROFILE_B64: profile('UUID-EXT', 'Memory Extension Store', []),
    WIDGETS_PROFILE_B64: profile('UUID-WID', 'Memory Widgets Store', [group]),
  };
  const result = runStep(dir, script, env, ROOT);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(
    result.env,
    'PROVISIONING_PROFILE_UUID=UUID-APP\nEXTENSION_PROVISIONING_PROFILE_UUID=UUID-EXT\nWIDGETS_PROVISIONING_PROFILE_UUID=UUID-WID\n',
  );
  const log = result.stdout.split('\n');
  assert.ok(log.includes('::add-mask::Memory Widgets Store'));
  assert.ok(log.includes('::add-mask::Example Team'));
  assert.doesNotMatch(
    log.filter((l) => !l.startsWith('::add-mask::')).join('\n'),
    /Memory .*Store|Example Team/,
  );

  const missing = runStep(dir, script, { ...env, WIDGETS_PROFILE_B64: profile('UUID-WID', 'W', []) }, ROOT);
  assert.equal(missing.status, 1);
  assert.match(
    missing.stdout,
    /::error::The profile in IOS_WIDGETS_PROVISIONING_PROFILE_BASE64 lacks the App Group/,
  );
});

test('only security import is handed the iOS certificate password, as its argument', (t) => {
  const dir = sandbox(t);
  mkdirSync(join(dir, 'scripts', 'release'), { recursive: true });
  // Every stand-in notes whether the password is in its environment.
  const look = `env | grep -q 'stand-in-password' && echo "$0" >> "$RUNNER_TEMP/saw"`;
  writeFileSync(join(dir, 'scripts', 'release', 'signing-identity.sh'), `${look}\nexit 0\n`);
  stub(dir, 'security', `${look}\necho "$*" >> "$RUNNER_TEMP/security"`);
  stub(dir, 'uuidgen', `${look}\necho 0000`);
  stub(dir, 'base64', `${look}\nexec /usr/bin/base64 "$@"`);
  const result = runStep(dir, step(MOBILE, 'ios', 'Import signing certificate').run ?? '', {
    CERT_B64: Buffer.from('p12').toString('base64'),
    CERT_PASSWORD: 'stand-in-password',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(join(dir, 'temp', 'saw')), false);
  assert.match(
    readFileSync(join(dir, 'temp', 'security'), 'utf8'),
    /^import \S+ -k \S+ -P stand-in-password /m,
  );
  assert.equal(existsSync(join(dir, 'temp', 'dist.p12')), false);
});

test('the archive signs only on a signing run, with a per-target profile', (t) => {
  const dir = sandbox(t);
  stub(dir, 'xcodebuild', 'printf "%s\\n" "$@" > "$RUNNER_TEMP/args"');
  const script = step(MOBILE, 'ios', 'Archive').run ?? '';
  const env = {
    NAME: '2026.11.17',
    CODE: '480000',
    PROVISIONING_PROFILE_UUID: 'UUID-APP',
    EXTENSION_PROVISIONING_PROFILE_UUID: 'UUID-EXT',
    WIDGETS_PROVISIONING_PROFILE_UUID: 'UUID-WID',
  };
  const args = () => readFileSync(join(dir, 'temp', 'args'), 'utf8').split('\n');

  assert.equal(runStep(dir, script, { ...env, SIGN: 'false' }).status, 0);
  assert.ok(args().includes('CODE_SIGNING_ALLOWED=NO'));
  assert.ok(args().includes('MARKETING_VERSION=2026.11.17'));
  assert.ok(!args().includes('-xcconfig'));
  assert.ok(!existsSync(join(dir, 'temp', 'signing.xcconfig')));

  assert.equal(runStep(dir, script, { ...env, SIGN: 'true', TEAM_ID: 'ABCDE12345' }).status, 0);
  assert.ok(args().includes('CODE_SIGN_IDENTITY=Apple Distribution'));
  assert.ok(args().includes('DEVELOPMENT_TEAM=ABCDE12345'));
  const xcconfig = readFileSync(join(dir, 'temp', 'signing.xcconfig'), 'utf8');
  assert.match(xcconfig, /^PROFILE_CompanionWidgets = UUID-WID$/m);
  assert.match(xcconfig, /^PROVISIONING_PROFILE_SPECIFIER = \$\(PROFILE_\$\(TARGET_NAME\)\)$/m);
});

test('the export options name all three profiles', (t) => {
  const dir = sandbox(t);
  stub(dir, 'xcodebuild', 'mkdir -p "$RUNNER_TEMP/export"');
  const result = runStep(dir, step(MOBILE, 'ios', 'Export .ipa').run ?? '', {
    TEAM_ID: 'ABCDE12345',
    PROVISIONING_PROFILE_UUID: 'UUID-APP',
    EXTENSION_PROVISIONING_PROFILE_UUID: 'UUID-EXT',
    WIDGETS_PROVISIONING_PROFILE_UUID: 'UUID-WID',
  });
  assert.equal(result.status, 0, result.stderr);
  const plist = readFileSync(join(dir, 'temp', 'ExportOptions.plist'), 'utf8');
  assert.ok(plist.startsWith('<?xml'));
  for (const [id, uuid] of [
    ['app', 'UUID-APP'],
    ['app.SafariWebExtension', 'UUID-EXT'],
    ['app.CompanionWidgets', 'UUID-WID'],
  ]) {
    assert.match(
      plist,
      new RegExp(
        `<key>com\\.companionintelligence\\.${id?.replace('.', '\\.')}</key>\\s*<string>${uuid}</string>`,
      ),
    );
  }
});

test('an Android run that does not sign uses a key made for the run', (t) => {
  const dir = sandbox(t);
  stub(dir, 'keytool', 'printf "%s\\n" "$@" > "$RUNNER_TEMP/keytool"');
  const script = step(MOBILE, 'android', 'Prepare the signing keystore').run ?? '';
  const throwaway = runStep(dir, script, { SIGN: 'false', KEYSTORE_B64: '' });
  assert.equal(throwaway.status, 0, throwaway.stderr);
  const password = throwaway.env.match(/^THROWAWAY_KEY_PASSWORD=(\w{32})$/m)?.[1];
  assert.ok(password);
  assert.ok(throwaway.stdout.includes(`::add-mask::${password}`));
  assert.match(throwaway.env, /^ANDROID_KEYSTORE_PATH=.*\/throwaway\.p12$/m);
  assert.match(readFileSync(join(dir, 'temp', 'keytool'), 'utf8'), /^-genkeypair$/m);

  const real = runStep(dir, script, {
    SIGN: 'true',
    KEYSTORE_B64: Buffer.from('keystore').toString('base64'),
  });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(readFileSync(join(dir, 'temp', 'upload.jks'), 'utf8'), 'keystore');
  assert.doesNotMatch(real.env, /THROWAWAY/);
});

test('the upload keystore is deleted as soon as Gradle ends, whether or not it built', (t) => {
  const script = step(MOBILE, 'android', 'Gradle bundleRelease').run ?? '';
  for (const exit of [0, 7]) {
    const dir = sandbox(t);
    const keystore = join(dir, 'temp', 'upload.jks');
    writeFileSync(keystore, 'keystore');
    // The stand-in notes its arguments only if the keystore is there while it runs.
    writeFileSync(
      join(dir, 'gradlew'),
      `#!/bin/bash\ntest -f "$RUNNER_TEMP/upload.jks" && echo "$*" > "$RUNNER_TEMP/gradle"\nexit ${exit}\n`,
    );
    chmodSync(join(dir, 'gradlew'), 0o755);
    const result = runStep(dir, script);
    assert.equal(result.status, exit, result.stdout + result.stderr);
    assert.equal(readFileSync(join(dir, 'temp', 'gradle'), 'utf8'), 'bundleRelease --no-daemon\n');
    assert.equal(existsSync(keystore), false);
  }
});

test('the summaries report what the steps did', (t) => {
  const dir = sandbox(t);
  const ios = runStep(dir, step(MOBILE, 'ios', 'Summarize').run ?? '', {
    NAME: '2026.11.17',
    CODE: '480000',
    PLAN: 'signed and uploaded to TestFlight',
    SIGNED: 'true',
    ARCHIVE: 'success',
    VALIDATE: 'success',
  });
  assert.equal(ios.status, 0, ios.stderr);
  assert.match(ios.summary, /App Store Connect validation: success/);
  for (const [outcome, testers] of [
    ['failure', false],
    ['success', true],
  ] as const) {
    const sent = runStep(dir, step(MOBILE, 'ios-upload', 'Summarize').run ?? '', {
      NAME: '2026.11.17',
      CODE: '480000',
      UPLOAD: outcome,
    });
    assert.match(sent.summary, new RegExp(`TestFlight upload: ${outcome}`));
    assert.equal(/TestFlight testers/.test(sent.summary), testers);
  }

  const android = runStep(dir, step(MOBILE, 'android', 'Summarize').run ?? '', {
    NAME: '1',
    CODE: '2',
    PLAN: 'unsigned build',
    SIGNED: 'false',
    BUNDLE: 'success',
  });
  assert.match(android.summary, /signed with a throwaway key, not for Play: success/);
  const sent = runStep(dir, step(MOBILE, 'android-upload', 'Summarize').run ?? '', {
    NAME: '1',
    CODE: '2',
    PLAY: '',
  });
  assert.match(sent.summary, /Play internal track upload: not run/);
});

test('mobile-build.yml builds iOS with the Xcode it is asked for, and only 26.x or 27.x', (t) => {
  const build = workflow('mobile-build.yml');
  assert.equal(build.on.workflow_dispatch?.inputs?.xcode_version?.default, '26.6');
  const script = step('mobile-build.yml', 'ios', 'Check the selected Xcode').run ?? '';
  const dir = sandbox(t);
  stub(dir, 'xcodebuild', 'echo "Xcode stub"');
  const developer = join(dir, 'Xcode.app', 'Contents', 'Developer');
  mkdirSync(developer, { recursive: true });
  for (const [version, status] of [
    ['26.6', 0],
    ['27.1', 0],
    ['27.0.1', 0],
    ['26', 1],
    ['25.4', 1],
    ['26.6.app/..', 1],
  ] as const) {
    const result = runStep(dir, script, { XCODE_VERSION: version, DEVELOPER_DIR: developer });
    assert.equal(result.status, status, `${version}: ${result.stdout}${result.stderr}`);
  }

  const missing = runStep(dir, script, { XCODE_VERSION: '26.6', DEVELOPER_DIR: join(dir, 'none') });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /::error::This runner has no/);
});

test('a missing Xcode exits 1 in both iOS lanes, whether or not ls finds another', (t) => {
  const dir = sandbox(t);
  for (const file of ['mobile-build.yml', MOBILE]) {
    const script = step(file, 'ios', 'Check the selected Xcode').run ?? '';
    const check = (ls: string) => {
      stub(dir, 'ls', ls);
      const result = runStep(dir, script, { XCODE_VERSION: '26.6', DEVELOPER_DIR: join(dir, 'none') });
      assert.equal(result.status, 1, `${file}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /::error::This runner has no/);

      return result.stdout;
    };

    // GNU ls (Linux) exits 2 when nothing matches its operand, BSD ls (macOS) exits 1.
    check('echo "ls: cannot access: No such file or directory" >&2; exit 2');
    assert.match(check('echo /Applications/Xcode_26.5.app'), /^\/Applications\/Xcode_26\.5\.app$/m);
  }
});
