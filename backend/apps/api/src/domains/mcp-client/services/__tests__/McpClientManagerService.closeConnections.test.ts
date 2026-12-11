/* eslint-disable @typescript-eslint/no-explicit-any */
import { McpClientManagerService } from '../McpClientManagerService';

jest.mock('../../mapping', () => ({
  decryptedDraftFromEntity: () => ({
    name: 'GitHub',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github@2025.4.8'],
  }),
}));

/**
 * Every connection the manager opens has to be closed by somebody, or its server process runs in
 * the api container until a restart. A deleted GitHub server's `npm exec` was found still running
 * ten minutes after the delete: the delete closes the connection in the pool, and these are the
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
    const service = new McpClientManagerService(
      repo as any,
      {} as any,
      { refreshProvider: jest.fn(async () => undefined) } as any,
      logger as any,
    );

    return { service, state, update };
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

  it('closes a server whose start ran past the timeout, so its process ends', async () => {
    jest.useFakeTimers();
    const { service } = makeService();
    // A transport that starts its process and then never answers `initialize`, as `npx` does
    // while it is still installing the package.
    const transport = {
      start: jest.fn(async () => undefined),
      send: jest.fn(async () => undefined),
      close: jest.fn(async () => undefined),
    };
    jest.spyOn(service as any, 'buildTransport').mockReturnValue(transport);

    const connecting = service.connect('cfg-1');
    await jest.advanceTimersByTimeAsync(8_000);
    await connecting;

    expect(transport.start).toHaveBeenCalledTimes(1);
    expect(transport.close).toHaveBeenCalled();
    expect((service as any).connections.has('cfg-1')).toBe(false);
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
});
