/* eslint-disable @typescript-eslint/no-explicit-any */
import { McpClientManagerService } from '../McpClientManagerService';

jest.mock('../../mapping', () => ({
  decryptedDraftFromEntity: (row: { transport: string }) =>
    row.transport === 'http'
      ? { name: 'Context7', transport: 'http', url: 'https://mcp.context7.com/mcp' }
      : {
          name: 'GitHub',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github@2025.4.8'],
        },
}));

/**
 * Every connection the manager opens has to be closed by somebody, or its server process runs in
 * the api container until a restart. A deleted GitHub server's `npm exec` was found still running
 * ten minutes after the delete: the delete closes the connection in the pool. These are the
 * connections that never got there.
 */
describe('McpClientManagerService closes the connections it does not keep', () => {
  const ROW = {
    id: 'cfg-1',
    userId: 'admin-1',
    slug: 'github',
    transport: 'stdio',
    enabled: true,
    discoveredTools: [],
    approvedTools: [],
  };

  function makeService() {
    const state: { row: Record<string, unknown> | null } = { row: { ...ROW } };
    const update = jest.fn(async (_id: string, patch: Record<string, unknown>) => {
      if (state.row) {
        Object.assign(state.row, patch);
      }
    });
    const repo = {
      findOne: jest.fn(async () => (state.row ? { ...state.row } : null)),
      find: jest.fn(async () => (state.row ? [{ ...state.row }] : [])),
      update,
      manager: { query: jest.fn(async () => [{ role: 'admin' }]) },
    };
    const logger = {
      setContext: jest.fn(),
      debug: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    const toolRegistry = { refreshProvider: jest.fn(async () => undefined) };
    const service = new McpClientManagerService(repo as any, {} as any, toolRegistry as any, logger as any);

    return { service, state, update, repo, toolRegistry };
  }

  function fakeLive(listTools: () => Promise<unknown> = async () => ({ tools: [] })) {
    return {
      client: { listTools: jest.fn(listTools), close: jest.fn(async () => undefined) },
      transport: { close: jest.fn(async () => undefined) } as any,
    };
  }

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** A transport that starts its process and then never answers `initialize`. */
  function silentTransport() {
    return {
      start: jest.fn(async () => undefined),
      send: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
    };
  }

  it('closes a server whose start ran past the timeout, so its process ends', async () => {
    jest.useFakeTimers();
    const { service } = makeService();
    const transport = silentTransport();
    jest.spyOn(service as any, 'buildTransport').mockReturnValue(transport);

    const connecting = service.connect('cfg-1');
    await jest.advanceTimersByTimeAsync(120_000);
    await connecting;

    expect(transport.start).toHaveBeenCalledTimes(1);
    expect(transport.close).toHaveBeenCalled();
    expect((service as any).connections.has('cfg-1')).toBe(false);
  });

  it('gives a local server two minutes to start, so a first npx install can finish', async () => {
    jest.useFakeTimers();
    const { service, update } = makeService();
    // `npx` answers nothing while it installs the package. Killing it then leaves a broken cache.
    const transport = silentTransport();
    jest.spyOn(service as any, 'buildTransport').mockReturnValue(transport);

    const connecting = service.connect('cfg-1');
    await jest.advanceTimersByTimeAsync(119_000);

    expect(transport.close).not.toHaveBeenCalled();
    expect(update).toHaveBeenLastCalledWith('cfg-1', { connectionStatus: 'connecting' });

    await jest.advanceTimersByTimeAsync(1_000);
    await connecting;

    expect(transport.close).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('cfg-1', {
      connectionStatus: 'error',
      lastError: 'MCP connect (github) timed out after 120000ms',
    });
  });

  it('gives a remote server 8 s to answer', async () => {
    jest.useFakeTimers();
    const { service, state, update } = makeService();
    state.row = { ...ROW, slug: 'context7', transport: 'http' };
    const transport = silentTransport();
    jest.spyOn(service as any, 'buildTransport').mockReturnValue(transport);

    const connecting = service.connect('cfg-1');
    await jest.advanceTimersByTimeAsync(7_000);

    expect(transport.close).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1_000);
    await connecting;

    expect(transport.close).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('cfg-1', {
      connectionStatus: 'error',
      lastError: 'MCP connect (context7) timed out after 8000ms',
    });
  });

  it('closes a server that finished starting after it was deleted', async () => {
    jest.useFakeTimers();
    const { service, state, update } = makeService();
    const live = fakeLive();
    let started!: (value: unknown) => void;
    jest.spyOn(service as any, 'openConnection').mockReturnValue(
      new Promise((resolve) => {
        started = resolve;
      }),
    );

    const connecting = service.connect('cfg-1');
    await jest.advanceTimersByTimeAsync(0);

    state.row = null;
    await service.onConfigChanged('cfg-1', 'deleted');

    started(live);
    await connecting;

    expect(live.client.close).toHaveBeenCalledTimes(1);
    expect(live.client.listTools).not.toHaveBeenCalled();
    expect((service as any).connections.has('cfg-1')).toBe(false);
    expect(update).not.toHaveBeenCalledWith(
      'cfg-1',
      expect.objectContaining({ connectionStatus: 'connected' }),
    );
    expect((service as any).reconnectTimers.has('cfg-1')).toBe(false);
  });

  it('closes a connection whose tools/list fails, instead of only dropping it from the pool', async () => {
    jest.useFakeTimers();
    const { service } = makeService();
    const live = fakeLive(async () => {
      throw new Error('tools/list timed out');
    });
    jest.spyOn(service as any, 'openConnection').mockResolvedValue(live);

    await service.connect('cfg-1');

    expect(live.client.close).toHaveBeenCalledTimes(1);
    expect((service as any).connections.has('cfg-1')).toBe(false);
  });

  it('keeps and later closes the connection of a server that is still wanted', async () => {
    jest.useFakeTimers();
    const { service, update } = makeService();
    const live = fakeLive();
    jest.spyOn(service as any, 'openConnection').mockResolvedValue(live);

    await service.connect('cfg-1');

    expect((service as any).connections.get('cfg-1')).toBe(live);
    expect(live.client.close).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('cfg-1', expect.objectContaining({ connectionStatus: 'connected' }));

    await service.onConfigChanged('cfg-1', 'deleted');

    expect(live.client.close).toHaveBeenCalledTimes(1);
    expect((service as any).connections.has('cfg-1')).toBe(false);
  });

  /** Lets the pending promise chain run until `ready()` holds. */
  async function until(ready: () => boolean) {
    for (let i = 0; i < 200 && !ready(); i++) {
      await Promise.resolve();
    }

    expect(ready()).toBe(true);
  }

  it('closes a second connect that a delete overtook while the first connection was closing', async () => {
    const { service, state } = makeService();
    const first = fakeLive();
    const second = fakeLive();
    const openConnection = jest.spyOn(service as any, 'openConnection').mockResolvedValueOnce(first);
    await service.connect('cfg-1');

    // Closing a stdio server waits for its process to exit, which can take seconds.
    let firstClosed!: () => void;
    first.client.close.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          firstClosed = () => resolve(undefined);
        }),
    );
    openConnection.mockResolvedValueOnce(second);
    const connecting = service.connect('cfg-1');
    await until(() => first.client.close.mock.calls.length > 0);

    state.row = null;
    await service.onConfigChanged('cfg-1', 'deleted');

    firstClosed();
    await connecting;

    expect(second.client.close).toHaveBeenCalledTimes(1);
    expect(second.client.listTools).not.toHaveBeenCalled();
    expect((service as any).connections.has('cfg-1')).toBe(false);
  });

  it('records nothing from a tools/list that comes back after the server was disabled', async () => {
    const { service, state, update } = makeService();
    let listed!: (value: unknown) => void;
    const live = fakeLive(
      () =>
        new Promise((resolve) => {
          listed = resolve;
        }),
    );
    jest.spyOn(service as any, 'openConnection').mockResolvedValue(live);

    const connecting = service.connect('cfg-1');
    await until(() => live.client.listTools.mock.calls.length > 0);

    (state.row as Record<string, unknown>).enabled = false;
    await service.onConfigChanged('cfg-1', 'toggled');

    listed({ tools: [{ name: 'create_issue', inputSchema: { type: 'object' } }] });
    await connecting;

    expect(live.client.close).toHaveBeenCalledTimes(1);
    expect(state.row).toEqual(
      expect.objectContaining({ connectionStatus: 'disconnected', discoveredTools: [] }),
    );
    expect(update).not.toHaveBeenCalledWith(
      'cfg-1',
      expect.objectContaining({ connectionStatus: 'connected' }),
    );
  });

  it('records nothing when the server is disabled while the approvals are read', async () => {
    // ROW has `approvedTools: []`, so the connect reads the approvals again after tools/list.
    const { service, state, update, repo } = makeService();
    let read!: (value: unknown) => void;
    repo.findOne
      .mockImplementationOnce(async () => ({ ...state.row }))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            read = resolve;
          }) as any,
      );
    const live = fakeLive();
    jest.spyOn(service as any, 'openConnection').mockResolvedValue(live);

    const connecting = service.connect('cfg-1');
    await until(() => repo.findOne.mock.calls.length >= 2);

    (state.row as Record<string, unknown>).enabled = false;
    await service.onConfigChanged('cfg-1', 'toggled');

    read({ ...state.row });
    await connecting;

    expect(live.client.close).toHaveBeenCalledTimes(1);
    expect(state.row).toEqual(expect.objectContaining({ connectionStatus: 'disconnected' }));
    expect(update).not.toHaveBeenCalledWith(
      'cfg-1',
      expect.objectContaining({ connectionStatus: 'connected' }),
    );
  });

  it('takes back the tools of a server that is disabled while it waits to retry', async () => {
    const { service, state, toolRegistry } = makeService();

    (state.row as Record<string, unknown>).enabled = false;
    await service.onConfigChanged('cfg-1', 'toggled');

    expect(toolRegistry.refreshProvider).toHaveBeenCalledWith('mcp');
    expect(state.row).toEqual(expect.objectContaining({ connectionStatus: 'disconnected' }));
  });

  it('says disconnected, not connecting, for a server disabled while it was starting', async () => {
    const { service, state } = makeService();
    const live = fakeLive();
    let started!: (value: unknown) => void;
    const openConnection = jest.spyOn(service as any, 'openConnection').mockReturnValue(
      new Promise((resolve) => {
        started = resolve;
      }),
    );

    const connecting = service.connect('cfg-1');
    await until(() => openConnection.mock.calls.length > 0);
    expect(state.row).toEqual(expect.objectContaining({ connectionStatus: 'connecting' }));

    (state.row as Record<string, unknown>).enabled = false;
    await service.onConfigChanged('cfg-1', 'toggled');

    started(live);
    await connecting;

    expect(live.client.close).toHaveBeenCalledTimes(1);
    expect(state.row).toEqual(expect.objectContaining({ connectionStatus: 'disconnected' }));
  });

  it("leaves the newer connection alone when an overtaken connect's owner lookup fails", async () => {
    jest.useFakeTimers();
    const { service, state, update, repo } = makeService();
    let lookupFailed!: (error: Error) => void;
    repo.manager.query.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          lookupFailed = reject;
        }) as any,
    );
    const live = fakeLive();
    jest.spyOn(service as any, 'openConnection').mockResolvedValue(live);

    const overtaken = service.connect('cfg-1');
    await until(() => repo.manager.query.mock.calls.length > 0);

    // An edit reconnects the server while the first connect still waits on the owner lookup.
    await service.onConfigChanged('cfg-1', 'updated');
    await until(() =>
      update.mock.calls.some(
        ([, patch]) => (patch as Record<string, unknown>).connectionStatus === 'connected',
      ),
    );

    lookupFailed(new Error('connection terminated'));
    await overtaken;

    expect(live.client.close).not.toHaveBeenCalled();
    expect((service as any).connections.get('cfg-1')).toBe(live);
    expect((service as any).reconnectTimers.has('cfg-1')).toBe(false);
    expect(state.row).toEqual(expect.objectContaining({ connectionStatus: 'connected' }));
  });

  /**
   * A transport that answers the handshake and `tools/list` like a server would, never answers
   * `tools/call` and reports its own close the way the stdio transport does when the process ends.
   */
  function serverThatHangsOnCalls() {
    const transport: any = {
      start: jest.fn(async () => undefined),
      close: jest.fn(async () => {
        transport.onclose?.();
      }),
      send: jest.fn(async (message: any) => {
        const answer = (result: unknown) =>
          queueMicrotask(() => transport.onmessage?.({ jsonrpc: '2.0', id: message.id, result }));

        if (message.method === 'initialize') {
          answer({
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fake', version: '1.0.0' },
          });
        } else if (message.method === 'tools/list') {
          answer({ tools: [{ name: 'create_issue', inputSchema: { type: 'object' } }] });
        }
      }),
    };

    return transport;
  }

  it('fails a tool call still waiting when the server exits, instead of after 60 s', async () => {
    const { service } = makeService();
    const transport = serverThatHangsOnCalls();
    jest.spyOn(service as any, 'buildTransport').mockReturnValue(transport);
    await service.connect('cfg-1');
    expect((service as any).connections.has('cfg-1')).toBe(true);

    const call = service.callTool('cfg-1', 'create_issue', {});
    await until(() => transport.send.mock.calls.some(([m]: any[]) => m.method === 'tools/call'));

    // The process ended on its own.
    transport.onclose();

    await expect(call).rejects.toThrow(/Connection closed/);
    expect((service as any).connections.has('cfg-1')).toBe(false);
    await service.onModuleDestroy();
  });

  it('fails a tool call still waiting when its server is disabled', async () => {
    const { service, state } = makeService();
    const transport = serverThatHangsOnCalls();
    jest.spyOn(service as any, 'buildTransport').mockReturnValue(transport);
    await service.connect('cfg-1');

    const call = service.callTool('cfg-1', 'create_issue', {});
    await until(() => transport.send.mock.calls.some(([m]: any[]) => m.method === 'tools/call'));

    (state.row as Record<string, unknown>).enabled = false;
    await service.onConfigChanged('cfg-1', 'toggled');

    await expect(call).rejects.toThrow(/Connection closed/);
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect((service as any).reconnectTimers.has('cfg-1')).toBe(false);
  });
});
