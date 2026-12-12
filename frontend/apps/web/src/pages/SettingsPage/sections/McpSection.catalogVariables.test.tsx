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
    expect(within(dialog).getByText(/in an argument is replaced with the value of the environment variable/)).toBeInTheDocument();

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

  it('keeps the dialog open with the API’s reason when the folder is left empty', async () => {
    mockApi(() => Promise.reject(new FetchJsonError(400, 'Bad Request', REFUSAL)));
    const dialog = await openFilesystemFromCatalog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));

    expect(await within(dialog).findByText(REFUSAL)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
