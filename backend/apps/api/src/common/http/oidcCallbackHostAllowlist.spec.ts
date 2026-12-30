import {
  assertOidcCallbackHostAllowed,
  buildCallbackHostAllowlist,
  isCallbackHostAllowed,
  parseCallbackHostAllowlist,
  readRequestOrigin,
  resolveOidcCallbackUrl,
} from './oidcCallbackUrl';

describe('buildCallbackHostAllowlist', () => {
  it('allows tailnet names and localhost with nothing configured', () => {
    const allowlist = buildCallbackHostAllowlist({});

    expect(isCallbackHostAllowed('core-2.capybara-ulmer.ts.net', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('localhost', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('attacker.example.net', allowlist)).toBe(false);
  });

  it("allows this computer's loopback address, which is where CI-Hub links an app on This machine only", () => {
    const allowlist = buildCallbackHostAllowlist({});

    expect(isCallbackHostAllowed('127.0.0.1', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('[::1]', allowlist)).toBe(true);
    // Only the loopback address itself: another machine's address, or a name that starts the same, is still refused.
    expect(isCallbackHostAllowed('192.168.0.82', allowlist)).toBe(false);
    expect(isCallbackHostAllowed('127.0.0.1.attacker.example', allowlist)).toBe(false);
  });

  it("accepts the callback a sign-in started at the Hub's http://127.0.0.1:<port> link builds", () => {
    // No APP_BASE_URL on This machine only, so the callback comes from the Host the browser sent.
    const callbackUrl = resolveOidcCallbackUrl(
      readRequestOrigin({ headers: { host: '127.0.0.1:8642' }, secure: false }),
      undefined,
    );

    expect(callbackUrl).toBe('http://127.0.0.1:8642/api/authenticate/oidc/callback');
    expect(() => assertOidcCallbackHostAllowed(callbackUrl, buildCallbackHostAllowlist({}))).not.toThrow();
  });

  it('adds the APP_BASE_URL host and the CI_HUB_ORIGINS hosts that CI-Portal provides', () => {
    const allowlist = buildCallbackHostAllowlist({
      publicBaseUrl: 'https://ci-memory.companionintelligence.com/',
      hubOrigins: 'https://hub-core-2-aa.ci0.pw, https://hub.example.org:8443',
    });

    expect(isCallbackHostAllowed('ci-memory.companionintelligence.com', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('hub-core-2-aa.ci0.pw', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('hub.example.org', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('other.example.org', allowlist)).toBe(false);
  });

  it('adds custom domains from the extra list and removes duplicates', () => {
    const allowlist = buildCallbackHostAllowlist({
      extra: 'memory.customer.example, *.ts.net',
      publicBaseUrl: 'https://memory.customer.example',
    });

    expect(isCallbackHostAllowed('memory.customer.example', allowlist)).toBe(true);
    expect(allowlist.filter((entry) => entry === '*.ts.net')).toHaveLength(1);
    expect(allowlist.filter((entry) => entry === 'memory.customer.example')).toHaveLength(1);
  });

  it('ignores a malformed APP_BASE_URL or CI_HUB_ORIGINS entry instead of throwing', () => {
    expect(() =>
      buildCallbackHostAllowlist({ publicBaseUrl: 'not a url', hubOrigins: 'also not, ,' }),
    ).not.toThrow();
  });
});

describe('parseCallbackHostAllowlist', () => {
  it('splits, trims, lower-cases and drops blanks and trailing dots', () => {
    expect(parseCallbackHostAllowlist(' *.TS.net. , app.example.com ,, ')).toEqual([
      '*.ts.net',
      'app.example.com',
    ]);
  });

  it('returns an empty list for unset or blank input', () => {
    expect(parseCallbackHostAllowlist(undefined)).toEqual([]);
    expect(parseCallbackHostAllowlist('')).toEqual([]);
    expect(parseCallbackHostAllowlist('  ,  ')).toEqual([]);
  });
});

describe('isCallbackHostAllowed', () => {
  it('allows every host when the allowlist is empty', () => {
    expect(isCallbackHostAllowed('anything.example.org', [])).toBe(true);
  });

  it('matches a wildcard tailnet domain at any depth', () => {
    const allowlist = ['*.ts.net'];

    expect(isCallbackHostAllowed('core-2.capybara-ulmer.ts.net', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('a.b.c.ts.net', allowlist)).toBe(true);
  });

  it('does not match the bare wildcard domain itself', () => {
    expect(isCallbackHostAllowed('ts.net', ['*.ts.net'])).toBe(false);
  });

  it('does not match a look-alike domain that merely ends in the same letters', () => {
    expect(isCallbackHostAllowed('evilts.net', ['*.ts.net'])).toBe(false);
    expect(isCallbackHostAllowed('core-2.ts.net.evil.com', ['*.ts.net'])).toBe(false);
  });

  it('matches exact hostnames only exactly', () => {
    const allowlist = ['app.example.com'];

    expect(isCallbackHostAllowed('app.example.com', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('x.app.example.com', allowlist)).toBe(false);
  });

  it('compares case-insensitively and ignores a trailing dot on the host', () => {
    expect(isCallbackHostAllowed('Core-2.Capybara-Ulmer.TS.net.', ['*.ts.net'])).toBe(true);
  });

  it('allows the tailnet host and rejects a public host when both are configured', () => {
    const allowlist = ['*.ts.net', 'hub.example.com'];

    expect(isCallbackHostAllowed('core-2.capybara-ulmer.ts.net', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('hub.example.com', allowlist)).toBe(true);
    expect(isCallbackHostAllowed('attacker.example.net', allowlist)).toBe(false);
  });
});

describe('assertOidcCallbackHostAllowed', () => {
  it('does nothing when the allowlist is empty', () => {
    expect(() =>
      assertOidcCallbackHostAllowed('https://anywhere.example.org/api/authenticate/oidc/callback', []),
    ).not.toThrow();
  });

  it('accepts a callback on an allowed tailnet host, whatever the port', () => {
    expect(() =>
      assertOidcCallbackHostAllowed(
        'https://core-2.capybara-ulmer.ts.net:10000/api/authenticate/oidc/callback',
        ['*.ts.net'],
      ),
    ).not.toThrow();
  });

  it('rejects a callback whose host is not on the allowlist, and names the host', () => {
    expect(() =>
      assertOidcCallbackHostAllowed('https://attacker.example.net/api/authenticate/oidc/callback', [
        '*.ts.net',
      ]),
    ).toThrow('OIDC callback host "attacker.example.net" is not on OIDC_CALLBACK_HOST_ALLOWLIST');
  });

  it('rejects a localhost fallback callback when only tailnet hosts are allowed', () => {
    expect(() =>
      assertOidcCallbackHostAllowed('http://localhost/api/authenticate/oidc/callback', ['*.ts.net']),
    ).toThrow('"localhost"');
  });
});
