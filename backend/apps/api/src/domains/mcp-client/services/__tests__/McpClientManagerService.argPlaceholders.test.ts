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
  const logger = { setContext: jest.fn(), debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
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
  };
}

const ASK =
  "Fill in Allowed path (ALLOWED_PATH) under Environment variables. The server's arguments use ${ALLOWED_PATH}, so it can't start without it.";

describe('McpClientManagerService: a stdio argument that names a variable', () => {
  beforeEach(() => {
    Transport.mockClear();
  });

  it('starts Filesystem on the folder in ALLOWED_PATH, not on the text ${ALLOWED_PATH}', async () => {
    const { service } = makeService();

    await service.probe(fsDraft('/srv/files'));

    expect(Transport).toHaveBeenCalledTimes(1);
    expect(Transport.mock.calls[0][0]).toMatchObject({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '/srv/files'],
      env: expect.objectContaining({ ALLOWED_PATH: '/srv/files' }),
    });
  });

  it('Test connection with the folder empty says what to fill in and starts nothing', async () => {
    const { service } = makeService();

    await expect(service.probe(fsDraft(''))).resolves.toEqual({ success: false, error: ASK });
    expect(Transport).not.toHaveBeenCalled();
  });

  it('a saved server with its folder empty is not started and Settings says why', async () => {
    const { service, update } = makeService({
      id: 'cfg-1',
      userId: 'admin-1',
      slug: 'filesystem',
      name: 'Filesystem',
      transport: 'stdio',
      command: 'npx',
      args: FS_ARGS,
      env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: '' }],
      enabled: true,
      approvedTools: [],
    });

    try {
      await service.connect('cfg-1');
    } finally {
      await service.onModuleDestroy();
    }

    expect(Transport).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('cfg-1', { connectionStatus: 'error', lastError: ASK });
  });
});
