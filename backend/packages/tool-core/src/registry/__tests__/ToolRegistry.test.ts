/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ToolCapability } from '../../capability';
import type { IntentPrivacy, ToolInvocationContext } from '../../core/types';
import { ToolRegistryCore } from '../ToolRegistry';

import { openGate, recordingSink } from './gateDouble';

function makeLogger() {
  return {
    setContext: jest.fn(),
    debug: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  } as any;
}

const READ_PRIVACY: IntentPrivacy = {
  access: 'read',
  sensitivity: 'personal',
  destructive: false,
  external: false,
};

const DESTRUCTIVE_PRIVACY: IntentPrivacy = {
  access: 'delete',
  sensitivity: 'personal',
  destructive: true,
  external: false,
};

function fakeTool(name: string, data: unknown = { ok: true }, privacy: IntentPrivacy = READ_PRIVACY) {
  return {
    schema: {
      name,
      domain: 'memory',
      title: name,
      description: name,
      parameters: { type: 'object' },
      privacy,
      localCapable: true,
    },
    execute: jest.fn(async () => ({ success: true, data, executionTimeMs: 1 })),
  } as any;
}

/** A tool materialized from one user's stored config (what the MCP-client provider builds). */
function ownedTool(name: string, ownerUserId: string, data: unknown = { ok: true }) {
  const tool = fakeTool(name, data);
  tool.schema.domain = 'mcp';
  tool.schema.ownerUserId = ownerUserId;

  return tool;
}

function fakeProvider(tools: Record<string, any>) {
  const map = new Map(Object.entries(tools));

  return {
    name: 'fake',
    initialize: jest.fn(async () => {}),
    shutdown: jest.fn(async () => {}),
    getAvailableTools: jest.fn(async () => [...map.values()].map((t) => t.schema)),
    getTool: (n: string) => map.get(n),
    canHandle: (n: string) => map.has(n),
    getHealthStatus: jest.fn(async () => ({
      name: 'fake',
      status: 'healthy',
      toolCount: map.size,
      lastCheck: new Date(),
    })),
  } as any;
}

const context: ToolInvocationContext = { userId: 'user-1', capability: 'full' };

function asCapability(capability: ToolCapability): ToolInvocationContext {
  return { userId: 'user-1', capability };
}

describe('ToolRegistry', () => {
  function makeRegistry() {
    const { double: sink, record } = recordingSink();
    const registry = new ToolRegistryCore(makeLogger(), sink, openGate().double);

    return { registry, record };
  }

  it('keys tools by the executable (underscored) name while exposing the dotted intent name', async () => {
    const { registry } = makeRegistry();
    await registry.registerProvider(fakeProvider({ 'memory.recall': fakeTool('memory.recall') }));

    expect(registry.getRegisteredToolNames()).toEqual(['memory_recall']);
    expect(registry.hasTool('memory_recall')).toBe(true);
    expect(registry.getAvailableTools().map((s) => s.name)).toEqual(['memory.recall']);
  });

  it('getAgentFacingTools returns every tool (no raw/intent two-tier)', async () => {
    const { registry } = makeRegistry();
    await registry.registerProvider(
      fakeProvider({ 'memory.recall': fakeTool('memory.recall'), 'people.find': fakeTool('people.find') }),
    );

    expect(
      registry
        .getAgentFacingTools()
        .map((s) => s.name)
        .sort(),
    ).toEqual(['memory.recall', 'people.find']);
  });

  it('executes a tool by its executable name and emits tool.invoked via EventService', async () => {
    const { registry, record } = makeRegistry();
    const tool = fakeTool('memory.recall', { hits: [] });
    await registry.registerProvider(fakeProvider({ 'memory.recall': tool }));

    const result = await registry.executeTool('memory_recall', context, { q: 1 });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ hits: [] });
    expect(tool.execute).toHaveBeenCalledWith(context, { q: 1 });
    expect(record).toHaveBeenCalledTimes(1);
    const [payload] = record.mock.calls[0];
    expect(payload).toMatchObject({
      intent: 'memory.recall',
      tool: 'memory_recall',
      domain: 'memory',
      userId: 'user-1',
      outcome: 'success',
      access: 'read',
      external: false,
      destructive: false,
      // The provider that served it, which is what tells a ledger reader whether a call came from
      // a native intent or a user's own MCP server.
      source: 'fake',
    });
    expect(typeof (payload as { occurredAt?: unknown }).occurredAt).toBe('string');
  });

  it('never fails the tool call when telemetry emission throws', async () => {
    const record = jest.fn().mockRejectedValue(new Error('bus down'));
    const registry = new ToolRegistryCore(makeLogger(), { record }, openGate().double);
    await registry.registerProvider(fakeProvider({ 'memory.recall': fakeTool('memory.recall', { ok: 1 }) }));

    const result = await registry.executeTool('memory_recall', context, {});

    expect(result.success).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('returns TOOL_NOT_FOUND (and does not emit) for an unknown tool', async () => {
    const { registry, record } = makeRegistry();
    await registry.registerProvider(fakeProvider({ 'memory.recall': fakeTool('memory.recall') }));

    const result = await registry.executeTool('does_not_exist', context, {});

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('TOOL_NOT_FOUND');
    expect(record).not.toHaveBeenCalled();
  });

  /**
   * The gap this closes: enforcement used to live only in McpToolService, so whether the privacy
   * label meant anything depended on which door the caller came through. Every case here drives
   * the registry directly — the shared floor under MCP, the chat model, and the on-device tier
   * alike — and each would have passed (executed the tool) against the pre-fix registry, which
   * performed no authorization at all.
   */
  describe('capability enforcement (the floor every dispatcher stands on)', () => {
    async function registryWithForget() {
      const { registry, record } = makeRegistry();
      const forget = fakeTool('memory.forget', { archived: 1 }, DESTRUCTIVE_PRIVACY);
      await registry.registerProvider(fakeProvider({ 'memory.forget': forget }));

      return { registry, record, forget };
    }

    it('refuses a destructive tool to a read-only caller without executing it', async () => {
      const { registry, record, forget } = await registryWithForget();

      const result = await registry.executeTool('memory_forget', asCapability('read'), {});

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('TOOL_FORBIDDEN');
      expect(result.error?.retryable).toBe(false);
      expect(result.error?.message).toContain('"full"');
      // The point of the whole exercise: the tool never ran.
      expect(forget.execute).not.toHaveBeenCalled();
      // …and the refusal IS recorded, as `outcome: 'refused'`. The original reason for staying
      // silent — that feeding a refusal into the behavioral signal would record a deletion the
      // user never made — is preserved by the outcome value rather than by the silence: a
      // behavioural consumer filters `outcome <> 'refused'`, while an operator can finally see the
      // denied call.
      expect(record).toHaveBeenCalledTimes(1);
      const [payload] = record.mock.calls[0];
      expect(payload).toMatchObject({
        intent: 'memory.forget',
        tool: 'memory_forget',
        outcome: 'refused',
        errorCode: 'TOOL_FORBIDDEN',
        capability: 'read',
        destructive: true,
        access: 'delete',
      });
      // Nothing ran, so nothing took time. A 0 here would read as "returned instantly".
      expect(payload.durationMs).toBeUndefined();
    });

    it('refuses a destructive tool to a write caller too (delete is its own level)', async () => {
      const { registry, forget } = await registryWithForget();

      const result = await registry.executeTool('memory_forget', asCapability('write'), {});

      expect(result.error?.code).toBe('TOOL_FORBIDDEN');
      expect(forget.execute).not.toHaveBeenCalled();
    });

    it('lets a full-capability caller run the destructive tool exactly as before', async () => {
      const { registry, record, forget } = await registryWithForget();

      const result = await registry.executeTool('memory_forget', asCapability('full'), {});

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ archived: 1 });
      expect(forget.execute).toHaveBeenCalled();
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('still allows a read-only caller the read tools it is entitled to', async () => {
      const { registry } = makeRegistry();
      await registry.registerProvider(fakeProvider({ 'memory.recall': fakeTool('memory.recall') }));

      const result = await registry.executeTool('memory_recall', asCapability('read'), {});

      expect(result.success).toBe(true);
    });

    it('refuses a write tool to a read-only caller but allows it at write', async () => {
      const { registry } = makeRegistry();
      const write: IntentPrivacy = { ...READ_PRIVACY, access: 'write' };
      await registry.registerProvider(
        fakeProvider({ 'memory.remember': fakeTool('memory.remember', { ok: 1 }, write) }),
      );

      await expect(registry.executeTool('memory_remember', asCapability('read'), {})).resolves.toMatchObject({
        success: false,
        error: { code: 'TOOL_FORBIDDEN' },
      });
      await expect(registry.executeTool('memory_remember', asCapability('write'), {})).resolves.toMatchObject(
        { success: true },
      );
    });

    it('checks the tool exists before the capability, so a bad name is not reported as forbidden', async () => {
      const { registry } = await registryWithForget();

      const result = await registry.executeTool('does_not_exist', asCapability('read'), {});

      expect(result.error?.code).toBe('TOOL_NOT_FOUND');
    });

    it('resolves mashed Qwen names like memoryremember onto memory_remember', async () => {
      const { registry } = makeRegistry();
      const write: IntentPrivacy = { ...READ_PRIVACY, access: 'write' };
      await registry.registerProvider(
        fakeProvider({ 'memory.remember': fakeTool('memory.remember', { ok: 1 }, write) }),
      );

      const result = await registry.executeTool('memoryremember', asCapability('write'), {});

      expect(result.success).toBe(true);
    });

    it('routes invented memory_create_relationships onto memory_remember', async () => {
      const { registry } = makeRegistry();
      const write: IntentPrivacy = { ...READ_PRIVACY, access: 'write' };
      await registry.registerProvider(
        fakeProvider({ 'memory.remember': fakeTool('memory.remember', { ok: 1 }, write) }),
      );

      const result = await registry.executeTool('memory_create_relationships', asCapability('write'), {});

      expect(result.success).toBe(true);
    });
  });

  /**
   * The registry is one process-global map, loaded once per provider, outside any request. A tool
   * materialized from a single user's stored config (an MCP-client tool, bound to that user's
   * server and secrets) therefore used to be listed to — and executable by — every other account
   * on the appliance. Every case below fails against the pre-fix registry, which filtered nothing
   * and only logged `context.userId`.
   *
   * On a single-account appliance this is a no-op; it is correctness for a multi-account box.
   */
  describe('per-user tool ownership', () => {
    async function registryWithOwnedTool() {
      const { registry, record } = makeRegistry();
      const owned = ownedTool('mcp.github.create_issue', 'user-1', { issue: 7 });
      await registry.registerProvider(
        fakeProvider({ 'mcp.github.create_issue': owned, 'memory.recall': fakeTool('memory.recall') }),
      );

      return { registry, record, owned };
    }

    it('lists an owned tool to its owner alongside the unowned ones', async () => {
      const { registry } = await registryWithOwnedTool();

      expect(
        registry
          .getAvailableTools({ userId: 'user-1' })
          .map((s) => s.name)
          .sort(),
      ).toEqual(['mcp.github.create_issue', 'memory.recall']);
    });

    it("hides another user's owned tool while still listing the unowned ones", async () => {
      const { registry } = await registryWithOwnedTool();

      expect(registry.getAvailableTools({ userId: 'user-2' }).map((s) => s.name)).toEqual(['memory.recall']);
      expect(registry.getAgentFacingTools({ userId: 'user-2' }).map((s) => s.name)).toEqual([
        'memory.recall',
      ]);
    });

    it('treats a caller with no userId as nobody, not as everybody', async () => {
      const { registry } = await registryWithOwnedTool();

      expect(registry.getAvailableTools().map((s) => s.name)).toEqual(['memory.recall']);
      expect(registry.getOutboundCatalogTools().map((s) => s.name)).toEqual(['memory.recall']);
    });

    it("refuses to execute another user's owned tool, and does not run or record it", async () => {
      const { registry, record, owned } = await registryWithOwnedTool();

      const result = await registry.executeTool(
        'mcp_github_create_issue',
        {
          userId: 'user-2',
          capability: 'full',
        },
        {},
      );

      expect(result.success).toBe(false);
      // Reported as missing, not forbidden: a distinct refusal would confirm the other account
      // has a server by that name.
      expect(result.error?.code).toBe('TOOL_NOT_FOUND');
      expect(owned.execute).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it('refuses it to an unauthenticated caller too (naming it directly is not a way in)', async () => {
      const { registry, owned } = await registryWithOwnedTool();

      const result = await registry.executeTool('mcp_github_create_issue', { capability: 'full' }, {});

      expect(result.error?.code).toBe('TOOL_NOT_FOUND');
      expect(owned.execute).not.toHaveBeenCalled();
    });

    it('still executes the owned tool for its owner', async () => {
      const { registry, record, owned } = await registryWithOwnedTool();

      const result = await registry.executeTool(
        'mcp_github_create_issue',
        {
          userId: 'user-1',
          capability: 'full',
        },
        {},
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ issue: 7 });
      expect(owned.execute).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
    });

    it('leaves unowned native tools reachable by any user, including one with no userId', async () => {
      const { registry } = await registryWithOwnedTool();

      await expect(
        registry.executeTool('memory_recall', { userId: 'user-2', capability: 'full' }, {}),
      ).resolves.toMatchObject({ success: true });
      await expect(registry.executeTool('memory_recall', { capability: 'full' }, {})).resolves.toMatchObject({
        success: true,
      });
    });
  });

  describe('ownership decided at runtime (a schema getter)', () => {
    /**
     * The `messaging.*` intents: native tools whose owner is whoever the BlueBubbles connector
     * belongs to, which can change after boot. Their `schema` is a getter, so the registry has to
     * read it when it decides rather than once at registration.
     */
    function runtimeOwnedTool(name: string, owner: { current: string }) {
      const base = fakeTool(name);
      const baseSchema = base.schema;

      return {
        get schema() {
          return { ...baseSchema, ownerUserId: owner.current };
        },
        execute: base.execute,
      } as any;
    }

    async function registryWithRuntimeOwner() {
      const { registry } = makeRegistry();
      const owner = { current: 'user-1' };
      const tool = runtimeOwnedTool('messaging.listChats', owner);
      await registry.registerProvider(
        fakeProvider({ 'messaging.listChats': tool, 'memory.recall': fakeTool('memory.recall') }),
      );

      return { registry, owner, tool };
    }

    it('follows the owner as it changes, for listing and for execution', async () => {
      const { registry, owner, tool } = await registryWithRuntimeOwner();

      expect(registry.getAvailableTools({ userId: 'user-1' }).map((s) => s.name)).toContain(
        'messaging.listChats',
      );
      expect(registry.getAvailableTools({ userId: 'user-2' }).map((s) => s.name)).toEqual(['memory.recall']);

      owner.current = 'user-2';

      expect(registry.getAvailableTools({ userId: 'user-1' }).map((s) => s.name)).toEqual(['memory.recall']);
      expect(
        (await registry.executeTool('messaging_listChats', { userId: 'user-1', capability: 'full' }, {}))
          .error?.code,
      ).toBe('TOOL_NOT_FOUND');
      expect(tool.execute).not.toHaveBeenCalled();
      await expect(
        registry.executeTool('messaging_listChats', { userId: 'user-2', capability: 'full' }, {}),
      ).resolves.toMatchObject({ success: true });
    });

    it('isToolVisibleTo answers the same rule for one tool, and false for an unknown name', async () => {
      const { registry } = await registryWithRuntimeOwner();

      expect(registry.isToolVisibleTo('messaging_listChats', 'user-1')).toBe(true);
      expect(registry.isToolVisibleTo('messaging.listChats', 'user-1')).toBe(true);
      expect(registry.isToolVisibleTo('messaging_listChats', 'user-2')).toBe(false);
      expect(registry.isToolVisibleTo('messaging_listChats', undefined)).toBe(false);
      expect(registry.isToolVisibleTo('memory_recall', 'user-2')).toBe(true);
      expect(registry.isToolVisibleTo('no_such_tool', 'user-1')).toBe(false);
    });

    it('lists an owned catalog tool in the outbound catalog to its owner only', async () => {
      const { registry } = await registryWithRuntimeOwner();

      expect(
        registry
          .getOutboundCatalogTools({ userId: 'user-1' })
          .map((s) => s.name)
          .sort(),
      ).toEqual(['memory.recall', 'messaging.listChats']);
      expect(registry.getOutboundCatalogTools({ userId: 'user-2' }).map((s) => s.name)).toEqual([
        'memory.recall',
      ]);
      expect(registry.getOutboundCatalogTools().map((s) => s.name)).toEqual(['memory.recall']);
    });

    it('getOutboundCatalogToolsForEveryOwner keeps owned tools, and still drops opted-out providers', async () => {
      const { registry } = await registryWithRuntimeOwner();
      const optedOut = fakeProvider({
        'mcp.github.create_issue': ownedTool('mcp.github.create_issue', 'user-1'),
      });
      optedOut.name = 'mcp-client';
      optedOut.includeInOutboundCatalog = false;
      await registry.registerProvider(optedOut);

      expect(
        registry
          .getOutboundCatalogToolsForEveryOwner()
          .map((s) => s.name)
          .sort(),
      ).toEqual(['memory.recall', 'messaging.listChats']);
    });
  });

  /**
   * An MCP server's tools change at runtime. The provider is refreshed each time one connects,
   * fails or reconnects. The refresh used to drop the provider's tools and then wait for the new
   * list, so a call the model had just been offered could land in that wait and get TOOL_NOT_FOUND.
   */
  describe('refreshing a provider', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });

      return { promise, resolve, reject };
    }

    /** Lets every promise chain that can move on do so. */
    function flushPromises() {
      return new Promise((resolve) => setImmediate(resolve));
    }

    /** A provider whose list is whatever `tools` holds when it is read. */
    function liveProvider(initial: Record<string, any>) {
      const provider = fakeProvider(initial);
      const state = { tools: new Map(Object.entries(initial)) };
      provider.name = 'mcp';
      provider.getTool = (name: string) => state.tools.get(name);
      provider.getAvailableTools = jest.fn(async () => [...state.tools.values()].map((t) => t.schema));

      return { provider, state };
    }

    it('keeps the tools callable while the new list is read, then swaps it in', async () => {
      const { registry } = makeRegistry();
      const recall = fakeTool('mcp.self.recall');
      const { provider, state } = liveProvider({ 'mcp.self.recall': recall });
      await registry.registerProvider(provider);

      const read = deferred<any[]>();
      provider.getAvailableTools.mockImplementationOnce(() => read.promise);
      const refresh = registry.refreshProvider('mcp');

      // The model was offered the tool before the refresh began; its call lands mid-refresh.
      expect(registry.hasTool('mcp_self_recall')).toBe(true);
      const result = await registry.executeTool('mcp_self_recall', context, {});
      expect(result.success).toBe(true);
      expect(recall.execute).toHaveBeenCalledTimes(1);

      const search = fakeTool('mcp.self.search');
      state.tools = new Map([['mcp.self.search', search]]);
      read.resolve([search.schema]);
      await refresh;

      expect(registry.getRegisteredToolNames()).toEqual(['mcp_self_search']);
    });

    // The refresh that fails may be the one after an approval was revoked, so the old list can't
    // be trusted: offering none of it is the safe side, as before.
    it("offers none of the provider's tools when the new list can't be read", async () => {
      const { registry } = makeRegistry();
      await registry.registerProvider(fakeProvider({ 'memory.recall': fakeTool('memory.recall') }));
      const { provider } = liveProvider({ 'mcp.self.recall': fakeTool('mcp.self.recall') });
      await registry.registerProvider(provider);

      provider.getAvailableTools.mockRejectedValueOnce(new Error('connection pool exhausted'));
      await registry.refreshProvider('mcp');

      expect(registry.getRegisteredToolNames()).toEqual(['memory_recall']);

      await registry.refreshProvider('mcp');

      expect(registry.getRegisteredToolNames()).toEqual(['memory_recall', 'mcp_self_recall']);
    });

    it('leaves a failed older read to the newer refresh still on its way', async () => {
      const { registry } = makeRegistry();
      const { provider } = liveProvider({ 'mcp.self.recall': fakeTool('mcp.self.recall') });
      await registry.registerProvider(provider);

      const failing = deferred<any[]>();
      provider.getAvailableTools.mockImplementationOnce(() => failing.promise);
      const older = registry.refreshProvider('mcp');

      const newerRead = deferred<any[]>();
      provider.getAvailableTools.mockImplementationOnce(() => newerRead.promise);
      const newer = registry.refreshProvider('mcp');

      let olderReturned = false;
      void older.then(() => {
        olderReturned = true;
      });
      failing.reject(new Error('connection pool exhausted'));
      await flushPromises();

      // The newer read is still out, so the tools stay callable and the older refresh waits for it.
      expect(registry.getRegisteredToolNames()).toEqual(['mcp_self_recall']);
      expect(olderReturned).toBe(false);

      const search = fakeTool('mcp.self.search');
      provider.getTool = (name: string) => (name === 'mcp.self.search' ? search : undefined);
      newerRead.resolve([search.schema]);
      await Promise.all([older, newer]);

      expect(olderReturned).toBe(true);
      expect(registry.getRegisteredToolNames()).toEqual(['mcp_self_search']);
    });

    // Revoking an approval awaits a refresh and then answers that the tool is revoked. When another
    // refresh started meanwhile, the revoke's own read is dropped for the newer one, so its await
    // has to last until that one has put its list in.
    it('returns from an overtaken refresh only once the newer list is in', async () => {
      const { registry } = makeRegistry();
      const { provider, state } = liveProvider({ 'mcp.self.recall': fakeTool('mcp.self.recall') });
      await registry.registerProvider(provider);

      const revokeRead = deferred<any[]>();
      provider.getAvailableTools.mockImplementationOnce(() => revokeRead.promise);
      const revoke = registry.refreshProvider('mcp').then(() => registry.hasTool('mcp_self_recall'));

      const otherRead = deferred<any[]>();
      provider.getAvailableTools.mockImplementationOnce(() => otherRead.promise);
      const other = registry.refreshProvider('mcp');

      state.tools = new Map();
      revokeRead.resolve([]);
      await flushPromises();

      // The revoke's read is superseded and the newer one is still out: the tool is still there,
      // so the revoke must not have returned yet.
      expect(registry.hasTool('mcp_self_recall')).toBe(true);

      otherRead.resolve([]);

      await expect(revoke).resolves.toBe(false);
      await other;
    });

    it('drops a list read by an older refresh that finishes after a newer one', async () => {
      const { registry } = makeRegistry();
      const { provider, state } = liveProvider({ 'mcp.self.recall': fakeTool('mcp.self.recall') });
      await registry.registerProvider(provider);

      const stale = deferred<any[]>();
      provider.getAvailableTools.mockImplementationOnce(() => stale.promise);
      const older = registry.refreshProvider('mcp');

      const search = fakeTool('mcp.self.search');
      state.tools = new Map([['mcp.self.search', search]]);
      await registry.refreshProvider('mcp');
      expect(registry.getRegisteredToolNames()).toEqual(['mcp_self_search']);

      // The older read comes back last, with the list from before the server changed.
      state.tools = new Map([['mcp.self.recall', fakeTool('mcp.self.recall')]]);
      stale.resolve([state.tools.get('mcp.self.recall').schema]);
      await older;

      expect(registry.getRegisteredToolNames()).toEqual(['mcp_self_search']);
    });

    it("leaves other providers' tools alone", async () => {
      const { registry } = makeRegistry();
      await registry.registerProvider(fakeProvider({ 'memory.recall': fakeTool('memory.recall') }));
      const { provider, state } = liveProvider({ 'mcp.self.recall': fakeTool('mcp.self.recall') });
      await registry.registerProvider(provider);

      state.tools = new Map();
      await registry.refreshProvider('mcp');

      expect(registry.getRegisteredToolNames()).toEqual(['memory_recall']);
    });
  });

  it('logs an egress warning when an external intent runs, and none when it does not', async () => {
    const logger = makeLogger();
    const registry = new ToolRegistryCore(logger, recordingSink().double, openGate().double);
    const external: IntentPrivacy = { ...READ_PRIVACY, external: true, sensitivity: 'low' };
    await registry.registerProvider(
      fakeProvider({
        'media.streamingAvailability': fakeTool('media.streamingAvailability', { titles: [] }, external),
        'memory.recall': fakeTool('memory.recall'),
      }),
    );

    await registry.executeTool('memory_recall', context, {});
    expect(logger.warn).not.toHaveBeenCalled();

    await registry.executeTool('media_streamingAvailability', context, {});
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('leaves the appliance'),
      expect.objectContaining({ intent: 'media.streamingAvailability' }),
    );
  });
});
