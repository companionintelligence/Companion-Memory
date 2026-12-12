import { BadRequestException } from '@nestjs/common';
import type { Repository } from 'typeorm';

import type { LoggerService } from '@ci/common/logging';

import { getMcpSuggestedCatalog } from '../../catalog/mcpSuggestedCatalog';
import { McpServerConfigEntity } from '../../entities/McpServerConfigEntity';
import type { CreateMcpServerConfigDto } from '../../types';
import type { McpClientManagerService } from '../McpClientManagerService';
import type { McpSecretCodec } from '../McpSecretCodec';
import { McpServerConfigService } from '../McpServerConfigService';

/**
 * Filesystem from the catalog takes its folder as `${ALLOWED_PATH}` in its arguments and asks for
 * ALLOWED_PATH as a variable. A catalog server saved with that variable empty (or its row removed)
 * could only fail to start, on a folder literally named `${ALLOWED_PATH}`, so the save is refused
 * with what to fill in.
 */
function buildService(stored?: Partial<McpServerConfigEntity>) {
  const onConfigChanged = jest.fn(async () => {});
  const update = jest.fn(async () => undefined);
  const row = stored ? Object.assign(new McpServerConfigEntity(), stored) : null;
  const repo = {
    exists: async () => false,
    create: (fields: Partial<McpServerConfigEntity>) => Object.assign(new McpServerConfigEntity(), fields),
    save: async (entity: McpServerConfigEntity) =>
      Object.assign(entity, { createdAt: new Date(0), updatedAt: new Date(0), lastConnectedAt: null, lastError: null }),
    findOne: async () => row,
    update,
  } as unknown as Repository<McpServerConfigEntity>;

  const secretCodec = {
    encryptEntries: (entries: unknown[]) => entries,
    encryptAuth: (auth: unknown) => auth,
    mergeEntriesForUpdate: (_stored: unknown[], submitted: unknown[]) => submitted,
  } as unknown as McpSecretCodec;

  const manager = { onConfigChanged } as unknown as McpClientManagerService;
  const service = new McpServerConfigService(repo, secretCodec, manager, {
    setContext: () => {},
    warn: () => {},
  } as unknown as LoggerService);

  return { service, onConfigChanged, update };
}

const filesystem = getMcpSuggestedCatalog().normal.find((entry) => entry.slug === 'filesystem-mcp')!;

/** What Settings sends for the catalog's Filesystem entry, with the folder as typed. */
function fromCatalog(folder: string | null): CreateMcpServerConfigDto {
  return {
    name: 'Filesystem',
    transport: 'stdio',
    command: filesystem.command,
    args: filesystem.args,
    env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: folder }],
    catalogSlug: 'filesystem-mcp',
  };
}

const ASK =
  "Fill in Allowed path (ALLOWED_PATH) under Environment variables. The server's arguments use ${ALLOWED_PATH}, so it can't start without it.";

describe('McpServerConfigService: arguments that name a variable', () => {
  it('the catalog Filesystem entry still takes its folder from ALLOWED_PATH', () => {
    expect(filesystem.args).toContain('${ALLOWED_PATH}');
    expect(filesystem.env?.map((spec) => spec.key)).toEqual(['ALLOWED_PATH']);
  });

  it.each([
    ['empty', ''],
    ['blank', '  '],
  ])('refuses to add Filesystem with its folder %s and starts nothing', async (_what, folder) => {
    const { service, onConfigChanged } = buildService();

    const attempt = service.create('user-1', fromCatalog(folder));

    await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    await expect(attempt).rejects.toThrow(ASK);
    expect(onConfigChanged).not.toHaveBeenCalled();
  });

  it('refuses Filesystem with the ALLOWED_PATH row removed, naming it as the catalog does', async () => {
    const { service, onConfigChanged } = buildService();

    await expect(service.create('user-1', { ...fromCatalog(null), env: [] })).rejects.toThrow(ASK);
    expect(onConfigChanged).not.toHaveBeenCalled();
  });

  it('adds Filesystem with a folder and keeps the placeholder, so editing the folder later moves it', async () => {
    const { service, onConfigChanged } = buildService();

    const created = await service.create('user-1', fromCatalog('/srv/files'));

    expect(created.args).toEqual(filesystem.args);
    expect(created.env).toEqual([{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: '/srv/files' }]);
    expect(onConfigChanged).toHaveBeenCalledWith(created.id, 'created');
  });

  it('leaves a hand-added server whose ${...} names no variable of its own as it was', async () => {
    const { service } = buildService();

    const created = await service.create('user-1', {
      name: 'Mine',
      transport: 'stdio',
      command: 'my-mcp',
      args: ['--template', '${user}'],
    });

    expect(created.args).toEqual(['--template', '${user}']);
  });

  it('refuses a hand-added server whose argument names its own variable left empty', async () => {
    const { service } = buildService();

    await expect(
      service.create('user-1', {
        name: 'Mine',
        transport: 'stdio',
        command: 'my-mcp',
        args: ['--root', '${ROOT}'],
        env: [{ key: 'ROOT', secret: false, value: '' }],
      }),
    ).rejects.toThrow('Fill in ROOT under Environment variables.');
  });

  it('refuses an edit that empties the folder of a Filesystem server from the catalog', async () => {
    const { service, onConfigChanged, update } = buildService({
      id: 'cfg-1',
      userId: 'user-1',
      name: 'Filesystem',
      slug: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: filesystem.args,
      env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: '/srv/files' }],
      source: 'catalog',
      catalogSlug: 'filesystem-mcp',
    });

    await expect(
      service.update('user-1', 'cfg-1', {
        env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: '' }],
      }),
    ).rejects.toThrow(ASK);
    expect(update).not.toHaveBeenCalled();
    expect(onConfigChanged).not.toHaveBeenCalled();
  });

  it('does not look at the arguments of an http server', async () => {
    const { service } = buildService();

    await expect(
      service.create('user-1', {
        name: 'Remote',
        transport: 'http',
        url: 'https://example.test/mcp',
        args: ['${ANYTHING}'],
        catalogSlug: 'context7',
      }),
    ).resolves.toBeDefined();
  });
});
