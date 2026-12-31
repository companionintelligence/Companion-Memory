/**
 * The published images' layers stay compressed on the way from the build to the registry.
 *
 * In 2026.12.23 the arm64 ones didn't. They were built and saved on a machine whose Docker keeps layers
 * unpacked, and pushed by a newer Docker, which uploads a loaded layer as it is. An Apple silicon Mac had to
 * download three times as much as for the release before.
 *
 *   1. The wiring: a workflow that saves images has Docker keep their layers compressed first, and the
 *      release checks what it pushed before it uses it.
 *   2. The shell: compressed-layers.sh, with a fake `docker` as the registry and as the Docker settings.
 *
 * The second part needs bash and jq, like the other tests here. Skips without them.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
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

import { standInEnv, WINDOWS_BASH } from '../stand-ins';

interface Step {
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: unknown;
}

const WORKFLOWS = join(process.cwd(), '.github', 'workflows');
const SCRIPT = join(process.cwd(), 'scripts', 'publish', 'compressed-layers.sh');

const jobsOf = (file: string) =>
  (parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as { jobs: Record<string, { steps?: Step[] }> }).jobs;

test('every job that saves images has Docker keep their layers compressed before it builds them', () => {
  const saving: string[] = [];

  for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))) {
    for (const [id, { steps = [] }] of Object.entries(jobsOf(file))) {
      const runs = steps.map((step) => step.run ?? '');
      if (!runs.some((run) => /docker (image )?save /.test(run))) {
        continue;
      }

      saving.push(`${file}: ${id}`);
      const keep = runs.indexOf('scripts/publish/compressed-layers.sh keep');
      const build = runs.findIndex((run) => /docker (buildx )?build |make publish-build/.test(run));
      assert.ok(build >= 0, `${file}: ${id} saves images, but this test does not see where it builds them`);
      assert.ok(keep >= 0 && keep < build, `${file}: ${id} does not keep the layers compressed`);
      assert.deepEqual([steps[keep]?.if, steps[keep]?.['continue-on-error']], [undefined, undefined]);
    }
  }

  assert.deepEqual(saving.sort(), ['gateway-atlas.yml: test', 'publish.yml: build']);
});

test('the release checks the pushed layers before it hands on their digests', () => {
  const steps = jobsOf('publish.yml').push?.steps ?? [];
  const push = steps.findIndex((step) => step.run?.includes('scripts/publish/publish.sh'));
  const check = steps.findIndex((step) => step.run?.includes('compressed-layers.sh check'));
  const handOn = steps.findIndex((step) => step.with?.name === 'digests-${{ matrix.arch }}');

  assert.ok(push >= 0 && push < check && check < handOn, `order: ${push}, ${check}, ${handOn}`);
  // The digests publish.sh wrote down, and a failure stops the release.
  const file = steps[push]?.env?.DIGEST_FILE?.replace('${{ runner.temp }}', '${RUNNER_TEMP}');
  assert.equal(steps[check]?.run, `scripts/publish/compressed-layers.sh check "${file}"`);
  assert.deepEqual([steps[check]?.if, steps[check]?.['continue-on-error']], [undefined, undefined]);
});

const BASH = WINDOWS_BASH ?? 'bash';

const skip = [BASH, 'jq'].some((tool) => spawnSync(tool, ['--version']).status !== 0);

/** A folder with a `bin` that goes first on the PATH, and a way to run the script in it. */
function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'compressed-layers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));

  return {
    dir,
    command: (name: string, body: string) =>
      writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\ncd '${dir}'\n${body}`, { mode: 0o755 }),
    run: (...args: string[]) =>
      spawnSync(BASH, [SCRIPT, ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...standInEnv(join(dir, 'bin')),
          REGISTRY: 'registry.test/ci',
          REGISTRY_ATTEMPTS: '3',
          REGISTRY_RETRY_DELAY: '0',
          DOCKER_DAEMON_JSON: join(dir, 'docker', 'daemon.json'),
        },
      }),
  };
}

const MB = 1024 * 1024;
const GZIP = 'application/vnd.oci.image.layer.v1.tar+gzip';
const PLAIN = 'application/vnd.oci.image.layer.v1.tar';

const digest = (n: number) => `sha256:${String(n).repeat(64)}`;
const image = (...layers: Array<[mediaType: string, size: number]>) => ({
  layers: layers.map(([mediaType, size]) => ({ mediaType, size })),
});
/** What Docker pushes for an image: a list of the image and the record of its build. */
const withRecord = (self: string, record: string) => ({
  manifests: [
    { digest: self, platform: { os: 'linux', architecture: 'arm64' } },
    { digest: record, platform: { os: 'unknown', architecture: 'unknown' } },
  ],
});

/** Runs the check for `pushed`, against a registry that holds `stored` and fails its first `failures` reads. */
function check(t: TestContext, pushed: string[], stored: Record<string, unknown>, failures = 0) {
  const { dir, command, run } = sandbox(t);
  for (const [name, manifest] of Object.entries(stored)) {
    writeFileSync(join(dir, name), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  }

  writeFileSync(join(dir, 'digests.txt'), pushed.map((name) => `companion/${name}\n`).join(''));
  command(
    'docker',
    `[[ "$1 $2 $3 $4 $5" == "buildx imagetools inspect --raw registry.test/ci/companion/"* ]] || exit 2
echo "$5" >> reads
if [[ $(wc -l < reads) -le ${failures} ]]; then echo "unexpected EOF" >&2; exit 1; fi
cat "\${5##*@}"
`,
  );

  return { ...run('check', join(dir, 'digests.txt')), reads: () => readFileSync(join(dir, 'reads'), 'utf8') };
}

test('compressed layers pass, and so do small and foreign ones', { skip }, (t) => {
  const { status, stdout, stderr } = check(t, [`api ${digest(1)}`, `gateway ${digest(4)}`], {
    [digest(1)]: withRecord(digest(2), digest(3)),
    [digest(2)]: image(
      [GZIP, 500 * MB],
      ['application/vnd.oci.image.layer.v1.tar+zstd', 90 * MB],
      [PLAIN, 1024],
    ),
    // The record's one layer is a plain JSON file, which is nothing to download. It is not read.
    [digest(4)]: image(
      ['application/vnd.docker.image.rootfs.diff.tar.gzip', 90 * MB],
      ['application/vnd.docker.image.rootfs.foreign.diff.tar', 90 * MB],
    ),
  });

  assert.equal(status, 0, stderr);
  assert.match(stdout, /✓ companion\/api: 3 layers, 619 MB\n.*✓ companion\/gateway: 2 layers, 189 MB\n$/);
});

test('one uncompressed layer fails the check, after every image was looked at', { skip }, (t) => {
  const { status, stdout, stderr } = check(
    t,
    [`api ${digest(1)}`, `database ${digest(4)}`, `gateway ${digest(5)}`],
    {
      [digest(1)]: withRecord(digest(2), digest(3)),
      [digest(2)]: image([GZIP, 30 * MB], [PLAIN, 2 * MB]),
      [digest(4)]: image([GZIP, 30 * MB]),
      [digest(5)]: image(['application/vnd.docker.image.rootfs.diff.tar', 30 * MB]),
    },
  );

  assert.equal(status, 1);
  assert.match(stderr, /✗ companion\/api: 2 layers, 34 MB, not all of them compressed/);
  assert.match(stdout, /✓ companion\/database/);
  assert.match(stderr, /✗ companion\/gateway/);
  assert.match(stderr, /::error::2 image\(s\) were pushed with uncompressed layers/);
});

test('a read that fails is tried again, and a registry that never answers fails the check', { skip }, (t) => {
  const stored = { [digest(1)]: image([GZIP, 30 * MB]) };

  const hiccup = check(t, [`api ${digest(1)}`], stored, 2);
  assert.equal(hiccup.status, 0, hiccup.stderr);
  assert.match(hiccup.stderr, /attempt 2 of 3 failed .*\nunexpected EOF/);

  const silent = check(t, [`api ${digest(1)}`], stored, 99);
  assert.equal(silent.status, 1);
  assert.equal(silent.reads(), `registry.test/ci/companion/api@${digest(1)}\n`.repeat(3));
  assert.match(silent.stderr, /unexpected EOF\n::error::.* could not be read back from the registry/);
});

test('an answer that names no layers never passes', { skip }, (t) => {
  for (const answer of ['', 'not json', {}, image(), { manifests: [] }, withRecord(digest(2), digest(3))]) {
    const { status, stderr } = check(t, [`api ${digest(1)}`], {
      [digest(1)]: answer,
      [digest(2)]: { layers: [] },
    });
    assert.equal(status, 1, JSON.stringify(answer));
    assert.match(stderr, /::error::/);
  }

  assert.match(check(t, [], {}).stderr, /::error::.*digests\.txt names no pushed image/);
});

/**
 * Runs `keep` with Docker on the older image store. It reads its settings when it is restarted, and `obeys` is
 * false for a Docker on which the setting has no effect.
 */
function keep(t: TestContext, { newer = false, obeys = true, settings = '' } = {}) {
  const { dir, command, run } = sandbox(t);
  const file = join(dir, 'docker', 'daemon.json');
  if (settings) {
    mkdirSync(join(dir, 'docker'));
    writeFileSync(file, settings);
  }

  if (newer) {
    writeFileSync(join(dir, 'newer'), '');
  }

  command('sudo', 'exec "$@"\n');
  command(
    'docker',
    `[[ "$1" == info ]] || exit 2
if [[ -e newer ]]; then echo '[["driver-type","io.containerd.snapshotter.v1"]]'
else echo '[["Backing Filesystem","extfs"],["Supports d_type","true"]]'; fi
`,
  );
  command(
    'systemctl',
    `echo "$*" >> restarts
if ${obeys} && jq -e '.features["containerd-snapshotter"]' docker/daemon.json; then touch newer; fi
`,
  );

  return {
    ...run('keep'),
    settings: () => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as unknown) : undefined),
    restarts: () => (existsSync(join(dir, 'restarts')) ? readFileSync(join(dir, 'restarts'), 'utf8') : ''),
  };
}

test('Docker is moved to the store that keeps layers compressed, with its other settings', { skip }, (t) => {
  const bare = keep(t);
  assert.equal(bare.status, 0, bare.stderr);
  assert.deepEqual(bare.settings(), { features: { 'containerd-snapshotter': true } });
  assert.equal(bare.restarts(), 'restart docker\n');

  const own = keep(t, { settings: '{"cgroup-parent":"/actions_job","features":{"cdi":true}}' });
  assert.equal(own.status, 0, own.stderr);
  assert.deepEqual(own.settings(), {
    'cgroup-parent': '/actions_job',
    features: { cdi: true, 'containerd-snapshotter': true },
  });
});

test('a Docker that already keeps layers compressed is left alone', { skip }, (t) => {
  const { status, settings, restarts } = keep(t, { newer: true });

  assert.deepEqual([status, settings(), restarts()], [0, undefined, '']);
});

test('a Docker that still keeps layers unpacked stops the build', { skip }, (t) => {
  const { status, stderr } = keep(t, { obeys: false });

  assert.equal(status, 1);
  assert.match(stderr, /::error::Docker still keeps image layers unpacked/);
});
