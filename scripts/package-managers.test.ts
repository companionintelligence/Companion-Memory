/**
 * Homebrew and Scoop: scripts/release/update-package-managers.mjs moves the Memory Desktop cask and
 * Scoop manifest to a new desktop Release. desktop-release.yml runs it once the Release is out.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import {
  BUCKET,
  caskVersion,
  findAsset,
  main,
  scoopVersion,
  TAP,
  updateCask,
  updateScoop,
} from './release/update-package-managers.mjs';

const ROOT = process.cwd();
const DOWNLOAD = 'https://github.com/companionintelligence/Companion-Memory/releases/download';
const SHA = (c: string) => c.repeat(64);

// The parts of the cask in homebrew-tap that the script touches, as they were for 2026.12.29.
const CASK = `cask "companion-memory" do
  version "2026.12.29"
  sha256 "${SHA('3')}"

  url "${DOWNLOAD}/desktop-v#{version}/Companion.Memory_#{version}_universal.dmg"
  name "Companion Memory"

  livecheck do
    url :url
    regex(/^desktop-v?(\\d+(?:\\.\\d+)+)$/i)
  end

  app "Companion Memory.app"
end
`;

const SCOOP = `{
  "version": "2026.12.29",
  "depends": "extras/vcredist2022",
  "architecture": {
    "64bit": {
      "url": "${DOWNLOAD}/desktop-v2026.12.29/Companion.Memory_2026.12.29_x64-setup.exe#/dl.exe",
      "hash": "${SHA('b')}"
    }
  },
  "installer": {
    "file": "dl.exe",
    "args": ["/S"]
  },
  "checkver": {
    "url": "https://github.com/companionintelligence/Companion-Memory/releases",
    "regex": "tag/desktop-v([\\\\d.]+)\\""
  },
  "autoupdate": {
    "architecture": {
      "64bit": {
        "url": "${DOWNLOAD}/desktop-v$version/Companion.Memory_$version_x64-setup.exe#/dl.exe"
      }
    }
  }
}
`;

function release(
  tag: string,
  fileVersion: string,
  digest: (c: string) => string | undefined = (c) => `sha256:${SHA(c)}`,
) {
  const asset = (suffix: string, c: string) => ({
    name: `Companion.Memory_${fileVersion}_${suffix}`,
    browser_download_url: `${DOWNLOAD}/${tag}/Companion.Memory_${fileVersion}_${suffix}`,
    digest: digest(c),
  });

  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [asset('universal.dmg', 'd'), asset('x64-setup.exe', 'e'), asset('amd64.deb', 'f')],
  };
}

test('the installers are found by their names, with the version and hash GitHub keeps', () => {
  const found = findAsset(release('desktop-v2026.12.23.1', '2026.12.23'), '_universal.dmg');
  assert.deepEqual(found, {
    name: 'Companion.Memory_2026.12.23_universal.dmg',
    url: `${DOWNLOAD}/desktop-v2026.12.23.1/Companion.Memory_2026.12.23_universal.dmg`,
    fileVersion: '2026.12.23',
    sha256: SHA('d'),
  });
  assert.equal(findAsset({ tag_name: 'x', assets: [] }, '_universal.dmg'), null);
  assert.equal(
    findAsset(
      release('desktop-v1.0.0', '1.0.0', () => undefined),
      '_universal.dmg',
    )?.sha256,
    null,
  );
  const two = release('desktop-v1.0.0', '1.0.0');
  two.assets.push({ ...two.assets[0]!, name: 'Other_1.0.0_universal.dmg' });
  assert.throws(() => findAsset(two, '_universal.dmg'), /has 2 files ending _universal\.dmg/);
});

test('the release that was moved by hand comes out the same', () => {
  const dmg = { version: '2026.12.29', fileVersion: '2026.12.29', sha256: SHA('3') };
  assert.equal(
    updateCask(CASK, {
      ...dmg,
      url: `${DOWNLOAD}/desktop-v2026.12.29/Companion.Memory_2026.12.29_universal.dmg`,
    }),
    CASK,
  );
  assert.equal(
    updateScoop(SCOOP, {
      version: '2026.12.29',
      url: `${DOWNLOAD}/desktop-v2026.12.29/Companion.Memory_2026.12.29_x64-setup.exe`,
      sha256: SHA('b'),
    }),
    SCOOP,
  );
});

test("a re-cut takes the tag's version while the cask names its files in full until the next release", () => {
  const url = `${DOWNLOAD}/desktop-v2026.12.29.1/Companion.Memory_2026.12.29_universal.dmg`;
  const recut = updateCask(CASK, {
    version: '2026.12.29.1',
    fileVersion: '2026.12.29',
    url,
    sha256: SHA('d'),
  });
  assert.equal(caskVersion(recut), '2026.12.29.1');
  assert.match(recut, new RegExp(`^  sha256 "${SHA('d')}"$`, 'm'));
  assert.match(recut, new RegExp(`^  url "${url.replaceAll('.', '\\.')}"$`, 'm'));
  assert.match(recut, /^ {4}url :url$/m);

  const next = updateCask(recut, {
    version: '2026.12.30',
    fileVersion: '2026.12.30',
    url: `${DOWNLOAD}/desktop-v2026.12.30/Companion.Memory_2026.12.30_universal.dmg`,
    sha256: SHA('3'),
  });
  assert.equal(next, CASK.replace('"2026.12.29"', '"2026.12.30"'));

  const exe = `${DOWNLOAD}/desktop-v2026.12.29.1/Companion.Memory_2026.12.29_x64-setup.exe`;
  const scoop = updateScoop(SCOOP, { version: '2026.12.29.1', url: exe, sha256: SHA('e') });
  const parsed = JSON.parse(scoop);
  assert.equal(scoopVersion(scoop), '2026.12.29.1');
  assert.deepEqual(parsed.architecture['64bit'], { url: `${exe}#/dl.exe`, hash: SHA('e') });
  assert.equal(
    parsed.autoupdate.architecture['64bit'].url,
    JSON.parse(SCOOP).autoupdate.architecture['64bit'].url,
  );
  assert.equal(scoop.split('\n').length, SCOOP.split('\n').length, 'the layout stays');
});

test('a file of a shape the script does not know is refused, not guessed at', () => {
  const both = { version: '1.0.0', fileVersion: '1.0.0', url: 'u', sha256: SHA('a') };
  const perArch = CASK.replace(/^ {2}sha256 .*$/m, `  sha256 arm: "${SHA('1')}", intel: "${SHA('2')}"`);
  assert.throws(() => updateCask(perArch, both), /Expected one sha256 line, found 0/);
  assert.throws(() => updateCask(`${CASK}\n  url "x"\n`, both), /Expected one url line, found 2/);
  assert.throws(() => updateScoop(SCOOP.replace('"hash"', '"hashes"'), both), /Expected one "hash", found 0/);
});

interface Call {
  method: string;
  path: string;
  token?: string;
  body?: { message: string; content: string; sha: string };
}

function github(found: { release?: object; cask?: string; scoop?: string; fail?: string } = {}) {
  const calls: Call[] = [];
  const call = async (
    method: string,
    path: string,
    options: { token?: string; body?: Call['body'] } = {},
  ) => {
    calls.push({ method, path, ...options });
    if (found.fail && path.includes(found.fail)) {
      throw new Error(`${method} ${path} answered 500`);
    }

    if (path.startsWith('repos/o/r/releases/tags/')) {
      return found.release ?? release('desktop-v2026.12.30', '2026.12.30');
    }

    const text = path.includes(TAP.repo) ? (found.cask ?? CASK) : (found.scoop ?? SCOOP);

    return method === 'GET'
      ? { content: Buffer.from(text).toString('base64'), sha: `blob-${path.length}` }
      : {};
  };

  return { calls, call };
}

const ENV = { GH_TOKEN: 'read', GH_REPO: 'o/r', PACKAGE_MANAGERS_TOKEN: 'write' };

test('a new desktop release is committed to the tap and the bucket', async () => {
  const lines: string[] = [];
  const { calls, call } = github();
  assert.equal(
    await main(['desktop-v2026.12.30'], { env: ENV, call, out: (l: string) => void lines.push(l) }),
    0,
  );

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path} ${c.token}`),
    [
      'GET repos/o/r/releases/tags/desktop-v2026.12.30 read',
      `GET repos/${TAP.repo}/contents/${TAP.path} write`,
      `PUT repos/${TAP.repo}/contents/${TAP.path} write`,
      `GET repos/${BUCKET.repo}/contents/${BUCKET.path} write`,
      `PUT repos/${BUCKET.repo}/contents/${BUCKET.path} write`,
    ],
  );
  const [cask, scoop] = calls.filter((c) => c.method === 'PUT').map((c) => c.body);
  assert.equal(cask?.message, 'companion-memory 2026.12.30');
  assert.equal(cask?.sha, `blob-${`repos/${TAP.repo}/contents/${TAP.path}`.length}`);
  assert.equal(caskVersion(Buffer.from(cask?.content ?? '', 'base64').toString()), '2026.12.30');
  assert.equal(scoopVersion(Buffer.from(scoop?.content ?? '', 'base64').toString()), '2026.12.30');
  assert.match(lines.join('\n'), /Homebrew: .* now installs Companion\.Memory_2026\.12\.30_universal\.dmg/);
});

test('nothing moves back or is written twice and a missing installer leaves its file alone', async () => {
  const lines: string[] = [];
  const out = (l: string) => void lines.push(l);

  // An older line re-cut after a newer release.
  let gh = github({ release: release('desktop-v2026.12.23.1', '2026.12.23') });
  assert.equal(await main(['desktop-v2026.12.23.1'], { env: ENV, call: gh.call, out }), 0);
  assert.equal(gh.calls.filter((c) => c.method === 'PUT').length, 0);
  assert.match(lines.join('\n'), /Homebrew has 2026\.12\.29, newer than 2026\.12\.23\.1\. Left as it is\./);

  // Already there, as after a re-run.
  gh = github({
    release: release('desktop-v2026.12.29', '2026.12.29', (c) => `sha256:${SHA(c === 'd' ? '3' : 'b')}`),
  });
  assert.equal(await main(['desktop-v2026.12.29'], { env: ENV, call: gh.call, out }), 0);
  assert.equal(gh.calls.filter((c) => c.method === 'PUT').length, 0);
  assert.match(lines.at(-1) ?? '', /^Scoop already has 2026\.12\.29\.$/);

  // macOS wasn't signed, so the Release has no .dmg.
  const linuxAndWindows = release('desktop-v2026.12.30', '2026.12.30');
  linuxAndWindows.assets = linuxAndWindows.assets.filter((a) => !a.name.endsWith('.dmg'));
  gh = github({ release: linuxAndWindows });
  assert.equal(await main(['desktop-v2026.12.30'], { env: ENV, call: gh.call, out }), 0);
  assert.deepEqual(
    gh.calls.filter((c) => c.method === 'PUT').map((c) => c.path),
    [`repos/${BUCKET.repo}/contents/${BUCKET.path}`],
  );
  assert.ok(
    lines.includes(
      '::notice::desktop-v2026.12.30 has no *_universal.dmg, so Homebrew keeps the version it has.',
    ),
  );
});

test('a file without a digest is hashed and without the token nothing is touched', async () => {
  const hashed: string[] = [];
  const hash = async (url: string) => {
    hashed.push(url);

    return SHA('9');
  };

  const gh = github({ release: release('desktop-v2026.12.30', '2026.12.30', () => undefined) });
  assert.equal(await main(['desktop-v2026.12.30'], { env: ENV, call: gh.call, hash, out: () => {} }), 0);
  assert.equal(hashed.length, 2);
  assert.match(
    Buffer.from(gh.calls[2]?.body?.content ?? '', 'base64').toString(),
    new RegExp(`sha256 "${SHA('9')}"`),
  );

  const lines: string[] = [];
  const none = github();
  const env = { ...ENV, PACKAGE_MANAGERS_TOKEN: '' };
  assert.equal(
    await main(['desktop-v2026.12.30'], { env, call: none.call, out: (l: string) => void lines.push(l) }),
    0,
  );
  assert.deepEqual(none.calls, []);
  assert.match(lines[0] ?? '', /^::notice::CI_PACKAGE_MANAGERS_TOKEN isn't set/);
});

test('a failure stops the job and the command takes one desktop tag', async () => {
  const lines: string[] = [];
  const gh = github({ fail: 'scoop-bucket' });
  assert.equal(
    await main(['desktop-v2026.12.30'], { env: ENV, call: gh.call, out: (l: string) => void lines.push(l) }),
    1,
  );
  assert.match(
    lines.at(-1) ?? '',
    /^::error::GET repos\/companionintelligence\/scoop-bucket\/.* answered 500/,
  );

  for (const usage of [[], ['v2026.12.30'], ['desktop-v2026.12.30', 'x'], ['desktop-vlatest']]) {
    assert.equal(await main(usage, { env: ENV, call: github().call, out: () => {} }), 2, usage.join(' '));
  }
});

test('desktop-release.yml updates them once the Release is out, with the production token', () => {
  const desktop = parse(readFileSync(join(ROOT, '.github', 'workflows', 'desktop-release.yml'), 'utf8')) as {
    jobs: Record<
      string,
      {
        needs?: string[];
        if?: string;
        environment?: string;
        permissions?: Record<string, string>;
        steps?: Array<{ run?: string; env?: Record<string, string> }>;
      }
    >;
  };
  const job = desktop.jobs['package-managers'];
  assert.ok(job);
  assert.deepEqual(job.needs, ['verify-desktop-build-passed', 'version', 'release']);
  assert.equal(
    job.if,
    "!cancelled() && needs.release.result == 'success' && needs.verify-desktop-build-passed.outputs.live == 'true'" +
      " && needs.version.outputs.update_feed == 'production'",
  );
  assert.equal(job.environment, 'production');
  assert.deepEqual(job.permissions, { contents: 'read' });
  const run = job.steps?.at(-1);
  assert.equal(run?.run, 'node scripts/release/update-package-managers.mjs "${TAG}"');
  assert.equal(run?.env?.PACKAGE_MANAGERS_TOKEN, '${{ secrets.CI_PACKAGE_MANAGERS_TOKEN }}');
  assert.equal(run?.env?.TAG, '${{ needs.version.outputs.tag }}');

  // No other job sees the token.
  const others = Object.entries(desktop.jobs).filter(([name]) => name !== 'package-managers');
  assert.doesNotMatch(JSON.stringify(others), /CI_PACKAGE_MANAGERS_TOKEN/);
});
