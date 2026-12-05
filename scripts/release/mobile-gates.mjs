#!/usr/bin/env node
// What one mobile-release.yml run does: which phone lanes build, whether each signs, validates and
// uploads, and which Xcode runner the iOS lane takes. scripts/mobile-gates.test.ts holds the rules.
//
// It receives only booleans about the secrets (HAS_<NAME>=true|false), never a secret value, so the
// job that decides holds nothing worth stealing.
//
//   - A dry run (anything but dry_run=false) uploads nothing. It builds unsigned unless sign=true.
//   - dry_run=false signs, validates and uploads. A lane with its signing secrets but without the
//     store's fails.
//   - A lane with none of its signing or store secrets (APPLE_TEAM_ID, which the desktop lane reads
//     too, doesn't count) still builds, unsigned, and warns. With dry_run=false as well: such a run
//     can pass having uploaded nothing.
//   - A half-configured lane that asks to sign fails here, before an hour of building.
//
// Appends key=value lines to $GITHUB_OUTPUT (stdout without it), prints ::warning:: and ::error::
// annotations, and exits 1 on an error.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LANES = {
  ios: {
    label: 'iOS',
    store: 'TestFlight',
    signing: [
      'IOS_DIST_CERT_P12_BASE64',
      'IOS_DIST_CERT_PASSWORD',
      'IOS_PROVISIONING_PROFILE_BASE64',
      'IOS_EXTENSION_PROVISIONING_PROFILE_BASE64',
      'IOS_WIDGETS_PROVISIONING_PROFILE_BASE64',
      'APPLE_TEAM_ID',
    ],
    // The desktop lane reads APPLE_TEAM_ID too, so on its own it says nothing about iOS signing.
    shared: ['APPLE_TEAM_ID'],
    upload: ['APPSTORE_ISSUER_ID', 'APPSTORE_KEY_ID', 'APPSTORE_PRIVATE_KEY'],
    validates: true,
  },
  android: {
    label: 'Android',
    store: 'the Play internal track',
    signing: [
      'ANDROID_KEYSTORE_BASE64',
      'ANDROID_KEYSTORE_PASSWORD',
      'ANDROID_KEY_ALIAS',
      'ANDROID_KEY_PASSWORD',
    ],
    shared: [],
    upload: ['PLAY_SERVICE_ACCOUNT_JSON'],
    // r0adkll/upload-google-play has no validate-only mode, so an Android dry run never calls Play.
    validates: false,
  },
};

export const SECRET_NAMES = Object.values(LANES).flatMap((lane) => [...lane.signing, ...lane.upload]);

// App Store Connect takes at most three numbers as an app version.
const IOS_VERSION = /^\d+(\.\d+){1,2}$/;
const XCODE_VERSION = /^(26|27)(\.\d+){1,2}$/;
const RUNNERS = { 26: 'macos-26', 27: 'xcode-27' };

function lanesFor({ eventName, ref, platform }, errors) {
  if (eventName === 'push') {
    if (ref.startsWith('refs/tags/mobile-release-v')) {
      return ['ios', 'android'];
    }

    return ref.startsWith('refs/tags/ios-v')
      ? ['ios']
      : ref.startsWith('refs/tags/android-v')
        ? ['android']
        : [];
  }

  switch (platform || 'ios') {
    case 'ios':
      return ['ios'];
    case 'android':
      return ['android'];
    case 'both':
      return ['ios', 'android'];
    default:
      errors.push(`platform must be ios, android or both, not ${platform}`);

      return [];
  }
}

/** One requested lane: whether it signs, validates and uploads, and the sentence that says so. */
function plan(lane, { sign, dryRun, has }, { errors, warnings }) {
  const { label, store } = lane;
  const missingSigning = lane.signing.filter((name) => !has[name]);
  const missingUpload = lane.upload.filter((name) => !has[name]);
  const ownSigning = lane.signing.filter((name) => !lane.shared.includes(name) && has[name]);
  const unsigned = (note) => ({ sign: false, validate: false, upload: false, note });

  if (!sign) {
    return unsigned('unsigned build, nothing uploaded: a dry run signs only with sign=true');
  }

  if (missingSigning.length > 0) {
    if (ownSigning.length === 0 && missingUpload.length === lane.upload.length) {
      const note = `unsigned build, nothing uploaded: no ${label} signing secrets are configured`;
      warnings.push(`${label}: ${note}.`);

      return unsigned(note);
    }

    errors.push(
      `${label} signing is half-configured. Missing: ${[...missingSigning, ...missingUpload].join(' ')}`,
    );

    return unsigned('not run');
  }

  if (missingUpload.length === 0) {
    const validate = lane.validates;
    if (dryRun) {
      return {
        sign: true,
        validate,
        upload: false,
        note: `signed${validate ? ' and validated with App Store Connect' : ''}, not uploaded: dry run`,
      };
    }

    return { sign: true, validate, upload: true, note: `signed and uploaded to ${store}` };
  }

  if (missingUpload.length < lane.upload.length) {
    errors.push(
      `${label}: the ${store} credentials are half-configured. Missing: ${missingUpload.join(' ')}`,
    );

    return unsigned('not run');
  }

  if (!dryRun) {
    errors.push(
      `${label}: dry_run=false asks to upload to ${store}, but ${missingUpload.join(' ')} is not set.`,
    );

    return unsigned('not run');
  }

  const note = `signed, not uploaded: dry run${lane.validates ? ', and not validated: no App Store Connect key' : ''}`;
  if (lane.validates) {
    warnings.push(`${label}: ${note}.`);
  }

  return { sign: true, validate: false, upload: false, note };
}

export function decide({
  eventName = '',
  ref = '',
  dryRun = '',
  sign = '',
  platform = '',
  xcodeVersion = '',
  versionName = '',
  has = {},
}) {
  const errors = [];
  const warnings = [];
  // A tag push (only after `ci-local restore`) releases, as it did before the workflow was gated.
  // Otherwise only the literal dry_run=false uploads: a missing input is a dry run.
  const isPush = eventName === 'push';
  const isDryRun = isPush ? false : dryRun !== 'false';
  const signs = !isDryRun || sign === 'true';
  const requested = lanesFor({ eventName, ref, platform }, errors);
  const xcode = xcodeVersion || '26.6';
  const outputs = {
    dry_run: String(isDryRun),
    xcode_version: xcode,
    ios_runner: RUNNERS[xcode.split('.')[0]] ?? RUNNERS[26],
  };

  if (requested.includes('ios')) {
    if (!XCODE_VERSION.test(xcode)) {
      errors.push(`xcode_version must be a 26.x or 27.x Xcode such as 26.6 or 27.1, not ${xcode}`);
    }

    if (!IOS_VERSION.test(versionName)) {
      errors.push(`An iOS app version is two or three numbers, such as 2026.11.17, not ${versionName}`);
    }
  }

  for (const [key, lane] of Object.entries(LANES)) {
    const run = requested.includes(key);
    const result = run
      ? plan(lane, { sign: signs, dryRun: isDryRun, has }, { errors, warnings })
      : { sign: false, validate: false, upload: false, note: 'not requested' };
    outputs[`run_${key}`] = String(run);
    outputs[`${key}_sign`] = String(result.sign);
    outputs[`${key}_upload`] = String(result.upload);
    if (lane.validates) {
      outputs[`${key}_validate`] = String(result.validate);
    }

    outputs[`${key}_note`] = result.note;
  }

  return { outputs, errors, warnings };
}

export function main(env = process.env, out = console.log) {
  const has = Object.fromEntries(SECRET_NAMES.map((name) => [name, env[`HAS_${name}`] === 'true']));
  const { outputs, errors, warnings } = decide({
    eventName: env.EVENT_NAME,
    ref: env.GITHUB_REF,
    dryRun: env.DRY_RUN_INPUT,
    sign: env.SIGN_INPUT,
    platform: env.PLATFORM_INPUT,
    xcodeVersion: env.XCODE_VERSION_INPUT,
    versionName: env.VERSION_NAME,
    has,
  });

  for (const warning of warnings) {
    out(`::warning::${warning}`);
  }

  for (const error of errors) {
    out(`::error::${error}`);
  }

  if (errors.length > 0) {
    return 1;
  }

  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  }

  for (const line of lines) {
    out(line);
  }

  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
