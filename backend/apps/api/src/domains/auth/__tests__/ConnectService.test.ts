const connect = { hubOrigins: 'https://hub.example.com' };

jest.mock('@ci/configuration', () => {
  const actual = jest.requireActual('@ci/configuration').default;

  return {
    __esModule: true,
    default: {
      ...actual,
      auth: {
        ...actual.auth,
        get connect() {
          return connect;
        },
      },
    },
  };
});

import {
  ConnectService,
  FULL_SURFACE_CONNECT_APPS,
  capabilityForApp,
  scopesForApp,
} from '../services/ConnectService';

/**
 * Unit tests for ConnectService — the connect-flow orchestration and its
 * security-relevant invariants (session resolution, return-origin allowlisting,
 * scoped/expiring key minting, and app-scoped revoke).
 */
function makeDeps() {
  const authService = { resolveLiveSession: jest.fn() };
  const userService = { findById: jest.fn() };
  const apiKeyService = {
    createOrRotate: jest.fn(),
    findByName: jest.fn(),
    removeByName: jest.fn(),
    findUserIdByName: jest.fn(),
  };
  const connectCodeService = { issue: jest.fn(), consume: jest.fn() };
  const logger = {
    setContext: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    log: jest.fn(),
    error: jest.fn(),
  };

  const service = new ConnectService(
    authService as never,
    userService as never,
    apiKeyService as never,
    connectCodeService as never,
    logger as never,
  );

  return { service, authService, userService, apiKeyService, connectCodeService };
}

describe('ConnectService.resolveSessionUser', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns null when no session cookie is present', async () => {
    const { service, authService } = makeDeps();
    expect(await service.resolveSessionUser(undefined)).toBeNull();
    expect(authService.resolveLiveSession).not.toHaveBeenCalled();
  });

  it('resolves the user when the cookie names a live session and the user exists', async () => {
    const { service, authService, userService } = makeDeps();
    authService.resolveLiveSession.mockResolvedValue({ userId: 'user-1', sessionId: 'sess-1' });
    userService.findById.mockResolvedValue({ id: 'user-1', email: 'owner@example.com' });

    expect(await service.resolveSessionUser('tok')).toEqual({ userId: 'user-1', email: 'owner@example.com' });
    expect(authService.resolveLiveSession).toHaveBeenCalledWith('tok');
    expect(userService.findById).toHaveBeenCalledWith(expect.anything(), 'user-1');
  });

  it('returns null and looks nobody up when the cookie names no live session', async () => {
    // A forged or expired cookie, a signup intent, or a session that was signed out.
    const { service, authService, userService } = makeDeps();
    authService.resolveLiveSession.mockResolvedValue(null);

    expect(await service.resolveSessionUser('tok')).toBeNull();
    expect(userService.findById).not.toHaveBeenCalled();
  });

  it('returns null when the session is live but the user no longer exists', async () => {
    const { service, authService, userService } = makeDeps();
    authService.resolveLiveSession.mockResolvedValue({ userId: 'ghost', sessionId: 'sess-1' });
    userService.findById.mockResolvedValue(null);

    expect(await service.resolveSessionUser('tok')).toBeNull();
  });
});

describe('ConnectService.isReturnUrlAllowed', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    connect.hubOrigins = 'https://hub.example.com';
  });

  it('allows a URL whose origin is on the allowlist', () => {
    const { service } = makeDeps();
    expect(service.isReturnUrlAllowed('https://hub.example.com/apps/x/callback?a=1')).toBe(true);
  });

  it('rejects a URL on a different origin', () => {
    const { service } = makeDeps();
    expect(service.isReturnUrlAllowed('https://evil.example.com/callback')).toBe(false);
  });

  it('rejects a malformed URL', () => {
    const { service } = makeDeps();
    expect(service.isReturnUrlAllowed('not a url')).toBe(false);
  });

  it('rejects everything when no origins are configured', () => {
    connect.hubOrigins = '';
    const { service } = makeDeps();
    expect(service.isReturnUrlAllowed('https://hub.example.com/x')).toBe(false);
  });

  it('supports multiple comma-separated origins', () => {
    connect.hubOrigins = 'https://a.example.com, https://b.example.com';
    const { service } = makeDeps();
    expect(service.isReturnUrlAllowed('https://b.example.com/x')).toBe(true);
  });
});

describe('ConnectService.approve', () => {
  beforeEach(() => jest.clearAllMocks());

  it('issues a one-time code WITHOUT minting a key (the mint is deferred to exchange)', async () => {
    const { service, apiKeyService, connectCodeService } = makeDeps();
    connectCodeService.issue.mockResolvedValue('one-time-code');

    const result = await service.approve('user-1', 'urn:app:x');

    expect(connectCodeService.issue).toHaveBeenCalledWith('user-1', 'urn:app:x');
    // No key is minted at consent time — an abandoned flow must not rotate away
    // (and destroy) an app's existing, still-injected key.
    expect(apiKeyService.createOrRotate).not.toHaveBeenCalled();
    expect(result).toEqual({ code: 'one-time-code' });
  });
});

describe('ConnectService.exchange', () => {
  beforeEach(() => jest.clearAllMocks());

  it("mints a per-app-scoped, ~90d-expiring key named app:<urn> under the code's bound user on redemption", async () => {
    const { service, apiKeyService, connectCodeService } = makeDeps();
    connectCodeService.consume.mockResolvedValue({ userId: 'user-1', appUrn: 'ci-openclaw:ci-marketplace' });
    apiKeyService.createOrRotate.mockResolvedValue({ key: 'raw-key' });

    const result = await service.exchange('one-time-code');

    const [ctx, data] = apiKeyService.createOrRotate.mock.calls[0];
    expect(ctx).toEqual({ userId: 'user-1' });
    expect(data.name).toBe('app:ci-openclaw:ci-marketplace');
    // Scopes come from scopesForApp (the same source the consent page reads).
    expect(data.scopes).toEqual(['memory', 'intents', 'mcp', 'agent-jobs']);
    // Capability is CHOSEN at mint time, not inherited from the api-key default.
    // `full` for the two paired harnesses, not because they are trusted with
    // deletion but because the managed-app rule in `resolveToolGate` turns their
    // destructive attempts into approval cards. `write` refused those calls
    // BEFORE the gate could queue them, so the card was unreachable and a
    // refusal the owner could not answer is an outage, not a policy.
    expect(data.capability).toBe('full');
    const ttlDays = (new Date(data.expires_at).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(ttlDays).toBeGreaterThan(89);
    expect(ttlDays).toBeLessThan(91);
    // The returned expiry is the same instant handed to the key mint.
    expect(result).toEqual({
      appUrn: 'ci-openclaw:ci-marketplace',
      key: 'raw-key',
      expiresAt: data.expires_at,
    });
  });

  it('mints the chat-agent tier for an app it has no specific knowledge of (the importer included)', async () => {
    const { service, apiKeyService, connectCodeService } = makeDeps();
    connectCodeService.consume.mockResolvedValue({
      userId: 'user-1',
      appUrn: 'ci-import-tools:ci-marketplace',
    });
    apiKeyService.createOrRotate.mockResolvedValue({ key: 'raw-key' });

    await service.exchange('one-time-code');

    const [, data] = apiKeyService.createOrRotate.mock.calls[0];
    // Not `[]`: an unreviewed app is confined to the tier, never handed the whole surface.
    expect(data.scopes).toEqual(['memory', 'intents', 'mcp']);
    // Capability is the second axis and is chosen per app too: an unknown app is
    // `write`, never `full`.
    expect(data.capability).toBe('write');
  });

  it('mints an explicitly-stated capability for an app nobody enumerated', async () => {
    const { service, apiKeyService, connectCodeService } = makeDeps();
    connectCodeService.consume.mockResolvedValue({
      userId: 'user-1',
      appUrn: 'some-third-party-app:ci-marketplace',
    });
    apiKeyService.createOrRotate.mockResolvedValue({ key: 'raw-key' });

    await service.exchange('one-time-code');

    const [, data] = apiKeyService.createOrRotate.mock.calls[0];
    // Not `undefined` — the whole point is that the mint states a level rather
    // than letting ApiKeyService fall back to DEFAULT_API_KEY_CAPABILITY.
    expect(data.capability).toBe('write');
  });

  it('mints a memory-only, write-capability key for the ci-mentra glasses bridge', async () => {
    const { service, apiKeyService, connectCodeService } = makeDeps();
    connectCodeService.consume.mockResolvedValue({ userId: 'user-1', appUrn: 'ci-mentra:ci-marketplace' });
    apiKeyService.createOrRotate.mockResolvedValue({ key: 'raw-key' });

    await service.exchange('one-time-code');

    const [, data] = apiKeyService.createOrRotate.mock.calls[0];
    expect(data.name).toBe('app:ci-mentra:ci-marketplace');
    // NOT the empty (full-surface) default — the bridge only touches /memory/*.
    expect(data.scopes).toEqual(['memory']);
    expect(data.capability).toBe('write');
  });

  it('returns null for an invalid/expired/used code without minting', async () => {
    const { service, apiKeyService, connectCodeService } = makeDeps();
    connectCodeService.consume.mockResolvedValue(null);

    expect(await service.exchange('bad-code')).toBeNull();
    expect(apiKeyService.createOrRotate).not.toHaveBeenCalled();
  });
});

describe('ConnectService.buildReturnUrl', () => {
  it('carries the one-time code and state back to the Hub', () => {
    const { service } = makeDeps();
    const url = new URL(service.buildReturnUrl('https://hub.example.com/cb', 'the-code', 'the-state'));

    expect(url.searchParams.get('code')).toBe('the-code');
    expect(url.searchParams.get('state')).toBe('the-state');
  });
});

describe('ConnectService.revokeByApp', () => {
  beforeEach(() => jest.clearAllMocks());

  it('revokes by the stable app:<urn> key name and returns the count', async () => {
    const { service, apiKeyService } = makeDeps();
    apiKeyService.removeByName.mockResolvedValue(1);

    const removed = await service.revokeByApp('urn:app:x');

    expect(apiKeyService.removeByName).toHaveBeenCalledWith('app:urn:app:x');
    expect(removed).toBe(1);
  });
});

describe('ConnectService.rotateByApp', () => {
  beforeEach(() => jest.clearAllMocks());

  it('re-mints under the same owner with freshly-derived per-app scopes', async () => {
    const { service, apiKeyService } = makeDeps();
    apiKeyService.findUserIdByName.mockResolvedValue('user-1');
    apiKeyService.createOrRotate.mockResolvedValue({ key: 'rotated-key' });

    const result = await service.rotateByApp('ci-openclaw:ci-marketplace');

    expect(apiKeyService.findUserIdByName).toHaveBeenCalledWith('app:ci-openclaw:ci-marketplace');
    const [ctx, data] = apiKeyService.createOrRotate.mock.calls[0];
    expect(ctx).toEqual({ userId: 'user-1' });
    // A rotate re-derives scopes AND capability, so it also heals a key minted
    // under an older policy (including one minted before capability was chosen).
    expect(data.scopes).toEqual(['memory', 'intents', 'mcp', 'agent-jobs']);
    expect(data.capability).toBe('full');
    expect(result?.key).toBe('rotated-key');
  });

  it("re-mints Companion Scan's key on the capture tier, so a rotation keeps its uploads working", async () => {
    // Scan's existing key predates per-app tiers (minted `[]`). The Hub rotates
    // it without asking the user again, so whatever this derives is what Scan
    // pushes with from then on: memory/intents/mcp would 403 /files/upload.
    const { service, apiKeyService } = makeDeps();
    apiKeyService.findUserIdByName.mockResolvedValue('user-1');
    apiKeyService.createOrRotate.mockResolvedValue({ key: 'rotated-key' });

    await service.rotateByApp('ci-web-xr-scan:ci-marketplace');

    const [, data] = apiKeyService.createOrRotate.mock.calls[0];
    expect(data.name).toBe('app:ci-web-xr-scan:ci-marketplace');
    expect(data.scopes).toEqual(['capture']);
    expect(data.capability).toBe('write');
  });

  it('returns null (no rotate) when the owner is unresolvable (unknown or multi-owner)', async () => {
    const { service, apiKeyService } = makeDeps();
    apiKeyService.findUserIdByName.mockResolvedValue(null);

    expect(await service.rotateByApp('ci-hermes:ci-marketplace')).toBeNull();
    expect(apiKeyService.createOrRotate).not.toHaveBeenCalled();
  });
});

describe('capabilityForApp (authority chosen per app, never inherited)', () => {
  /**
   * The two harnesses whose destructive calls are queued as approval cards by
   * `resolveToolGate`'s `managed-app` rule. Their `full` is only defensible
   * BECAUSE of that rule, so this list and that rule must move together — see
   * the invariant test at the bottom of this block.
   */
  const GATED_HARNESSES = ['ci-openclaw:ci-marketplace', 'ci-hermes:ci-marketplace'];

  it('gives the gated harnesses full — the card is the control, not the capability', () => {
    // This assertion was `write` until the managed-app gate landed, and the two
    // changed together on purpose. `write` looked like the safer number and was
    // strictly worse: `capabilityAllows` refuses a destructive intent below
    // `full` BEFORE the gate runs, and a deny is never laundered into a queue —
    // so the harness got a flat 403 and the owner never saw a card. The
    // authority is wider; the reachable behaviour is narrower, because now the
    // owner is asked instead of the agent being stonewalled.
    for (const appUrn of GATED_HARNESSES) {
      expect(capabilityForApp(appUrn)).toBe('full');
    }
  });

  it('gives the bulk importer write, not full — full surface is not full authority', () => {
    expect(capabilityForApp('ci-import-tools:ci-marketplace')).toBe('write');
  });

  it('gives the ci-mentra glasses bridge write — it records turns but is not gated', () => {
    expect(capabilityForApp('ci-mentra:ci-marketplace')).toBe('write');
    expect(capabilityForApp('ci-mentra:some-other-store')).toBe('write');
  });

  it('defaults an unknown app to the narrow write level', () => {
    expect(capabilityForApp('some-third-party-app:ci-marketplace')).toBe('write');
  });

  it('mints full ONLY for an app paired with the confirmation gate', () => {
    // The surviving half of the old "never mints a destructive key for any app
    // URN". That blanket claim is gone deliberately, but the narrow one is what
    // actually protected anything and it is now load-bearing: an app added to
    // this switch without a matching entry in the gate would hold real
    // destructive authority with nothing asking the owner first.
    for (const appUrn of [
      'ci-import-tools:ci-marketplace',
      'some-third-party-app:some-other-store',
      'ci-openclaw-lookalike:ci-marketplace',
      'not-ci-hermes:ci-marketplace',
      'ci-mentra:ci-marketplace',
    ]) {
      expect(capabilityForApp(appUrn)).not.toBe('full');
    }
  });

  it('keys on the app name segment, ignoring the store', () => {
    // Which also means a harness keeps its gated capability from any store —
    // the pairing is with the APP, not with where it was installed from.
    expect(capabilityForApp('ci-openclaw:some-other-store')).toBe('full');
    expect(capabilityForApp('ci-import-tools:some-other-store')).toBe('write');
  });
});

describe('scopesForApp (two-tier least-privilege)', () => {
  it('confines the chat agents to the memory/intents/mcp/agent-jobs tier', () => {
    expect(scopesForApp('ci-openclaw:ci-marketplace')).toEqual(['memory', 'intents', 'mcp', 'agent-jobs']);
    expect(scopesForApp('ci-hermes:ci-marketplace')).toEqual(['memory', 'intents', 'mcp', 'agent-jobs']);
  });

  it('SECURITY: gives the agent-jobs plane to the chat agents only', () => {
    // A job's ask is run by the harness with the harness's own key (intents, MCP, full). Under
    // `memory`, every memory-only app could have the chat agent act for it and read the result.
    for (const appName of [
      'ci-mentra',
      'ci-ha-voice',
      'ci-glasses-bridge',
      'ci-spatial-companion-webxr',
      'ci-avatar-companion',
      'ci-capture',
      'ci-web-xr-scan',
    ]) {
      expect(scopesForApp(`${appName}:ci-marketplace`)).not.toContain('agent-jobs');
    }

    // Nor an app nobody reviewed, though it otherwise gets the chat-agent surface.
    expect(scopesForApp('some-third-party-app:ci-marketplace')).not.toContain('agent-jobs');
    expect(scopesForApp('hermes-agent:ci-marketplace')).not.toContain('agent-jobs');
  });

  it('confines the ci-mentra glasses bridge to the memory scope only', () => {
    expect(scopesForApp('ci-mentra:ci-marketplace')).toEqual(['memory']);
    expect(scopesForApp('ci-mentra:some-other-store')).toEqual(['memory']);
    // Must never fall through to the empty (full-access) default.
    expect(scopesForApp('ci-mentra:ci-marketplace')).not.toEqual([]);
  });

  it('confines Home Assistant voice to memory alone', () => {
    // Recall before an answer, /memory/turn after it; no intents, MCP or data plane.
    expect(scopesForApp('ci-ha-voice:ci-marketplace')).toEqual(['memory']);
    // write, because /memory/turn is @RequireCapability(write); never full.
    expect(capabilityForApp('ci-ha-voice:ci-marketplace')).toBe('write');
  });

  it.each(['ci-spatial-companion-webxr', 'ci-avatar-companion'])(
    'confines the 3D avatar app %s to memory alone',
    (appName) => {
      // Context and recall before a reply, /memory/turn after it; no intents, MCP or data plane.
      expect(scopesForApp(`${appName}:ci-marketplace`)).toEqual(['memory']);
      expect(scopesForApp(`${appName}:some-other-store`)).toEqual(['memory']);
      // write, because /memory/turn is @RequireCapability(write); never full.
      expect(capabilityForApp(`${appName}:ci-marketplace`)).toBe('write');
    },
  );

  it('SECURITY: confines an app it has no specific knowledge of to the same tier — never full access', () => {
    // The default used to be an EMPTY scope list, which the guards read as
    // "not scope-limited": every route, files, bulk ingest, the whole-account
    // export, handed to any unreviewed marketplace app on Approve.
    expect(scopesForApp('some-third-party-app:ci-marketplace')).toEqual(['memory', 'intents', 'mcp']);
    expect(scopesForApp('ci-import-tools:ci-marketplace')).toEqual(['memory', 'intents', 'mcp']);
  });

  it('grants full access only to an app on the reviewed allowlist, which is empty', () => {
    expect(FULL_SURFACE_CONNECT_APPS.size).toBe(0);
    for (const name of ['ci-openclaw', 'ci-hermes', 'ci-import-tools', 'some-third-party-app']) {
      expect(scopesForApp(`${name}:ci-marketplace`)).not.toEqual([]);
    }
  });

  it('keys on the app name segment, ignoring the store', () => {
    expect(scopesForApp('ci-openclaw:some-other-store')).toEqual(['memory', 'intents', 'mcp', 'agent-jobs']);
  });

  /**
   * Every CI-Marketplace app that declares `hub_integration.memory`, plus the
   * apps reviewed ahead of declaring it, and the scopes the routes they call
   * need. A change here is a change to a key those apps ALREADY hold: CI-Hub
   * rotates connected keys on a timer and `rotateByApp` re-derives from
   * `scopesForApp`, so a wrong entry breaks a working connection silently at its
   * next rotation. That is how Companion Scan lost `capture` when the default
   * became the chat-agent tier. Adding an app to the marketplace with a memory
   * integration means adding a row here.
   */
  const MARKETPLACE_MEMORY_CONSUMERS: Record<string, string[]> = {
    // /memory/*, /v1/agent/jobs (packet + checkpoint), /intents (+ execute), /mcp
    'ci-openclaw': ['memory', 'intents', 'mcp', 'agent-jobs'],
    // /memory/*, /intents (+ execute), /mcp; the same tier as ci-openclaw
    'ci-hermes': ['memory', 'intents', 'mcp', 'agent-jobs'],
    // POST /files/upload + POST /v1/events (CI-Spatial server/memory_push.ts)
    'ci-web-xr-scan': ['capture'],
    // /files/upload, PATCH /files/:id, /v1/events
    'ci-capture': ['capture'],
    // POST /memory/recall + POST /memory/turn (CI-Even-Realities agent-hub)
    'ci-glasses-bridge': ['memory'],
    // GET /memory/context, POST /memory/recall + /memory/turn (companion-avatar proxy). Neither
    // listing declares the integration yet.
    'ci-spatial-companion-webxr': ['memory'],
    'ci-avatar-companion': ['memory'],
    // Nothing reads the token yet; the default tier (no agent-jobs).
    'hermes-agent': ['memory', 'intents', 'mcp'],
  };

  it.each(Object.entries(MARKETPLACE_MEMORY_CONSUMERS))('mints %s exactly %j', (appName, scopes) => {
    expect(scopesForApp(`${appName}:ci-marketplace`)).toEqual(scopes);
  });

  it('never hands a capture app the chat-agent tier, which 403s both of its upload routes', () => {
    // FilesController.upload and BulkIngestController both require `capture`;
    // memory/intents/mcp reach neither.
    for (const appName of ['ci-web-xr-scan', 'ci-capture']) {
      expect(scopesForApp(`${appName}:ci-marketplace`)).toContain('capture');
      expect(capabilityForApp(`${appName}:ci-marketplace`)).toBe('write');
    }
  });
});
