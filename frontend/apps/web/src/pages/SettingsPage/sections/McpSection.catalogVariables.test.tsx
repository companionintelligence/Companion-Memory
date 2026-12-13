import { FetchJsonError } from '@ci/common';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { McpSection } from './McpSection';

const h = vi.hoisted(() => ({ fetchJson: vi.fn() }));

vi.mock('@/hooks', () => ({
  useAuth: () => [{ authToken: 'token' }, {}],
  useCurrentUser: () => ({ user: { id: 'user-1', isAdmin: true }, loading: false }),
}));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  fetchJson: h.fetchJson,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const HINT = "Absolute path of the folder this server may read and write, as Memory's server sees it.";

/** Filesystem as `GET /api/mcp/catalog` lists it: the folder is an argument filled from ALLOWED_PATH. */
const filesystem = {
  slug: 'filesystem-mcp',
  name: 'Filesystem',
  description: 'Read and write files under one allow-listed directory on this machine.',
  tags: ['files', 'local'],
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '${ALLOWED_PATH}'],
  env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', hint: HINT, required: true }],
};

const REFUSAL =
  "Fill in Allowed path (ALLOWED_PATH) under Environment variables. The server's arguments use ${ALLOWED_PATH}, so it can't start without it.";

function mockApi(onCreate: () => Promise<unknown>) {
  h.fetchJson.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/api/mcp/servers' && !init?.method) {
      return Promise.resolve([]);
    }

    if (url === '/api/mcp/catalog') {
      return Promise.resolve({ normal: [filesystem], highRisk: [] });
    }

    if (url === '/api/mcp/servers' && init?.method === 'POST') {
      return onCreate();
    }

    return Promise.resolve(undefined);
  });
}

async function openFilesystemFromCatalog() {
  render(<McpSection />);
  fireEvent.mouseDown(await screen.findByRole('tab', { name: 'Browse suggested MCPs' }), { button: 0 });
  fireEvent.click(await screen.findByRole('button', { name: 'Add' }));

  return screen.findByRole('dialog');
}

function sentCreateBody(): Record<string, unknown> {
  const call = h.fetchJson.mock.calls.find(
    ([url, init]) => url === '/api/mcp/servers' && (init as RequestInit | undefined)?.method === 'POST',
  );

  const init = call?.[1] as RequestInit | undefined;

  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe('McpSection: a catalog server that asks for a value', () => {
  beforeEach(() => {
    h.fetchJson.mockReset();
  });

  it('asks for Filesystem’s folder by name, with the catalog’s note on it', async () => {
    mockApi(() => Promise.resolve({ id: 'cfg-1', name: 'Filesystem' }));
    const dialog = await openFilesystemFromCatalog();

    const folder = within(dialog).getByLabelText('Allowed path');
    expect(within(dialog).getByText(HINT)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/in an argument is replaced with the value of the environment variable/),
    ).toBeInTheDocument();

    fireEvent.change(folder, { target: { value: '/srv/files' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await vi.waitFor(() => expect(sentCreateBody()).toBeDefined());

    // The placeholder stays in the arguments; the API fills it from the variable when it starts the server.
    expect(sentCreateBody()).toMatchObject({
      args: filesystem.args,
      env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: '/srv/files' }],
      catalogSlug: 'filesystem-mcp',
    });
  });

  it('shows the catalog’s note on the folder again when a saved Filesystem server is edited', async () => {
    const saved = {
      id: 'cfg-1',
      name: 'Filesystem',
      slug: 'filesystem',
      transport: 'stdio' as const,
      command: 'npx',
      args: filesystem.args,
      env: [{ key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, isSet: true, value: '/srv/wrong' }],
      enabled: true,
      source: 'catalog' as const,
      catalogSlug: 'filesystem-mcp',
      connectionStatus: 'error' as const,
      discoveredTools: [],
      toolApprovals: [],
    };

    h.fetchJson.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/mcp/servers' && !init?.method) {
        return Promise.resolve([saved]);
      }

      if (url === '/api/mcp/catalog') {
        return Promise.resolve({ normal: [filesystem], highRisk: [] });
      }

      return Promise.resolve(saved);
    });

    render(<McpSection />);
    await vi.waitFor(() => expect(h.fetchJson).toHaveBeenCalledWith('/api/mcp/catalog', expect.anything()));
    fireEvent.click(await screen.findByRole('button', { name: 'SETTINGS_MCP_EDIT_SERVER' }));

    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByLabelText('Allowed path')).toHaveValue('/srv/wrong');
    expect(within(dialog).getByText(HINT)).toBeInTheDocument();
  });

  it('tests a catalog draft as the catalog server it will be, so the API fills its folder', async () => {
    mockApi(() => Promise.resolve(undefined));
    const dialog = await openFilesystemFromCatalog();

    fireEvent.change(within(dialog).getByLabelText('Allowed path'), { target: { value: '/srv/files' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /test connection/i }));

    await vi.waitFor(() =>
      expect(h.fetchJson).toHaveBeenCalledWith(
        '/api/mcp/test-connection',
        expect.objectContaining({ method: 'POST' }),
      ),
    );

    const [, init] = h.fetchJson.mock.calls.find(([url]) => url === '/api/mcp/test-connection')!;

    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({
      args: filesystem.args,
      catalogSlug: 'filesystem-mcp',
    });
  });

  it('says nothing about ${NAME} on a hand-added server, whose arguments go to it as typed', async () => {
    mockApi(() => Promise.resolve(undefined));
    render(<McpSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'SETTINGS_MCP_CREATE' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText('Arguments (one per line)'), {
      target: { value: '${HOME}/notes' },
    });

    expect(within(dialog).queryByText(/in an argument is replaced/)).not.toBeInTheDocument();
  });

  it('keeps the dialog open with the API’s reason when the folder is left empty', async () => {
    mockApi(() => Promise.reject(new FetchJsonError(400, 'Bad Request', REFUSAL)));
    const dialog = await openFilesystemFromCatalog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));

    expect(await within(dialog).findByText(REFUSAL)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
