/* eslint-disable @typescript-eslint/no-explicit-any */
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { McpClientManagerService } from '../McpClientManagerService';

jest.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  getDefaultEnvironment: () => ({ PATH: '/usr/bin' }),
  // Stands in for the spawn: records what it was asked to start, then fails like a server that exits.
  StdioClientTransport: jest.fn().mockImplementation(() => ({
    start: async () => {
      throw new Error('spawn reached in test');
    },
    close: async () => {},
    send: async () => {},
  })),
}));

const Transport = StdioClientTransport as unknown as jest.Mock;

const FS_ARGS = ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '${ALLOWED_PATH}'];

function makeService(config?: Record<string, unknown>) {
  const update = jest.fn(async () => undefined);
  const repo = {
    findOne: jest.fn(async () => config ?? null),
    find: jest.fn(async () => (config ? [config] : [])),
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
  const secretCodec = {
    decryptEntries: jest.fn((entries: unknown[]) => entries),
    decryptAuth: jest.fn(() => null),
  };
  const service = new McpClientManagerService(repo as any, secretCodec as any, {} as any, logger as any);

  return { service, update };
}

function fsDraft(folder: string) {
  return {
    name: 'Filesystem',
    transport: 'stdio' as const,
    command: 'npx',
    args: FS_ARGS,
    env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: folder }],
    catalogSlug: 'filesystem-mcp',
  };
}

function savedRow(fields: Record<string, unknown>) {
  return {
    id: 'cfg-1',
    userId: 'admin-1',
    enabled: true,
    approvedTools: [],
    transport: 'stdio',
    ...fields,
  };
}

/** Connects the saved row, then reports which configs were left waiting to retry. */
async function connectOnce(service: McpClientManagerService): Promise<string[]> {
  const reconnectTimers: Map<string, unknown> = (service as any).reconnectTimers;

  try {
    await service.connect('cfg-1');

    return Array.from(reconnectTimers.keys());
  } finally {
    await service.onModuleDestroy();
  }
}

const ASK =
  "Fill in Allowed path (ALLOWED_PATH) under Environment variables. The server's arguments use ${ALLOWED_PATH}, so it can't start without it.";

describe('McpClientManagerService: a stdio argument that names a variable', () => {
  beforeEach(() => {
    Transport.mockClear();
  });

  it('starts Filesystem from the catalog on the folder in ALLOWED_PATH, not on the text ${ALLOWED_PATH}', async () => {
    const { service } = makeService();

    await service.probe(fsDraft('/srv/files'));

    expect(Transport).toHaveBeenCalledTimes(1);
    expect(Transport.mock.calls[0][0]).toMatchObject({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '/srv/files'],
      env: expect.objectContaining({ ALLOWED_PATH: '/srv/files' }),
    });
  });

  it('starts a hand-added server with its arguments as typed, ${...} included', async () => {
    const { service } = makeService();
    const args = ['-c', 'exec my-mcp --token "${TOKEN}"'];

    await service.probe({
      name: 'Mine',
      transport: 'stdio',
      command: 'sh',
      args,
      env: [{ key: 'TOKEN', secret: true, value: 'it"s $ecret' }],
    });

    expect(Transport.mock.calls[0][0]).toMatchObject({
      args,
      env: expect.objectContaining({ TOKEN: 'it"s $ecret' }),
    });
  });

  it.each([
    ['empty', '', ASK],
    ['/', '/', "that's the whole of Memory's container"],
  ])('Test connection with the folder %s says why and starts nothing', async (_what, folder, reason) => {
    const { service } = makeService();

    const result = await service.probe(fsDraft(folder));

    expect(result.success).toBe(false);
    expect(result.error).toContain(reason);
    expect(Transport).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', '', ASK],
    ['/proc', '/proc', 'it is /proc'],
  ])(
    'a saved Filesystem with its folder %s is not started or retried, and Settings says why',
    async (_what, folder, reason) => {
      const { service, update } = makeService(
        savedRow({
          slug: 'filesystem',
          name: 'Filesystem',
          command: 'npx',
          args: FS_ARGS,
          env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: folder }],
          catalogSlug: 'filesystem-mcp',
        }),
      );

      // Only an edit can fix the folder, and an edit reconnects, so nothing waits to try again.
      const retries = await connectOnce(service);

      expect(Transport).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith('cfg-1', {
        connectionStatus: 'error',
        lastError: expect.stringContaining(reason),
      });
      expect(retries).toEqual([]);
    },
  );

  it('still retries a server that failed to start for any other reason', async () => {
    const { service } = makeService(
      savedRow({
        slug: 'mine',
        name: 'Mine',
        command: 'my-mcp',
        args: ['${ROOT}'],
        env: [],
        catalogSlug: null,
      }),
    );

    const retries = await connectOnce(service);

    expect(Transport.mock.calls[0][0]).toMatchObject({ args: ['${ROOT}'] });
    expect(retries).toEqual(['cfg-1']);
  });
});
