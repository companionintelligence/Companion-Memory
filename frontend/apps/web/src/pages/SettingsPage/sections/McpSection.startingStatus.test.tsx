import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const github = {
  id: 'config-1',
  name: 'GitHub',
  slug: 'github',
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-github@2025.4.8'],
  enabled: true,
  source: 'catalog' as const,
  catalogSlug: 'github',
  discoveredTools: [],
  toolApprovals: [],
};

/** Answers each read of the server list with the next status, then keeps the last one. */
function mockServerList(statuses: Array<'disconnected' | 'connecting' | 'connected' | 'error'>) {
  let reads = 0;

  h.fetchJson.mockImplementation((url: string) => {
    if (url === '/api/mcp/servers') {
      const status = statuses[Math.min(reads, statuses.length - 1)];
      reads += 1;

      return Promise.resolve([{ ...github, connectionStatus: status }]);
    }

    if (url === '/api/mcp/catalog') {
      return Promise.resolve({ normal: [], highRisk: [] });
    }

    return Promise.resolve(undefined);
  });
}

function listReads(): number {
  return h.fetchJson.mock.calls.filter(([url]) => url === '/api/mcp/servers').length;
}

describe('McpSection while a server is starting', () => {
  beforeEach(() => {
    h.fetchJson.mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows Connected once a slow first start finishes, without a reload', async () => {
    mockServerList(['connecting', 'connecting', 'connected']);

    render(<McpSection />);
    expect(await screen.findByText('Connecting…')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText('Connecting…')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText('Connected')).toBeInTheDocument();

    const reads = listReads();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(listReads()).toBe(reads);
  });

  it('does not read the list again when every server has settled', async () => {
    mockServerList(['error']);

    render(<McpSection />);
    expect(await screen.findByText('Error')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(listReads()).toBe(1);
  });
});
