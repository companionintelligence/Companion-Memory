/**
 * What each deployment shape exposes beyond the machine it runs on.
 *
 * - The desktop app's gateway answers on loopback only. The app talks to
 *   127.0.0.1:8642 and nothing else, and docker-compose.production.yml's
 *   all-interfaces `8642:8642` put the appliance's sign-in and sign-up pages on
 *   the Wi-Fi of whoever ran it. The overlay replaces that mapping with
 *   `ports: !override`, and only a render proves the replacement: a plain list
 *   would be concatenated onto production's.
 * - Postgres, the object store and the tooling `dbproxy` never bind beyond
 *   loopback in any compose file. Their credentials come from a `.env` that
 *   starts as a copy of the committed `.env.default`, and Docker's own iptables
 *   rules skip ufw.
 * - The Hub store bundle keeps the server's default for signup codes.
 *
 * The render tests need the Docker Compose CLI (no daemon, no images: `config`
 * only resolves the model) and skip without it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { isSeq, parseDocument } from 'yaml';

import { WINDOWS_BASH } from '../stand-ins';

const ROOT = process.cwd();
const DESKTOP_OVERLAY = 'frontend/apps/desktop/src-tauri/resources/docker-compose.desktop.yml';
/** The three files, in order, that stack_manager.rs's compose_command passes (with the `production` profile). */
const DESKTOP_STACK = ['docker-compose.yml', 'docker-compose.production.yml', DESKTOP_OVERLAY];
/** What stack_manager.rs passes on Windows: one more overlay, last. */
const WINDOWS_DESKTOP_STACK = [
  ...DESKTOP_STACK,
  'frontend/apps/desktop/src-tauri/resources/docker-compose.desktop-windows.yml',
];
/** The files `make production` passes (with the `production` profile). */
const PRODUCTION_STACK = ['docker-compose.yml', 'docker-compose.production.yml'];

interface RenderedPort {
  host_ip?: string;
  target: number;
  published?: string;
}

interface RenderedVolume {
  type: string;
  source?: string;
  target: string;
  read_only?: boolean;
}

interface Rendered {
  services: Record<
    string,
    {
      image?: string;
      ports?: RenderedPort[];
      environment?: Record<string, string | null>;
      volumes?: RenderedVolume[];
      depends_on?: Record<string, { condition?: string }>;
      network_mode?: string;
    }
  >;
  volumes?: Record<string, { name?: string }>;
}

const composeAvailable = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;

/**
 * `docker compose config` over `files`, as JSON. The project directory is a
 * scratch one holding an empty `.env`, because the staging overlay names
 * `env_file: .env` and a checkout has none; relative paths then resolve there,
 * which `config` does not check.
 */
function render(t: TestContext, files: string[], profiles: string[], env: NodeJS.ProcessEnv = {}): Rendered {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-exposure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '.env'), '');

  const res = spawnSync(
    'docker',
    [
      'compose',
      '--project-name',
      'compose-exposure-test',
      '--project-directory',
      dir,
      '--env-file',
      path.join(dir, '.env'),
      ...files.flatMap((file) => ['-f', path.join(ROOT, file)]),
      ...profiles.flatMap((profile) => ['--profile', profile]),
      'config',
      '--format',
      'json',
    ],
    { encoding: 'utf8', env: { ...process.env, ...env } },
  );

  assert.equal(res.status, 0, `docker compose config failed: ${res.stderr}`);

  return JSON.parse(res.stdout) as Rendered;
}

test('the desktop overlay replaces the gateway mapping with a loopback one', () => {
  const doc = parseDocument(fs.readFileSync(path.join(ROOT, DESKTOP_OVERLAY), 'utf8'));
  const ports = doc.getIn(['services', 'gateway', 'ports'], true);

  assert.ok(isSeq(ports), 'the overlay sets services.gateway.ports');
  assert.equal(
    ports.tag,
    '!override',
    'a plain `ports:` list is concatenated onto production.yml’s 8642:8642 instead of replacing it',
  );
  assert.deepEqual(doc.toJS().services.gateway.ports, ['127.0.0.1:8642:8642']);
});

test('rendered as the desktop app runs it, the gateway listens on 127.0.0.1:8642 only', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  const config = render(t, DESKTOP_STACK, ['production'], { CI_SERVER_IMAGE_TAG: '2026.10.2' });

  assert.deepEqual(
    config.services.gateway.ports?.map(({ host_ip, target, published }) => ({ host_ip, target, published })),
    [{ host_ip: '127.0.0.1', target: 8642, published: '8642' }],
  );
});

test('rendered as the desktop app runs it, the api sends OAuth services back to the gateway', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  // APP_BASE_URL as stack_manager.rs writes it into the desktop `.env`. Unset, the
  // api built "undefined/oauth/callback" and no service could be connected.
  const config = render(t, DESKTOP_STACK, ['production'], {
    CI_SERVER_IMAGE_TAG: '2026.10.2',
    APP_BASE_URL: 'http://127.0.0.1:8642',
  });

  assert.equal(config.services.api.environment?.OAUTH_CALLBACK_URL, 'http://127.0.0.1:8642/oauth/callback');
  assert.equal(config.services.api.environment?.OPENID_CALLBACK_URL, 'http://127.0.0.1:8642/openid/callback');

  // With APP_BASE_URL empty, `:+` leaves both empty and the api keeps its own fallbacks. A `:-`
  // or a bare `${APP_BASE_URL}/oauth/callback` would hand it a host-less "/oauth/callback".
  const unset = render(t, DESKTOP_STACK, ['production'], {
    CI_SERVER_IMAGE_TAG: '2026.10.2',
    APP_BASE_URL: '',
  });

  assert.equal(unset.services.api.environment?.OAUTH_CALLBACK_URL, '');
  assert.equal(unset.services.api.environment?.OPENID_CALLBACK_URL, '');
});

test('rendered as `make production` runs it, the api gets the production issuer and APP_BASE_URL', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  // OIDC_ISSUER_URL as the .env `make init` writes has it: a development issuer.
  const dev = 'http://localhost:8506';
  const unset = render(t, PRODUCTION_STACK, ['production'], {
    OIDC_ISSUER_URL: dev,
    PRODUCTION_OIDC_ISSUER_URL: '',
    APP_BASE_URL: '',
  });

  assert.equal(unset.services.api.environment?.OIDC_ISSUER_URL, 'https://hub.ci.computer');
  assert.equal(unset.services.api.environment?.APP_BASE_URL, '');

  const set = render(t, PRODUCTION_STACK, ['production'], {
    OIDC_ISSUER_URL: dev,
    PRODUCTION_OIDC_ISSUER_URL: 'https://issuer.example.test',
    APP_BASE_URL: 'https://memory.example.com',
  });

  assert.equal(set.services.api.environment?.OIDC_ISSUER_URL, 'https://issuer.example.test');
  assert.equal(set.services.api.environment?.APP_BASE_URL, 'https://memory.example.com');
});

test('rendered as `make production` and as the desktop app run it, the api gets CORS_ALLOWED_ORIGINS', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  // The setting the guides name for a web client at an address of its own, such as a Compass that a person
  // hosts. Memory Desktop writes no line for it into its .env: compose takes it from the app's environment.
  for (const files of [PRODUCTION_STACK, DESKTOP_STACK]) {
    const allowed = (origins: string) =>
      render(t, files, ['production'], {
        CI_SERVER_IMAGE_TAG: '2026.10.2',
        CORS_ALLOWED_ORIGINS: origins,
      }).services.api.environment?.CORS_ALLOWED_ORIGINS;

    assert.equal(allowed('https://compass.example.com'), 'https://compass.example.com');
    // Unset, the api gets an empty value, which its configuration reads as "no other address".
    assert.equal(allowed(''), '');
  }
});

test('rendered as the desktop app runs it, the issuer stays the desktop overlay’s', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  // The overlay reads OIDC_ISSUER_URL, which stack_manager.rs writes, whatever production's own
  // variable says.
  const apiEnv = (env: NodeJS.ProcessEnv) =>
    render(t, DESKTOP_STACK, ['production'], {
      CI_SERVER_IMAGE_TAG: '2026.10.2',
      PRODUCTION_OIDC_ISSUER_URL: 'https://issuer.example.test',
      ...env,
    }).services.api.environment;

  const written = apiEnv({
    OIDC_ISSUER_URL: 'https://portal.example.test',
    APP_BASE_URL: 'http://127.0.0.1:8642',
  });

  assert.equal(written?.OIDC_ISSUER_URL, 'https://portal.example.test');
  assert.equal(written?.APP_BASE_URL, 'http://127.0.0.1:8642');
  assert.equal(apiEnv({ OIDC_ISSUER_URL: '' })?.OIDC_ISSUER_URL, 'https://hub.ci.computer');
});

test('rendered as the desktop app runs it, the api reads the app’s presence file from the compose directory', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  // The app keeps compose/desktop-app/presence.json up to date while it runs (presence.rs). Without the
  // mount the api cannot tell that Memory Desktop is closed. Read-only, and the folder rather than the
  // file: the app renames a new file over the old one, which a single-file bind would not follow.
  const config = render(t, DESKTOP_STACK, ['production'], { CI_SERVER_IMAGE_TAG: '2026.10.2' });
  const presence = config.services.api.volumes?.find((volume) => volume.target === '/run/ci-desktop-app');

  assert.ok(presence, 'the api mounts the presence folder');
  assert.equal(presence.type, 'bind');
  assert.equal(path.basename(presence.source ?? ''), 'desktop-app');
  assert.equal(presence.read_only, true);
  assert.equal(
    config.services.api.environment?.DESKTOP_APP_PRESENCE_FILE,
    '/run/ci-desktop-app/presence.json',
  );
  // The production mounts are still there: list-valued `volumes` merge by target across -f files.
  assert.ok(config.services.api.volumes?.some((volume) => volume.target === '/var/lib/ci-import'));
});

test('rendered as the desktop app runs it on Docker inside WSL2, every folder it mounts is the one the app wrote', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  // What stack_manager.rs's host_folder_env writes into `.env` on Windows when Docker Engine runs
  // inside WSL2. That engine refuses a `C:\…` source. Compose turns `~/Downloads` and
  // `./desktop-app` into one, so each folder the stack mounts must come from these values.
  const folders = {
    CI_IMPORT_WORK_DIR: '/mnt/c/Users/me/AppData/Roaming/computer.ci.app.server/import-work',
    CI_REPO_DIR: '/mnt/c/Users/me/Downloads',
    CI_DESKTOP_APP_DIR: '/mnt/c/Users/me/AppData/Roaming/computer.ci.app.server/compose/desktop-app',
  };
  const config = render(t, WINDOWS_DESKTOP_STACK, ['production'], {
    CI_SERVER_IMAGE_TAG: '2026.10.2',
    ...folders,
  });

  for (const service of ['api', 'worker']) {
    assert.ok(
      config.services[service].volumes?.some((volume) => volume.type === 'bind'),
      `${service} mounts a folder`,
    );
  }

  // Every service, so a folder a later change mounts into another one fails here too. Not
  // powersync: its `./infrastructure/powersync` never reaches the engine, because the app scales it
  // to 0 (UP_ARGS in stack_manager.rs).
  for (const [service, { volumes }] of Object.entries(config.services)) {
    if (service === 'powersync') {
      continue;
    }

    for (const { source, target } of (volumes ?? []).filter((volume) => volume.type === 'bind')) {
      assert.ok(
        Object.values(folders).includes(source ?? ''),
        `${service} mounts ${source} at ${target}, which the app did not write`,
      );
    }
  }
});

test('rendered as the desktop app runs it on Windows, import unpacks on a Docker volume and the inbox stays a folder', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  // Unpack sets and checks Unix permissions on every folder it extracts. A folder on a Windows
  // drive keeps none (every import failed there). uploads/ and scratch/ move to a volume on the
  // engine's own disk, together, so an upload still reaches its run by rename. The volume sits on
  // the image's own scratch folder, which the entrypoint hands to the user the api runs as. The
  // inbox stays on the bind, the one place a person can drop an export from Explorer.
  const workDir = path.join(os.tmpdir(), 'import-work');
  const config = render(t, WINDOWS_DESKTOP_STACK, ['production'], {
    CI_SERVER_IMAGE_TAG: '2026.10.2',
    CI_IMPORT_WORK_DIR: workDir,
  });

  for (const name of ['api', 'worker']) {
    const service = config.services[name];
    const work = service.volumes?.find((volume) => volume.target === '/var/tmp/ci-import');
    const bind = service.volumes?.find((volume) => volume.target === '/var/lib/ci-import');

    assert.equal(work?.type, 'volume', `${name} keeps uploads and scratch on a volume`);
    assert.equal(work?.source, 'import-work');
    assert.equal(bind?.type, 'bind', `${name} still has the folder that holds the inbox`);
    assert.equal(bind?.source, workDir);
    assert.equal(service.environment?.CI_IMPORT_UPLOADS_DIR, '/var/tmp/ci-import/uploads');
    assert.equal(service.environment?.CI_IMPORT_SCRATCH_DIR, '/var/tmp/ci-import/scratch');
    // Free space is the smaller of the volume's and the data folder's drive, and uploads and run
    // folders an earlier version left in the data folder are still found there.
    assert.equal(service.environment?.CI_IMPORT_HOST_DISK_DIR, '/var/lib/ci-import');
    assert.equal(service.environment?.CI_IMPORT_PREVIOUS_WORK_DIR, '/var/lib/ci-import');
    assert.equal(
      service.depends_on?.['import-work-move']?.condition,
      'service_completed_successfully',
      `${name} starts only once the run folders an older install left on C: are on the volume`,
    );
  }

  assert.equal(config.services.api.environment?.CI_IMPORT_INBOX_HOST_DIR, `${workDir}/inbox`);
  assert.equal(config.volumes?.['import-work']?.name, 'compose-exposure-test_import-work');

  // The one-shot that moves those run folders sees both sides, runs the api's own image and
  // needs no network.
  const move = config.services['import-work-move'];

  assert.ok(move, 'the Windows stack has the step that moves old run folders onto the volume');
  assert.equal(move.image, config.services.api.image);
  assert.equal(move.network_mode, 'none');
  assert.deepEqual(
    move.volumes?.map(({ type, source, target }) => ({ type, source, target })),
    [
      { type: 'bind', source: workDir, target: '/var/lib/ci-import' },
      { type: 'volume', source: 'import-work', target: '/var/tmp/ci-import' },
    ],
  );

  // Everything else is the desktop stack as it is on macOS and Linux.
  const elsewhere = render(t, DESKTOP_STACK, ['production'], {
    CI_SERVER_IMAGE_TAG: '2026.10.2',
    CI_IMPORT_WORK_DIR: workDir,
  });
  assert.deepEqual(
    Object.keys(config.services)
      .filter((name) => name !== 'import-work-move')
      .sort(),
    Object.keys(elsewhere.services).sort(),
  );
  for (const name of Object.keys(elsewhere.services)) {
    assert.equal(config.services[name].image, elsewhere.services[name].image, `${name} runs the same image`);
  }
});

/** Every `ports:` entry of the data services, in every compose file in the repo root. */
function dataServicePorts(): { file: string; service: string; mapping: string }[] {
  const files = fs.readdirSync(ROOT).filter((f) => /^docker-compose(\.[a-z]+)?\.yml$/.test(f));

  assert.ok(files.includes('docker-compose.staging.yml'), 'found the compose files');

  return files.flatMap((file) => {
    const services = parseDocument(fs.readFileSync(path.join(ROOT, file), 'utf8')).toJS()?.services ?? {};

    return ['database', 'object-store', 'dbproxy'].flatMap((service) =>
      ((services[service]?.ports ?? []) as unknown[]).map((mapping) => ({
        file,
        service,
        mapping: String(mapping),
      })),
    );
  });
}

test('no compose file publishes Postgres, the object store or dbproxy beyond loopback', () => {
  const mappings = dataServicePorts();

  // The staging pair and the tooling proxy were the all-interfaces ones; the
  // local overlay was already loopback. If none are found the check is empty.
  assert.ok(mappings.some((m) => m.file === 'docker-compose.staging.yml' && m.service === 'database'));
  assert.ok(mappings.some((m) => m.file === 'docker-compose.yml' && m.service === 'dbproxy'));

  for (const { file, service, mapping } of mappings) {
    assert.match(mapping, /^127\.0\.0\.1:/, `${file}: ${service} publishes ${mapping} beyond loopback`);
  }
});

test('rendered as `make staging` runs it, with tooling, the data ports bind 127.0.0.1', (t) => {
  if (!composeAvailable) {
    t.skip('docker compose is not installed');

    return;
  }

  const config = render(t, ['docker-compose.yml', 'docker-compose.staging.yml'], ['staging', 'tooling']);

  for (const service of ['database', 'object-store', 'dbproxy']) {
    const ports = config.services[service]?.ports ?? [];

    assert.ok(ports.length > 0, `${service} publishes a port under staging + tooling`);

    for (const port of ports) {
      assert.equal(
        port.host_ip,
        '127.0.0.1',
        `${service} publishes ${port.published} on ${port.host_ip ?? 'every interface'}`,
      );
    }
  }
});

/** Run named functions lifted out of scripts/publish/publish.sh (which runs `main` when sourced). */
function publishSh(script: string): { status: number | null; stdout: string; stderr: string } {
  const source = fs.readFileSync(path.join(ROOT, 'scripts/publish/publish.sh'), 'utf8');
  const lift = (re: RegExp, name: string) => {
    const m = source.match(re);

    assert.ok(m, `found ${name} in scripts/publish/publish.sh`);

    return m[0];
  };

  const functions = [
    lift(/^fail\(\) \{[\s\S]*?^\}/m, 'fail()'),
    lift(/^generate_compose\(\) \{[\s\S]*?^COMPOSE_EOF\n\}/m, 'generate_compose()'),
    lift(/^check_bundle\(\) \{[\s\S]*?^\}/m, 'check_bundle()'),
  ].join('\n');

  // On stdin: Windows cuts an argument this long off.
  const res = spawnSync(WINDOWS_BASH ?? 'bash', ['-s'], {
    encoding: 'utf8',
    input: `set -euo pipefail\n${functions}\n${script}`,
  });

  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

test('publish.sh: the store bundle leaves signup codes at the server default', () => {
  const res = publishSh('generate_compose registry.example version-1');

  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /ENABLE_REQUIRE_SIGNUP_CODES/);
});

test('publish.sh: check_bundle passes the generated bundle and refuses one that sets ENABLE_REQUIRE_SIGNUP_CODES', (t) => {
  if (process.platform === 'win32' && spawnSync('jq', ['--version']).status !== 0) {
    t.skip('needs jq, which Git Bash does not bring');

    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bundle = path.join(dir, 'docker-compose.json');
  const generated = publishSh('generate_compose registry.example version-1');

  fs.writeFileSync(bundle, generated.stdout);
  assert.equal(publishSh(`check_bundle '${bundle}'`).status, 0, 'the generated bundle passes');

  // The shape the bundle uses, and the two other ways an env entry can be spelled.
  const spellings = [
    (api: Record<string, unknown>) => (
      (api.environment as unknown[]).push({ key: 'ENABLE_REQUIRE_SIGNUP_CODES', value: 'false' }),
      api
    ),
    (api: Record<string, unknown>) => (
      (api.environment as unknown[]).push('ENABLE_REQUIRE_SIGNUP_CODES=true'),
      api
    ),
    (api: Record<string, unknown>) => ({ ...api, environment: { ENABLE_REQUIRE_SIGNUP_CODES: 'false' } }),
  ];

  for (const spell of spellings) {
    const doc = JSON.parse(generated.stdout) as { services: Record<string, unknown>[] };
    const api = doc.services.findIndex((service) => service.name === 'api');

    doc.services[api] = spell(doc.services[api]);
    fs.writeFileSync(bundle, JSON.stringify(doc));

    const res = publishSh(`check_bundle '${bundle}'`);

    assert.notEqual(
      res.status,
      0,
      `a bundle with ${JSON.stringify(doc.services[api].environment)} must be refused`,
    );
    assert.match(res.stderr, /ENABLE_REQUIRE_SIGNUP_CODES/);
  }
});
