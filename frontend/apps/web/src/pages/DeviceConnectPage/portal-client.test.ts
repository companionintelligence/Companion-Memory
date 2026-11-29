import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PORTAL_URL,
  listMemoryServers,
  listMemoryServersByCode,
  persistPortalUrl,
  PortalSignInExpiredError,
  probeMemoryOrigin,
  probePortalOrigin,
  readPersistedPortalUrl,
  signInToPortal,
} from './portal-client';

describe('device-connect portal-client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('ci.deviceConnect.portalUrl');
    localStorage.removeItem('ci.deviceConnect.portalUrl.v2');
  });

  it('signs in with email and returns a session token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ token: 'sess-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const auth = await signInToPortal('a@b.com', 'secret', 'https://hub.example.com');

    expect(auth.token).toBe('sess-1');
    expect(auth.kind).toBe('session');
    expect(fetch).toHaveBeenCalledWith(
      'https://hub.example.com/api/auth/sign-in/email',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('lists Memory Servers from slug=ci-memory for an OIDC token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            apps: [{ url: 'https://memory.example.com', deviceName: 'Home', deviceSlug: 'home' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    const devices = await listMemoryServers(
      { token: 'oidc-at', cookie: null, kind: 'oauth' },
      'https://hub.example.com',
    );

    expect(fetch).toHaveBeenCalledWith(
      'https://hub.example.com/api/users/me/apps?slug=ci-memory',
      expect.anything(),
    );
    expect(devices).toEqual([
      { id: 'home', name: 'Home', status: 'active', memoryUrl: 'https://memory.example.com' },
    ]);
  });

  it("keeps the Memory's resource when the Portal lists one", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            apps: [
              {
                url: 'https://memory.example.com',
                deviceName: 'Home',
                deviceSlug: 'home',
                resource: 'urn:ci:device:home-device',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    const devices = await listMemoryServers(
      { token: 'oidc-at', cookie: null, kind: 'oauth' },
      'https://hub.example.com',
    );

    expect(devices).toEqual([
      {
        id: 'home',
        name: 'Home',
        status: 'active',
        memoryUrl: 'https://memory.example.com',
        resource: 'urn:ci:device:home-device',
      },
    ]);
  });

  describe('listMemoryServersByCode (the list before the code is spent)', () => {
    const SIGN_IN = { code: 'auth-code-1', verifier: 'v'.repeat(43) };
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const HOME_APP = {
      slug: 'ci-memory',
      url: 'https://memory.example.com',
      deviceName: 'Home',
      deviceSlug: 'home',
      resource: 'urn:ci:device:home-device',
    };

    it('posts the code and its verifier, and lists what the Portal answers', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ apps: [HOME_APP] })));

      await expect(listMemoryServersByCode(SIGN_IN, 'https://hub.example.com/')).resolves.toEqual([
        {
          id: 'home',
          name: 'Home',
          status: 'active',
          memoryUrl: 'https://memory.example.com',
          resource: 'urn:ci:device:home-device',
        },
      ]);

      const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        'https://hub.example.com/api/users/me/apps/by-code?slug=ci-memory&include=self-hosted',
      );
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' });
      expect(JSON.parse(String(init.body))).toEqual({ code: 'auth-code-1', code_verifier: SIGN_IN.verifier });
      // The code is the credential here: no Portal token travels with it.
      expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    });

    it('tries the next Memory slug when one lists nothing, as the token list does', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(json({ apps: [] }))
          .mockResolvedValueOnce(json({ apps: [HOME_APP] })),
      );

      await expect(listMemoryServersByCode(SIGN_IN, 'https://hub.example.com')).resolves.toHaveLength(1);
      expect(String(vi.mocked(fetch).mock.calls[1]?.[0])).toContain('slug=companion-memory');
    });

    it('answers null for an older Portal, which has no such route', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: 'not_found' }, 404)));

      await expect(listMemoryServersByCode(SIGN_IN, 'https://hub.example.com')).resolves.toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('says the sign-in expired when the Portal no longer takes the code', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: 'invalid_grant' }, 400)));

      await expect(listMemoryServersByCode(SIGN_IN, 'https://hub.example.com')).rejects.toBeInstanceOf(
        PortalSignInExpiredError,
      );
    });

    it('reports any other failure with its status', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: 'server_error' }, 500)));

      await expect(listMemoryServersByCode(SIGN_IN, 'https://hub.example.com')).rejects.toThrow(
        'Could not load your Memory Servers (500).',
      );
    });
  });

  describe('self-hosted entries (a Memory the person added themselves)', () => {
    const SIGN_IN = { code: 'auth-code-1', verifier: 'v'.repeat(43) };
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const id = (n: number) => `sh-0193f2a0-1111-7222-8333-94445555666${n}`;
    const selfHosted = (n: number, url: string, scope = 'network') => ({
      slug: 'ci-memory',
      url,
      deviceName: `Mine ${n}`,
      deviceSlug: `mine-${n}`,
      resource: `urn:ci:device:${id(n)}`,
      source: 'self-hosted',
      scope,
    });
    const HUB_APP = {
      slug: 'companion-memory',
      url: 'https://hub-memory.example.com',
      deviceName: 'Hub box',
      deviceSlug: 'box',
      resource: 'urn:ci:device:box-device',
    };

    const onPhone = (native: boolean) =>
      vi.stubGlobal('Capacitor', native ? { isNativePlatform: () => true } : undefined);

    const answerBySlug = (bodies: Record<string, unknown[]>) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const slug = new URL(url).searchParams.get('slug') ?? '';

          return json({ apps: bodies[slug] ?? [] });
        }),
      );

    it('lists them after the Hub ones, which they do not stop the walk to find', async () => {
      const mine = selfHosted(1, 'https://box.tail1.ts.net');
      answerBySlug({ 'ci-memory': [mine], 'companion-memory': [HUB_APP, mine] });

      await expect(listMemoryServersByCode(SIGN_IN, 'https://hub.example.com')).resolves.toEqual([
        {
          id: 'box',
          name: 'Hub box',
          status: 'active',
          memoryUrl: 'https://hub-memory.example.com',
          resource: 'urn:ci:device:box-device',
        },
        {
          id: 'self-hosted:mine-1',
          name: 'Mine 1',
          status: 'active',
          memoryUrl: 'https://box.tail1.ts.net',
          resource: `urn:ci:device:${id(1)}`,
          selfHosted: true,
        },
      ]);
    });

    it('drops an address that breaks the rules, or a resource that is no self-hosted id', async () => {
      answerBySlug({
        'ci-memory': [
          selfHosted(1, 'http://box.example.com'),
          selfHosted(2, 'https://192.168.1.20'),
          selfHosted(3, 'https://box.example.com/path'),
          selfHosted(4, 'https://user@box.example.com'),
          { ...selfHosted(5, 'https://box.example.com'), resource: 'urn:ci:device:box-device' },
          { ...selfHosted(6, 'https://box.example.com'), resource: undefined },
          selfHosted(7, 'https://fine.example.com'),
        ],
      });

      const devices = await listMemoryServersByCode(SIGN_IN, 'https://hub.example.com');

      expect(devices?.map((device) => device.memoryUrl)).toEqual(['https://fine.example.com']);
    });

    it('hides a "this computer" entry on a phone, and keeps it elsewhere', async () => {
      const apps = [
        selfHosted(1, 'http://127.0.0.1:8642', 'this-computer'),
        selfHosted(2, 'http://localhost:8642', 'network'),
        selfHosted(3, 'https://memory.example.com'),
        selfHosted(4, 'https://memory.localhost', 'network'),
      ];

      onPhone(true);
      answerBySlug({ 'ci-memory': apps });
      const phone = await listMemoryServersByCode(SIGN_IN, 'https://hub.example.com');
      expect(phone?.map((device) => device.memoryUrl)).toEqual(['https://memory.example.com']);

      onPhone(false);
      answerBySlug({ 'ci-memory': apps });
      const computer = await listMemoryServersByCode(SIGN_IN, 'https://hub.example.com');
      expect(computer).toHaveLength(4);
    });

    it('says why an iPhone cannot connect to a .local address, which Android and a computer can', async () => {
      const apps = [selfHosted(1, 'https://nas.local'), selfHosted(2, 'https://memory.example.com')];
      const platform = (name: 'ios' | 'android') =>
        vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => name });

      platform('ios');
      answerBySlug({ 'ci-memory': apps });
      const iphone = await listMemoryServersByCode(SIGN_IN, 'https://hub.example.com');
      expect(iphone?.map((device) => device.unavailable)).toEqual([
        'The iPhone app cannot stay connected to a .local address.',
        undefined,
      ]);

      platform('android');
      answerBySlug({ 'ci-memory': apps });
      const android = await listMemoryServersByCode(SIGN_IN, 'https://hub.example.com');
      expect(android?.map((device) => device.unavailable)).toEqual([undefined, undefined]);
    });

    it('never offers one from a list its sign-in cannot address: the token list of an older Portal', async () => {
      answerBySlug({ 'ci-memory': [selfHosted(1, 'https://box.example.com'), HUB_APP] });

      const devices = await listMemoryServers(
        { token: 'oidc-at', cookie: null, kind: 'oauth' },
        'https://hub.example.com',
      );

      expect(devices.map((device) => device.id)).toEqual(['box']);
      expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).not.toContain('include=');
    });
  });

  it('filters session-device lists down to a Memory app URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            devices: [
              {
                id: 'd1',
                displayName: 'Studio',
                status: 'active',
                apps: [
                  { slug: 'hub', url: 'https://hub.example.com' },
                  { slug: 'ci-memory', url: 'https://memory.example.com' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    const devices = await listMemoryServers(
      { token: 't', cookie: null, kind: 'session' },
      'https://hub.example.com',
    );

    expect(fetch).toHaveBeenCalledWith('https://hub.example.com/api/devices', expect.anything());
    expect(devices[0]?.memoryUrl).toBe('https://memory.example.com');
  });

  it('probes /api/health on the Memory origin (native HTTP, not webview fetch)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));

    await probeMemoryOrigin('https://memory.example.com/');

    expect(fetch).toHaveBeenCalledWith(
      'https://memory.example.com/api/health',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('rejects an unhealthy Memory origin', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 503 })));

    await expect(probeMemoryOrigin('https://memory.example.com')).rejects.toThrow(/503/);
  });

  describe('probePortalOrigin (the check before the sign-in sheet opens)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('goes to the Companion origin itself, over the same native HTTP bridge as the other Portal calls', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));

      await probePortalOrigin('https://hub.example.com/');

      expect(fetch).toHaveBeenCalledWith(
        'https://hub.example.com/api/auth/ok',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it.each([404, 500, 503])(
      'counts an HTTP %i as reachable: something is listening there',
      async (status) => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status })));

        await expect(probePortalOrigin('https://hub.example.com')).resolves.toBeUndefined();
      },
    );

    it('rejects when the request gets no answer at all (refused, DNS, offline)', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Load failed')));

      await expect(probePortalOrigin('http://192.168.0.4:9')).rejects.toThrow('Load failed');
    });

    it('gives up on a host that swallows the request, even where nothing honours an abort signal', async () => {
      vi.useFakeTimers();
      // Never settles, and ignores the signal — what the native bridge does.
      vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

      const probe = probePortalOrigin('http://192.168.0.4:9');
      const settled = expect(probe).rejects.toThrow(/No answer from http:\/\/192\.168\.0\.4:9/);

      await vi.advanceTimersByTimeAsync(8_000);
      await settled;
    });
  });

  it('defaults cloud connect to production, not the internal Hub appliance Portal', () => {
    expect(DEFAULT_PORTAL_URL).toBe('https://hub.ci.computer');
    expect(readPersistedPortalUrl()).toBe('https://hub.ci.computer');
  });

  it('persists the Companion URL for the next OIDC hop', () => {
    persistPortalUrl('https://hub.ci.computer/');

    expect(readPersistedPortalUrl()).toBe('https://hub.ci.computer');
  });

  it('does not restore an internal dev cloud host left by an older build', () => {
    localStorage.setItem('ci.deviceConnect.portalUrl', 'https://hub.companionintelligence.com');
    expect(readPersistedPortalUrl()).toBe('https://hub.ci.computer');
  });

  it('keeps an internal host the person saved', () => {
    localStorage.setItem('ci.deviceConnect.portalUrl', 'https://hub.ci.computer');
    persistPortalUrl('https://hub.companionintelligence.com');

    expect(readPersistedPortalUrl()).toBe('https://hub.companionintelligence.com');
    expect(localStorage.getItem('ci.deviceConnect.portalUrl')).toBeNull();
  });

  it('still honours a non-internal host saved by an older build', () => {
    localStorage.setItem('ci.deviceConnect.portalUrl', 'https://other.example.com/');
    expect(readPersistedPortalUrl()).toBe('https://other.example.com');
  });
});
