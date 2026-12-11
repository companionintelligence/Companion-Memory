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

/** A local Filesystem server as `GET /api/mcp/servers` returns it: plain values come back, secrets do not. */
const server = {
  id: 'config-1',
  name: 'Filesystem',
  slug: 'filesystem',
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem'],
  env: [
    { key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, isSet: true, value: '/tmp' },
    { key: 'API_TOKEN', label: 'API token', secret: true, isSet: true, value: null },
  ],
  enabled: true,
  source: 'user_added' as const,
  connectionStatus: 'connected' as const,
  discoveredTools: [],
  toolApprovals: [],
};

function mockApi() {
  h.fetchJson.mockImplementation((url: string, init?: RequestInit) => {
    if (url === '/api/mcp/servers' && !init?.method) {
      return Promise.resolve([server]);
    }

    if (url === '/api/mcp/catalog') {
      return Promise.resolve({ normal: [], highRisk: [] });
    }

    return Promise.resolve(server);
  });
}

function sentBody(method: string): Record<string, unknown> {
  const call = h.fetchJson.mock.calls.find(
    ([, init]) => (init as RequestInit | undefined)?.method === method,
  );

  const init = call?.[1] as RequestInit | undefined;

  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe('McpSection add and edit dialog', () => {
  beforeEach(() => {
    h.fetchJson.mockReset();
    mockApi();
  });

  it('shows a stored plain environment value and saves it back unchanged', async () => {
    render(<McpSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'SETTINGS_MCP_EDIT_SERVER' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByDisplayValue('/tmp')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await vi.waitFor(() =>
      expect(h.fetchJson).toHaveBeenCalledWith('/api/mcp/servers/config-1', expect.anything()),
    );

    expect(sentBody('PATCH').env).toEqual([
      { key: 'ALLOWED_PATH', label: 'Allowed path', secret: false, value: '/tmp' },
      // A stored secret is never sent back: null keeps it.
      { key: 'API_TOKEN', label: 'API token', secret: true, value: null },
    ]);
  });

  it('clears the "URL is required" error once the URL is filled in', async () => {
    render(<McpSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'SETTINGS_MCP_CREATE' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Remote' } });
    // The new-server form starts on stdio; HTTP needs a URL.
    fireEvent.keyDown(within(dialog).getByRole('combobox', { name: 'Transport' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'HTTP' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));

    expect(await within(dialog).findByText('URL is required for an HTTP server.')).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText('URL'), { target: { value: 'http://localhost:9/mcp' } });

    expect(within(dialog).queryByText('URL is required for an HTTP server.')).not.toBeInTheDocument();
  });

  it('clears the error when the transport changes', async () => {
    render(<McpSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'SETTINGS_MCP_CREATE' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Local' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByText('Command is required for a stdio server.')).toBeInTheDocument();

    fireEvent.keyDown(within(dialog).getByRole('combobox', { name: 'Transport' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'HTTP' }));

    expect(within(dialog).queryByText('Command is required for a stdio server.')).not.toBeInTheDocument();
  });
});
