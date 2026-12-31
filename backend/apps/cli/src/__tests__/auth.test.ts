import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loginCommand,
  logoutCommand,
  readStoredCredentials,
  resolveCredentialsPath,
  whoamiCommand,
} from '../commands/auth';
import { CliError } from '../context';
import { resolveTarget } from '../program';

import { harness } from './support/harness';

/** The entries of a file's Windows access list, one per account that may open it. */
function windowsAccessList(file: string): string[] {
  const { stdout } = spawnSync('icacls', [file], { encoding: 'utf8' });

  return stdout.replace(file, '').match(/\S.*?:\(.*\)/g) ?? [];
}

describe('ci auth (login / logout / whoami)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ci-cli-auth-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('verifies an API key via /keys/check and saves it where only this account can open it', async () => {
    const ctx = harness(
      {
        baseUrl: 'http://appliance.local:3030',
        apiKey: 'ci_live_key_123456',
        checkApiKey: async () => ({ valid: true, userId: 'u_1' }),
      },
      {
        baseUrl: 'http://appliance.local:3030',
        me: async () => ({
          id: 'u_1',
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          avatarUrl: null,
        }),
      },
    );

    const env = { CI_CONFIG_DIR: tmpDir };

    await loginCommand(ctx, {}, env);

    expect(ctx.term.text()).toContain('Logged in to http://appliance.local:3030 as ada@example.com');
    const stored = readStoredCredentials(env);

    expect(stored).toMatchObject({
      serverUrl: 'http://appliance.local:3030',
      apiKey: 'ci_live_key_123456',
      userEmail: 'ada@example.com',
    });

    const file = path.join(tmpDir, 'credentials.json');

    if (process.platform === 'win32') {
      // Windows has no file modes: the access list has to name this account and no other.
      const access = windowsAccessList(file);

      expect(access).toHaveLength(1);
      expect(access[0].toLowerCase()).toContain(os.userInfo().username.toLowerCase());
      expect(ctx.term.text()).toContain('(only your Windows account has access)');
      expect(ctx.term.text()).not.toContain('0600');
    } else {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(ctx.term.text()).toContain('(0600)');
    }

    expect(resolveTarget({}, env)).toEqual({
      baseUrl: 'http://appliance.local:3030',
      apiKey: 'ci_live_key_123456',
    });
  });

  it.runIf(process.platform === 'win32')(
    'takes a key file that an earlier version left open to other accounts back to this one',
    async () => {
      const file = path.join(tmpDir, 'credentials.json');
      const env = { CI_CONFIG_DIR: tmpDir };

      writeFileSync(file, '{"apiKey":"ci_old_key","serverUrl":"http://appliance.local:3030"}');
      // S-1-5-32-545 is the built-in Users group: every account on the computer.
      spawnSync('icacls', [file, '/grant', '*S-1-5-32-545:R']);
      expect(windowsAccessList(file).length).toBeGreaterThan(1);

      await loginCommand(
        harness(
          {
            baseUrl: 'http://appliance.local:3030',
            apiKey: 'ci_live_key_123456',
            checkApiKey: async () => ({ valid: true }),
          },
          { baseUrl: 'http://appliance.local:3030', me: async () => null },
        ),
        {},
        env,
      );

      expect(readStoredCredentials(env)?.apiKey).toBe('ci_live_key_123456');
      expect(windowsAccessList(file)).toHaveLength(1);
    },
  );

  it.runIf(process.platform === 'win32')(
    'warns when Windows cannot restrict the key file, also with --json',
    async () => {
      // Without its own programs, Windows cannot be asked to restrict anything.
      vi.stubEnv('SystemRoot', tmpDir);

      const key = {
        baseUrl: 'http://appliance.local:3030',
        apiKey: 'ci_live_key_123456',
        checkApiKey: async () => ({ valid: true }),
      };
      const password = {
        baseUrl: 'http://appliance.local:3030',
        apiKey: null,
        getCsrfToken: async () => ({ csrfToken: 'csrf_tok_1' }),
        authenticate: async () => ({ accessToken: 'jwt_access_1' }),
        createApiKey: async () => ({
          id: 'key_99',
          name: 'ci-cli',
          key: 'ci_minted_secret_key',
          keyPrefix: 'ci_minted_s',
          capability: 'full' as const,
          scope: null,
          createdAt: '2026-11-12T00:00:00.000Z',
          expiresAt: null,
        }),
      };

      try {
        for (const [client, options] of [
          [key, {}],
          [key, { json: true }],
          [password, { username: 'ada@example.com', password: 'test-password', json: true }],
        ] as const) {
          const ctx = harness(client, { baseUrl: 'http://appliance.local:3030', me: async () => null });

          await loginCommand(ctx, options, { CI_CONFIG_DIR: tmpDir });

          expect(ctx.term.errorText()).toContain('can read your API key');
          expect(ctx.term.text()).not.toContain('only your Windows account');

          if ('json' in options) {
            expect(JSON.parse(ctx.term.text())).toMatchObject({ ok: true });
          }
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('finds the saved login again when only USERPROFILE is set, as in PowerShell and cmd', async () => {
    const env = { USERPROFILE: tmpDir };

    // Read and write have to agree. Checked before the login, which would otherwise write to the real profile.
    expect(resolveCredentialsPath(env)).toBe(path.join(tmpDir, '.config', 'ci', 'credentials.json'));
    expect(resolveCredentialsPath(env, true)).toBe(resolveCredentialsPath(env));

    await loginCommand(
      harness(
        {
          baseUrl: 'http://appliance.local:3030',
          apiKey: 'ci_live_key_123456',
          checkApiKey: async () => ({ valid: true }),
        },
        { baseUrl: 'http://appliance.local:3030', me: async () => null },
      ),
      {},
      env,
    );

    expect(resolveTarget({}, env)).toEqual({
      baseUrl: 'http://appliance.local:3030',
      apiKey: 'ci_live_key_123456',
    });
  });

  it('prefers HOME over USERPROFILE, so a login from Git Bash stays where it was', () => {
    const env = { HOME: path.join(tmpDir, 'home'), USERPROFILE: path.join(tmpDir, 'profile') };

    expect(resolveCredentialsPath(env)).toBe(path.join(tmpDir, 'home', '.config', 'ci', 'credentials.json'));
  });

  it('authenticates with username + password via CSRF token, mints a CLI key, and persists it', async () => {
    const seen: unknown[] = [];
    const ctx = harness({
      baseUrl: 'http://appliance.local:3030',
      apiKey: null,
      getCsrfToken: async () => ({ csrfToken: 'csrf_tok_1' }),
      authenticate: async (body, csrf) => {
        seen.push({ step: 'authenticate', body, csrf });

        return { accessToken: 'jwt_access_1' };
      },
      createApiKey: async (body, bearer) => {
        seen.push({ step: 'createApiKey', body, bearer });

        return {
          id: 'key_99',
          name: body.name,
          key: 'ci_minted_secret_key',
          keyPrefix: 'ci_minted_s',
          capability: body.capability ?? 'full',
          scope: null,
          createdAt: '2026-11-12T00:00:00.000Z',
          expiresAt: null,
        };
      },
    });

    const env = { CI_CONFIG_DIR: tmpDir };

    await loginCommand(
      ctx,
      {
        username: 'ada@example.com',
        password: 'correct-horse-battery-staple',
        keyName: 'workstation',
        capability: 'full',
      },
      env,
    );

    expect(seen).toEqual([
      {
        step: 'authenticate',
        body: { username: 'ada@example.com', password: 'correct-horse-battery-staple' },
        csrf: 'csrf_tok_1',
      },
      {
        step: 'createApiKey',
        body: { name: 'workstation', capability: 'full' },
        bearer: 'jwt_access_1',
      },
    ]);
    expect(readStoredCredentials(env)?.apiKey).toBe('ci_minted_secret_key');
    expect(ctx.term.text()).toContain('Minted API key ci_minted_s…');
  });

  it('revokes the active key when --revoke is passed to logout and removes stored credentials', async () => {
    const env = { CI_CONFIG_DIR: tmpDir };
    let revokedCalled = false;

    const loginCtx = harness(
      {
        baseUrl: 'http://appliance.local:3030',
        apiKey: 'ci_live_key_123456',
        checkApiKey: async () => ({ valid: true }),
      },
      {
        baseUrl: 'http://appliance.local:3030',
        me: async () => null,
      },
    );

    await loginCommand(loginCtx, {}, env);
    expect(readStoredCredentials(env)).not.toBeNull();

    const logoutCtx = harness({
      baseUrl: 'http://appliance.local:3030',
      apiKey: 'ci_live_key_123456',
      revokeCurrentApiKey: async () => {
        revokedCalled = true;

        return { ok: true, revokedId: 'k_1' };
      },
    });

    await logoutCommand(logoutCtx, { revoke: true }, env);

    expect(revokedCalled).toBe(true);
    expect(readStoredCredentials(env)).toBeNull();
    expect(logoutCtx.term.text()).toContain('Revoked active API key');
  });

  it('prints the authenticated account in whoami and rejects when unauthenticated', async () => {
    const ctx = harness(
      {},
      {
        baseUrl: 'http://appliance.local:3030',
        me: async () => ({
          id: 'u_1',
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          avatarUrl: null,
        }),
      },
    );

    await whoamiCommand(ctx);
    expect(ctx.term.text()).toContain('Ada Lovelace <ada@example.com>');
    expect(ctx.term.text()).toContain('http://appliance.local:3030');

    const unauthCtx = harness({}, { baseUrl: 'http://appliance.local:3030', me: async () => null });

    await expect(whoamiCommand(unauthCtx)).rejects.toBeInstanceOf(CliError);
  });
});
