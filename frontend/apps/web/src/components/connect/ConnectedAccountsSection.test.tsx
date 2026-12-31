import { GlobalUID } from '@ci/common';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectedAccountsSection } from './ConnectedAccountsSection';

const mock = vi.hoisted(() => ({
  accounts: [] as Record<string, unknown>[],
  fetch: vi.fn(),
  refetch: vi.fn(),
  authenticated: true,
}));

vi.mock('@ci/common', async (original) => ({
  ...(await original<typeof import('@ci/common')>()),
  fetchJson: mock.fetch,
}));
vi.mock('@/hooks', () => ({ useAuth: () => [{ authenticated: mock.authenticated, authToken: null }] }));
vi.mock('@apollo/client/react', async (original) => ({
  ...(await original<typeof import('@apollo/client/react')>()),
  useQuery: () => ({
    data: {
      connections: {
        edges: mock.accounts.map((node) => ({ node })),
        pageInfo: { hasNextPage: false },
        totalCount: mock.accounts.length,
      },
    },
    refetch: mock.refetch,
  }),
}));

function account(id: string, label: string) {
  return {
    id: GlobalUID.encode('connection', id),
    name: 'Google',
    active: true,
    accountLabel: label,
    activeEndpoints: ['Gmail', 'Calendar'],
    provider: { id: GlobalUID.encode('provider', '0198779b-182c-716e-9275-b81d99a47fdb'), name: 'Google' },
  };
}

const stats = {
  connectionId: 'work',
  total: 1301,
  downloads: { files: 42, bytes: 2.5 * 1024 ** 3, failed: 3, stagedBytes: 1024 ** 2 },
  imports: { total: 9, completed: 4, partial: 2, failed: 1, cancelled: 1 },
  records: [
    { kind: 'communications', count: 1300 },
    { kind: 'events', count: 1 },
  ],
  lastSyncedAt: '2026-12-15T14:07:00Z',
  failedEndpoints: ['Calendar'],
  syncing: true,
};
function show() {
  return render(
    <MemoryRouter>
      <ConnectedAccountsSection />
    </MemoryRouter>,
  );
}

describe('account coverage', () => {
  beforeEach(() => {
    mock.authenticated = true;
    mock.accounts = [account('work', 'work@example.org'), account('home', 'home@example.org')];
    mock.refetch.mockReset().mockResolvedValue({});
    mock.fetch.mockReset().mockResolvedValue({
      accounts: [
        stats,
        { ...stats, connectionId: 'home', lastSyncedAt: null, total: 0, records: [], failedEndpoints: [] },
      ],
    });
  });

  it('keeps two accounts distinct and matches counts by id even if the order differs', async () => {
    show();
    const home = await screen.findByRole('button', { name: /Records for Google home@example.org, 0/ });
    expect(home.closest('li')).toHaveTextContent('Syncing');
    const work = screen.getByRole('button', { name: /Records for Google work@example.org, 1,301/ });
    expect(work.closest('li')).toHaveTextContent('Calendar failed');
    expect(screen.getByRole('link', { name: /Manage Google work@/ })).toHaveAttribute(
      'href',
      '/connections/work',
    );
    expect(mock.fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/connections/coverage',
      expect.objectContaining({ headers: {} }),
    );
    fireEvent.click(work);
    expect(work).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Separate imports').parentElement).toHaveTextContent(
      '4 completed, 2 partial, 1 failed, 1 cancelled, 1 in progress',
    );
    expect(screen.getByText(/42 downloaded/)).toHaveTextContent(
      '2.5 GiB · 1.0 MiB staged for active imports',
    );
    expect(screen.getByText(/3 downloads failed/)).toHaveTextContent('Remaining download size unknown');
    expect(screen.getByText('Messages').parentElement).toHaveTextContent('1,300');
    expect(screen.getByText('Events').parentElement).toHaveTextContent('1');
    expect(within(home.closest('li')!).queryByText('Messages')).toBeNull();
    fireEvent.click(home);
    expect(screen.getByText(/No records attributed/)).toBeInTheDocument();
    fireEvent.click(work);
    expect(screen.queryByText('Messages')).toBeNull();
  });

  it('explains deferred processing separately from a failed import or a completed sync', async () => {
    mock.accounts = [account('work', 'work@example.org')];
    mock.fetch.mockResolvedValueOnce({
      accounts: [{ ...stats, failedEndpoints: [], imports: null, deferred: 2 }],
    });
    show();
    const work = await screen.findByRole('button', { name: /Records for Google work@example.org, 1,301/ });
    expect(work.closest('li')).toHaveTextContent('Sync delayed');
    fireEvent.click(work);
    expect(screen.getByText(/2 fetched batches are waiting for processing/)).toHaveTextContent(
      'Memory retries automatically.',
    );
    expect(screen.queryByText(/Sync failed for/)).toBeNull();
    expect(screen.queryByText(/resume sync/i)).toBeNull();
  });

  it('flags an import failure on a syncing account without counting runs as records', async () => {
    mock.accounts = [account('work', 'work@example.org')];
    mock.fetch.mockResolvedValueOnce({
      accounts: [
        {
          ...stats,
          failedEndpoints: [],
          imports: { total: 4, completed: 3, partial: 0, failed: 1, cancelled: 0 },
        },
      ],
    });
    show();
    const row = (
      await screen.findByRole('button', { name: /Records for Google work@example.org, 1,301/ })
    ).closest('li')!;
    expect(row).toHaveTextContent('Syncing');
    expect(row).toHaveTextContent('1 failed import');
    expect(row).not.toHaveTextContent('Separate imports');
  });

  it('does not report zero for an unavailable API and refreshes both sources', async () => {
    mock.fetch.mockRejectedValueOnce(new Error('private connection error'));
    show();
    expect(await screen.findByText(/Record counts are unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/private connection/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Records for/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('button', { name: /Records for Google work@/ })).toBeInTheDocument();
    expect(mock.refetch).toHaveBeenCalledOnce();
  });

  it('shows a meaningful fallback, gives reauthentication priority and tolerates incomplete results', async () => {
    mock.accounts = [{ ...account('other', ''), externalId: 'opaque-identity-1234', needsReauth: true }];
    show();
    expect(await screen.findByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByText('Account ending in 1234')).toBeInTheDocument();
    expect(screen.queryByText(/opaque-identity/)).toBeNull();
    expect(screen.getByText('Sign-in ended')).toBeInTheDocument();
  });

  it('opens the sign-in page of the account whose sign-in ended, and only offers it there', async () => {
    const connect = vi.fn(
      async () => new Response('{"message":"The service is not set up"}', { status: 409 }),
    );
    vi.stubGlobal('fetch', connect);
    mock.accounts = [{ ...account('work', 'work@example.org'), needsReauth: true }, account('home', 'home@')];

    try {
      show();
      const buttons = await screen.findAllByRole('button', { name: /^Sign in again/ });
      expect(buttons).toHaveLength(1);
      expect(buttons[0]).toHaveAccessibleName('Sign in again to Google work@example.org');

      fireEvent.click(buttons[0]);
      await waitFor(() =>
        expect(connect).toHaveBeenCalledWith(
          expect.stringContaining('/api/connections/work/connect'),
          expect.anything(),
        ),
      );
      // It can be tried again after a refusal.
      await waitFor(() => expect(buttons[0]).toBeEnabled());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a late response from a previous account out of the next list', async () => {
    let resolve!: (value: unknown) => void;
    mock.fetch.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const view = show();
    await waitFor(() => expect(mock.fetch).toHaveBeenCalledOnce());
    mock.accounts = [account('home', 'home@example.org')];
    view.rerender(
      <MemoryRouter>
        <ConnectedAccountsSection />
      </MemoryRouter>,
    );
    const home = await screen.findByRole('button', { name: /Records for Google home@example.org, 0/ });
    resolve({ accounts: [{ ...stats, connectionId: 'home' }] });
    await waitFor(() => expect(home).toHaveTextContent('0'));
    expect(screen.queryByText('1,301')).toBeNull();
  });

  it('does no coverage work for a first run', () => {
    mock.accounts = [];
    show();
    expect(screen.queryByText('Connected accounts')).toBeNull();
    expect(mock.fetch).not.toHaveBeenCalled();
  });
});

describe('retained sync controls', () => {
  function showPaused(canResume: boolean) {
    mock.authenticated = true;
    mock.accounts = [];
    mock.fetch.mockReset().mockResolvedValue({ accounts: [{ ...stats, failedEndpoints: [], deferred: 1 }] });
    const controls = {
      paused: [
        {
          id: 'work',
          providerId: '01a10dc2-7dc5-7d4c-b3ab-7d3caaf7ebd3',
          providerName: 'Dropbox',
          name: 'Dropbox',
          accountLabel: 'saved@example.org',
          pausedAt: '2026-12-16T00:00:00Z',
          activeEndpoints: ['Files'],
          canResume,
        },
      ],
      pausable: [],
      unavailable: false,
      change: vi.fn().mockResolvedValue(undefined),
      refresh: vi.fn(),
    };
    render(
      <MemoryRouter>
        <ConnectedAccountsSection controls={controls} />
      </MemoryRouter>,
    );

    return controls;
  }

  it('shows counts even when every account is paused and requires an explicit confirmation to resume', async () => {
    const controls = showPaused(true);
    const records = await screen.findByRole('button', {
      name: 'Records for Dropbox saved@example.org, 1,301',
    });
    expect(records.closest('li')).toHaveTextContent('Paused');
    fireEvent.click(records);
    expect(screen.getByText(/1 fetched batch is waiting for processing/)).toHaveTextContent(
      'Processing will wait until you resume sync.',
    );
    expect(screen.queryByText(/Memory retries automatically/)).toBeNull();
    expect(screen.queryByRole('link', { name: /Manage Dropbox/ })).toBeNull();
    const resume = screen.getByRole('button', { name: 'Resume sync for Dropbox saved@example.org' });
    fireEvent.click(resume);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(controls.change).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Resume sync for Dropbox saved@example.org' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm resume' }));
    await waitFor(() => expect(controls.change).toHaveBeenCalledWith('work', false));
  });

  it('does not offer to resume an ineligible grant', async () => {
    const controls = showPaused(false);
    expect(await screen.findByText(/Check account authorization/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resume/ })).toBeNull();
    expect(controls.change).not.toHaveBeenCalled();
  });
});
