/**
 * Homebrew and Scoop: scripts/release/update-package-managers.mjs opens a PR in homebrew-tap and in
 * scoop-bucket that moves the Memory Desktop cask and Scoop manifest to a new desktop Release.
 * desktop-release.yml runs it once the Release is out. GitHub is stubbed: nothing here is sent.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import {
  BUCKET,
  caskVersion,
  changedFields,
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
  body?: Record<string, string>;
}

interface Found {
  release?: object;
  cask?: string;
  scoop?: string;
  /** `<repo>:<branch>` for branches already pushed, with the file on them. */
  branches?: Record<string, string>;
  /** Open PRs per repository, by branch name. */
  pulls?: Record<string, string[]>;
  fail?: string;
}

const PR = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
const decode = (body?: Record<string, string>) => Buffer.from(body?.content ?? '', 'base64').toString();

function github(found: Found = {}) {
  const calls: Call[] = [];
  const call = async (
    method: string,
    path: string,
    options: { token?: string; body?: Call['body'] } = {},
  ) => {
    calls.push({ method, path, ...options });
    if (found.fail && path.includes(found.fail)) {
      throw Object.assign(new Error(`${method} ${path} answered 500`), { status: 500 });
    }

    if (path.startsWith('repos/o/r/releases/tags/')) {
      return found.release ?? release('desktop-v2026.12.30', '2026.12.30');
    }

    const repo = [TAP.repo, BUCKET.repo].find((r) => path.startsWith(`repos/${r}/`)) ?? '?';
    const onMain = repo === TAP.repo ? (found.cask ?? CASK) : (found.scoop ?? SCOOP);
    const file = (text: string, at: string) => ({
      content: Buffer.from(text).toString('base64'),
      sha: `blob-${at}`,
    });
    const missing = () => Object.assign(new Error(`GET ${path} answered 404`), { status: 404 });

    const ref = /\/git\/ref\/heads\/(.+)$/.exec(path)?.[1];
    if (method === 'GET' && ref === 'main') {
      return { object: { sha: 'main-sha' } };
    }

    if (method === 'GET' && ref) {
      if (found.branches?.[`${repo}:${ref}`] === undefined) {
        throw missing();
      }

      return { object: { sha: `${ref}-sha` } };
    }

    const at = /\/contents\/.+\?ref=(.+)$/.exec(path)?.[1];
    if (method === 'GET' && at) {
      return file(at === 'main' ? onMain : (found.branches?.[`${repo}:${at}`] ?? onMain), at);
    }

    if (method === 'GET' && path.includes('/pulls?')) {
      return (found.pulls?.[repo] ?? []).map((ref, i) => ({
        number: 20 + i,
        html_url: PR(repo, 20 + i),
        head: { ref, repo: { full_name: repo } },
      }));
    }

    if (method === 'POST' && path.endsWith('/pulls')) {
      return { number: 31, html_url: PR(repo, 31) };
    }

    return {};
  };

  return { calls, call };
}

const ENV = { GH_TOKEN: 'read', GH_REPO: 'o/r', PACKAGE_MANAGERS_TOKEN: 'write' };

function run(
  argv: string[],
  found: Found = {},
  extra: { env?: object; hash?: (url: string) => Promise<string> } = {},
) {
  const lines: string[] = [];
  const summary = join(mkdtempSync(join(tmpdir(), 'package-managers-')), 'summary.md');
  const gh = github(found);
  const result = main(argv, {
    env: { ...ENV, GITHUB_STEP_SUMMARY: summary, ...extra.env },
    call: gh.call,
    hash: extra.hash,
    out: (l: string) => void lines.push(l),
  });

  return result.then((status: number) => ({
    status,
    lines,
    calls: gh.calls,
    writes: gh.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`),
    summary: (() => {
      try {
        return readFileSync(summary, 'utf8');
      } catch {
        return '';
      }
    })(),
  }));
}

test('a new desktop release opens a PR in the tap and the bucket and merges neither', async () => {
  const { status, calls, writes, lines, summary } = await run(
    ['desktop-v2026.12.30'],
    {},
    {
      env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7' },
    },
  );
  assert.equal(status, 0);

  const branch = 'companion-memory-2026.12.30';
  const tap = `repos/${TAP.repo}`;
  assert.deepEqual(
    calls.slice(0, 8).map((c) => `${c.method} ${c.path} ${c.token}`),
    [
      'GET repos/o/r/releases/tags/desktop-v2026.12.30 read',
      `GET ${tap}/contents/${TAP.path}?ref=main write`,
      `GET ${tap}/pulls?state=open&base=main&per_page=100 write`,
      `GET ${tap}/git/ref/heads/${branch} write`,
      `GET ${tap}/git/ref/heads/main write`,
      `POST ${tap}/git/refs write`,
      `PUT ${tap}/contents/${TAP.path} write`,
      `POST ${tap}/pulls write`,
    ],
  );
  assert.deepEqual(writes, [
    `POST ${tap}/git/refs`,
    `PUT ${tap}/contents/${TAP.path}`,
    `POST ${tap}/pulls`,
    `POST repos/${BUCKET.repo}/git/refs`,
    `PUT repos/${BUCKET.repo}/contents/${BUCKET.path}`,
    `POST repos/${BUCKET.repo}/pulls`,
  ]);

  const [refs, put, pull] = calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(refs?.body, { ref: `refs/heads/${branch}`, sha: 'main-sha' });
  assert.equal(put?.body?.branch, branch);
  assert.equal(put?.body?.message, 'companion-memory 2026.12.30');
  assert.equal(put?.body?.sha, 'blob-main');
  assert.equal(caskVersion(decode(put?.body)), '2026.12.30');
  assert.equal(pull?.body?.title, 'companion-memory 2026.12.30');
  assert.equal(pull?.body?.head, branch);
  assert.equal(pull?.body?.base, 'main');
  assert.equal(
    pull?.body?.body,
    [
      '## Summary',
      '',
      '`brew upgrade --cask companion-memory` installs Memory Desktop 2026.12.30 instead of 2026.12.29.',
      '',
      '## Example',
      '',
      '`brew install --cask companionintelligence/tap/companion-memory` downloads `Companion.Memory_2026.12.30_universal.dmg` from [desktop-v2026.12.30](https://github.com/o/r/releases/tag/desktop-v2026.12.30).',
      '',
      '## What changed',
      '',
      `\`version\` and \`sha256\`. The sha256 \`${SHA('d')}\` is the digest GitHub recorded for \`Companion.Memory_2026.12.30_universal.dmg\` on the Release.`,
      '',
      '## How it was tested',
      '',
      "The [desktop release run](https://github.com/o/r/actions/runs/7) wrote this from the Release and didn't install it.",
      '',
      '## How to try it locally',
      '',
      '`brew install --cask ./Casks/companion-memory.rb`',
      '',
    ].join('\n'),
  );
  const scoopPull = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/pulls'))[1];
  assert.match(scoopPull?.body?.body ?? '', /^`version`, `url` and `hash`\. The hash `e{64}` is the digest/m);
  assert.match(scoopPull?.body?.body ?? '', /`python3 tools\/check-manifests\.py` checks the hash/);
  assert.doesNotMatch(JSON.stringify(calls), /merge/i);

  assert.ok(
    lines.includes(`::notice::Homebrew: ${PR(TAP.repo, 31)} opened for 2026.12.30. Merge it to ship it.`),
  );
  assert.equal(
    summary,
    [
      '### Homebrew and Scoop',
      '',
      `- Homebrew: [${TAP.repo}#31](${PR(TAP.repo, 31)}) opened for 2026.12.30. Merge it to ship it.`,
      `- Scoop: [${BUCKET.repo}#31](${PR(BUCKET.repo, 31)}) opened for 2026.12.30. Merge it to ship it.`,
      '',
      '',
    ].join('\n'),
  );
});

test('a re-run opens nothing twice and updates a branch the Release has moved past', async () => {
  const branch = 'companion-memory-2026.12.30';
  const first = await run(['desktop-v2026.12.30']);
  const [tapFile, bucketFile] = first.calls.filter((c) => c.method === 'PUT').map((c) => decode(c.body));
  const pushed = { [`${TAP.repo}:${branch}`]: tapFile!, [`${BUCKET.repo}:${branch}`]: bucketFile! };
  const open = { [TAP.repo]: [branch], [BUCKET.repo]: [branch] };

  // Both PRs are open with this Release on them: nothing is written.
  let again = await run(['desktop-v2026.12.30'], { branches: pushed, pulls: open });
  assert.equal(again.status, 0);
  assert.deepEqual(again.writes, []);
  assert.match(
    again.summary,
    new RegExp(`Homebrew: \\[${TAP.repo}#20\\]\\(.*\\) is already open for 2026\\.12\\.30`),
  );

  // The last run pushed the branches and stopped before the PRs.
  again = await run(['desktop-v2026.12.30'], { branches: pushed });
  assert.deepEqual(again.writes, [`POST repos/${TAP.repo}/pulls`, `POST repos/${BUCKET.repo}/pulls`]);

  // The installers were uploaded again with new hashes: the branches and the open PRs follow.
  again = await run(['desktop-v2026.12.30'], {
    release: release('desktop-v2026.12.30', '2026.12.30', (c) => `sha256:${SHA(c === 'd' ? '7' : '8')}`),
    branches: pushed,
    pulls: open,
  });
  assert.deepEqual(again.writes, [
    `PUT repos/${TAP.repo}/contents/${TAP.path}`,
    `PATCH repos/${TAP.repo}/pulls/20`,
    `PUT repos/${BUCKET.repo}/contents/${BUCKET.path}`,
    `PATCH repos/${BUCKET.repo}/pulls/20`,
  ]);
  const [put, patch] = again.calls.filter((c) => c.method === 'PUT' || c.method === 'PATCH');
  assert.equal(put?.body?.sha, `blob-${branch}`);
  assert.equal(put?.body?.branch, branch);
  assert.match(decode(put?.body), new RegExp(`sha256 "${SHA('7')}"`));
  assert.match(patch?.body?.body ?? '', new RegExp(`The sha256 \`${SHA('7')}\``));
  assert.match(again.summary, /Homebrew: .* updated for 2026\.12\.30/);
});

test('a PR for a newer version keeps an older one out and an older PR is named for closing', async () => {
  const newer = await run(['desktop-v2026.12.30'], {
    pulls: { [TAP.repo]: ['companion-memory-2026.12.31'], [BUCKET.repo]: ['someone-else'] },
  });
  assert.equal(newer.status, 0);
  assert.deepEqual(newer.writes, [
    `POST repos/${BUCKET.repo}/git/refs`,
    `PUT repos/${BUCKET.repo}/contents/${BUCKET.path}`,
    `POST repos/${BUCKET.repo}/pulls`,
  ]);
  assert.ok(
    newer.lines.includes(
      `::notice::Homebrew has a PR open for 2026.12.31, newer than 2026.12.30: ${PR(TAP.repo, 20)}. Left as it is.`,
    ),
  );

  const older = await run(['desktop-v2026.12.30'], {
    pulls: { [TAP.repo]: ['companion-memory-2026.12.29.1'] },
  });
  assert.match(
    older.summary,
    new RegExp(
      `Homebrew: .* opened for 2026\\.12\\.30\\. Merge it to ship it\\. Also open, for older versions: \\[#20\\]\\(${PR(TAP.repo, 20)}\\) for 2026\\.12\\.29\\.1\\. Close those without merging them\\.`,
    ),
  );
});

test('a re-cut gets a branch and a PR of its own', async () => {
  const recut = await run(['desktop-v2026.12.29.1'], {
    release: release('desktop-v2026.12.29.1', '2026.12.29'),
  });
  const branch = 'companion-memory-2026.12.29.1';
  const [refs, put, pull] = recut.calls.filter((c) => c.method !== 'GET');
  assert.equal(refs?.body?.ref, `refs/heads/${branch}`);
  assert.equal(put?.body?.branch, branch);
  assert.match(
    decode(put?.body),
    /^ {2}url ".*\/desktop-v2026\.12\.29\.1\/Companion\.Memory_2026\.12\.29_universal\.dmg"$/m,
  );
  assert.equal(pull?.body?.title, 'companion-memory 2026.12.29.1');
  assert.match(pull?.body?.body ?? '', /^`version`, `sha256` and `url`\. /m);
});

test('nothing moves back or is written twice and a missing installer leaves its file alone', async () => {
  // An older line re-cut after a newer release.
  let gh = await run(['desktop-v2026.12.23.1'], { release: release('desktop-v2026.12.23.1', '2026.12.23') });
  assert.equal(gh.status, 0);
  assert.deepEqual(gh.writes, []);
  assert.match(
    gh.lines.join('\n'),
    /Homebrew has 2026\.12\.29, newer than 2026\.12\.23\.1\. Left as it is\./,
  );

  // Already on main, as after the PRs were merged.
  gh = await run(['desktop-v2026.12.29'], {
    release: release('desktop-v2026.12.29', '2026.12.29', (c) => `sha256:${SHA(c === 'd' ? '3' : 'b')}`),
  });
  assert.equal(gh.status, 0);
  assert.deepEqual(gh.writes, []);
  assert.match(gh.lines.at(-1) ?? '', /^Scoop already has 2026\.12\.29\.$/);
  assert.match(gh.summary, /^- Homebrew already has 2026\.12\.29\.$/m);

  // macOS wasn't signed, so the Release has no .dmg.
  const linuxAndWindows = release('desktop-v2026.12.30', '2026.12.30');
  linuxAndWindows.assets = linuxAndWindows.assets.filter((a) => !a.name.endsWith('.dmg'));
  gh = await run(['desktop-v2026.12.30'], { release: linuxAndWindows });
  assert.equal(gh.status, 0);
  assert.ok(gh.writes.every((w) => w.includes(BUCKET.repo)));
  assert.ok(
    gh.lines.includes(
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

  const gh = await run(
    ['desktop-v2026.12.30'],
    { release: release('desktop-v2026.12.30', '2026.12.30', () => undefined) },
    { hash },
  );
  assert.equal(gh.status, 0);
  assert.equal(hashed.length, 2);
  const put = gh.calls.find((c) => c.method === 'PUT');
  assert.match(decode(put?.body), new RegExp(`sha256 "${SHA('9')}"`));
  const pull = gh.calls.find((c) => c.method === 'POST' && c.path.endsWith('/pulls'));
  assert.match(pull?.body?.body ?? '', /as downloaded from the Release, which has no digest for it\./);

  const none = await run(['desktop-v2026.12.30'], {}, { env: { PACKAGE_MANAGERS_TOKEN: '' } });
  assert.equal(none.status, 0);
  assert.deepEqual(none.calls, []);
  assert.match(
    none.lines[0] ?? '',
    /^::notice::CI_PACKAGE_MANAGERS_TOKEN isn't set, so no Homebrew or Scoop PR was opened\./,
  );
  assert.match(none.summary, /Contents: Write and Pull requests: Write/);
});

test('a failure stops the job and the command takes one desktop tag', async () => {
  const failed = await run(['desktop-v2026.12.30'], { fail: 'scoop-bucket' });
  assert.equal(failed.status, 1);
  assert.match(
    failed.lines.at(-1) ?? '',
    /^::error::GET repos\/companionintelligence\/scoop-bucket\/.* answered 500/,
  );
  assert.match(failed.summary, /^- Homebrew: .* opened for 2026\.12\.30\..*\n- Failed: GET /m);

  for (const usage of [[], ['v2026.12.30'], ['desktop-v2026.12.30', 'x'], ['desktop-vlatest']]) {
    assert.equal((await run(usage)).status, 2, usage.join(' '));
  }
});

test('the PR names the lines it changed', () => {
  assert.deepEqual(changedFields(CASK, CASK.replace('"2026.12.29"', '"2026.12.30"')), ['version']);
  assert.deepEqual(changedFields(SCOOP, SCOOP.replace(/"hash": ".*"/, '"hash": "x"')), ['hash']);
});

test('desktop-release.yml opens them once the Release is out, with the production token', () => {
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
  const step = job.steps?.at(-1);
  assert.equal(step?.run, 'node scripts/release/update-package-managers.mjs "${TAG}"');
  assert.equal(step?.env?.PACKAGE_MANAGERS_TOKEN, '${{ secrets.CI_PACKAGE_MANAGERS_TOKEN }}');
  assert.equal(step?.env?.TAG, '${{ needs.version.outputs.tag }}');

  // No other job sees the token.
  const others = Object.entries(desktop.jobs).filter(([name]) => name !== 'package-managers');
  assert.doesNotMatch(JSON.stringify(others), /CI_PACKAGE_MANAGERS_TOKEN/);
});
