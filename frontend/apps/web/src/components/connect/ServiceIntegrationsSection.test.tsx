import { GlobalUID } from '@ci/common';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The providers the server lists, per test. Empty unless a test is about them. */
const h = vi.hoisted(() => ({
  providers: [] as Array<Record<string, unknown>>,
  connections: [] as Array<Record<string, unknown>>,
}));

vi.mock('@apollo/client/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@apollo/client/react')>();

  return {
    ...actual,
    useQuery: () => ({
      data: {
        connections: {
          edges: h.connections.map((node) => ({ node })),
        },
        providers: {
          edges: h.providers.map((node) => ({ node })),
        },
        oAuthCallbackUrl: 'http://localhost/oauth/callback',
      },
    }),
  };
});

vi.mock('./useBlueBubblesStatus', () => ({
  useBlueBubblesStatus: () => ({ enabled: false, lastActivityAt: null }),
}));

import { ServiceIntegrationsSection } from './ServiceIntegrationsSection';

beforeEach(() => {
  h.providers = [];
  h.connections = [
    {
      id: 'conn-google-1',
      name: 'Google',
      active: true,
      needsReauth: false,
      providerId: '0198779b-182c-716e-9275-b81d99a47fdb',
      syncState: null,
    },
  ];
});

describe('ServiceIntegrationsSection', () => {
  it('keeps a connected Google card clickable so another account can be added', () => {
    render(
      <MemoryRouter>
        <ServiceIntegrationsSection />
      </MemoryRouter>,
    );

    const google = screen.getByRole('button', { name: /Google/i });
    expect(google).toHaveTextContent(/Connected/i);
    expect(google).not.toBeDisabled();
    expect(google).toHaveAccessibleName(/Add another account/);
  });

  it('offers BlueBubbles as its own clickable card, not one of the OAuth providers', () => {
    render(
      <MemoryRouter>
        <ServiceIntegrationsSection />
      </MemoryRouter>,
    );

    const blueBubbles = screen.getByRole('button', { name: /BlueBubbles/i });
    expect(blueBubbles).not.toBeDisabled();
    expect(blueBubbles).not.toHaveTextContent(/Coming soon/i);
  });

  // Connecting it needs a BlueBubbles server already reachable from this
  // appliance — not a one-click sign-in — so it has no place in the
  // first-run gallery the onboarding variant renders.
  it('does not offer BlueBubbles during onboarding', () => {
    render(
      <MemoryRouter>
        <ServiceIntegrationsSection variant="onboarding" onProviderSelect={() => {}} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: /BlueBubbles/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Instagram/i })).toBeDisabled();
  });
});

/**
 * `providers.localOnly` means two different things, and only one of them is a
 * reason to put an OAuth Setup dialog in front of someone.
 *
 * For an `oauth2` provider the server FORCES it true while this appliance has no
 * CI Portal credentials, which is what sends the person to register their own
 * OAuth app. Signal is seeded `local_only = true` for a different reason: it
 * talks to a signal-cli REST API on the appliance's own network, so there is no
 * cloud proxy to use — and it authenticates with an API key, which the provider
 * page asks for. Tapping it opened "Signal — OAuth Setup" with a callback URL and
 * a Settings → OAuth credentials step for a service that has no OAuth at all.
 */
describe('ServiceIntegrationsSection provider cards', () => {
  const SIGNAL_ID = '019e3d77-c6e3-8f14-da06-2b5f7c0e1d19';
  const GOOGLE_ID = '0198779b-182c-716e-9275-b81d99a47fdb';

  function provider(rawId: string, name: string, authType: string) {
    return {
      id: GlobalUID.encode('provider', rawId),
      name,
      localOnly: true,
      authType,
      providerKeys: null,
      appSetupUrl: 'https://example.com/setup',
      scopes: null,
    };
  }

  function renderCards() {
    return render(
      <MemoryRouter initialEntries={['/sources/connect']}>
        <Routes>
          <Route path="/sources/connect" element={<ServiceIntegrationsSection />} />
          <Route path="/providers/:id" element={<div>provider page</div>} />
          <Route path="/settings/bluebubbles" element={<div>BlueBubbles settings</div>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('lists the actual live sync options separately from archive-only history', () => {
    renderCards();
    const google = screen.getByRole('button', { name: /Google/i });
    expect(google).toHaveTextContent(
      /Gmail.*Contacts.*Drive.*YouTube likes.*playlists.*subscriptions.*channel activity/i,
    );
    expect(google).not.toHaveTextContent(/Photos|history/i);
    expect(screen.getByRole('button', { name: /Microsoft/i })).not.toHaveTextContent(/Contacts/);
    expect(screen.getByRole('button', { name: /^Meta/ })).toHaveTextContent(/Facebook posts.*Photos.*Videos/);
    const spotify = screen.getByRole('button', { name: /Spotify/ });
    expect(spotify).toHaveTextContent(
      /Recently played.*Playlists.*tracks.*shows.*episodes.*audiobooks.*artists/i,
    );
    expect(spotify).not.toHaveTextContent(/Listening history/);
    const github = screen.getByRole('button', { name: /GitHub/ });
    expect(github).toHaveTextContent(/activity events/);
    expect(github).not.toHaveTextContent(/Repositories|Commits|Issues/);
  });

  it('searches by service and data type, keeps upcoming services separate, and clears an empty result', () => {
    renderCards();
    const search = screen.getByRole('searchbox', { name: 'Search services' });
    const filter = (value: string) => fireEvent.change(search, { target: { value } });

    filter('email');
    expect(screen.getByRole('button', { name: /Google/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Microsoft/ })).toBeEnabled();

    filter('  PLayLists  youTube ');
    expect(screen.getByRole('button', { name: /Google/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Spotify/ })).not.toBeInTheDocument();

    filter('instagram');
    expect(screen.getByText(/Coming soon/).closest('details')).toHaveAttribute('open');
    expect(screen.getByText('Instagram')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Instagram/ })).not.toBeInTheDocument();

    filter('no-such-service');
    expect(screen.getByRole('status')).toHaveTextContent('No services match');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search).toHaveFocus();
    expect(screen.getByRole('button', { name: /Spotify/ })).toBeEnabled();
    expect(screen.getByText(/Coming soon/).closest('details')).not.toHaveAttribute('open');
  });

  it('keeps iMessage discoverable through the BlueBubbles settings route', () => {
    renderCards();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'iMessage' } });
    fireEvent.click(screen.getByRole('button', { name: /BlueBubbles/i }));
    expect(screen.getByText('BlueBubbles settings')).toBeInTheDocument();
  });

  it('counts usable accounts only and never infers a sync from account edits', () => {
    const google = h.connections[0];
    h.connections = [
      { ...google, updatedAt: '2026-04-14T12:00:00Z', syncState: { lastSyncedAt: 'invalid' } },
      { ...google, needsReauth: true, syncState: { lastSyncedAt: '2026-04-15T12:00:00Z' } },
      { ...google, active: false, syncState: { lastSyncedAt: '2026-04-16T12:00:00Z' } },
    ];
    renderCards();
    const service = screen.getByRole('button', { name: /Google/ });
    expect(service).toHaveTextContent('Connected');
    expect(service).not.toHaveTextContent(/synced|fetched|[23] connected/i);
  });

  it('compares sync timestamps across time zones and provider ID formats', () => {
    const google = h.connections[0];
    const latest = '2026-04-26T07:00:00-07:00';
    h.connections = [
      { ...google, providerId: GlobalUID.encode('provider', GOOGLE_ID), syncState: { lastSyncedAt: latest } },
      { ...google, syncState: { lastSyncedAt: '2026-04-26T12:30:00Z' } },
    ];
    renderCards();
    const service = screen.getByRole('button', { name: /Google/ });
    expect(service).toHaveTextContent(/2 connected/);
    expect(service.querySelector('time')).toHaveAttribute('datetime', latest);
  });

  it('sends onboarding selections to the host callback', () => {
    const onSelect = vi.fn();
    render(
      <MemoryRouter>
        <ServiceIntegrationsSection variant="onboarding" onProviderSelect={onSelect} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Google/i }));
    expect(onSelect).toHaveBeenCalledWith(GOOGLE_ID);
  });

  it('flags a missing Spotify app and shows the actual callback and setup route', () => {
    h.providers = [
      {
        ...provider('019cbaf2-d789-7723-aada-7e3d709663f5', 'Spotify', 'oauth2'),
        scopes: ['user-library-read'],
      },
    ];
    renderCards();
    const card = screen.getByRole('button', { name: /Spotify/ });
    expect(card).toHaveTextContent('OAuth app required');
    fireEvent.click(card);
    expect(screen.getByRole('dialog')).toHaveTextContent('http://localhost/oauth/callback');
    expect(screen.getByRole('dialog')).toHaveTextContent('user-library-read');
    expect(screen.getByRole('link', { name: /OAuth credentials/ })).toHaveAttribute(
      'href',
      '/settings/oauth',
    );
  });

  it('sends an api_key provider to its own page, not to OAuth app setup', () => {
    h.providers = [provider(SIGNAL_ID, 'Signal', 'api_key')];
    renderCards();

    fireEvent.click(screen.getByRole('button', { name: /Signal/i }));

    expect(screen.getByText('provider page')).toBeInTheDocument();
    expect(screen.queryByText(/OAuth Setup/)).not.toBeInTheDocument();
  });

  it('still asks an oauth2 provider with no keys for its own OAuth app', () => {
    h.providers = [provider(GOOGLE_ID, 'Google', 'oauth2')];
    renderCards();

    fireEvent.click(screen.getByRole('button', { name: /Google/i }));

    expect(screen.getByText(/Google — OAuth Setup/)).toBeInTheDocument();
    expect(screen.queryByText('provider page')).not.toBeInTheDocument();
  });

  it('lets an oauth2 provider that has keys through to its page', () => {
    h.providers = [{ ...provider(GOOGLE_ID, 'Google', 'oauth2'), providerKeys: { id: 'key-1' } }];
    renderCards();

    fireEvent.click(screen.getByRole('button', { name: /Google/i }));

    expect(screen.getByText('provider page')).toBeInTheDocument();
  });
});

it('identifies a paused provider without calling it connected', () => {
  render(
    <MemoryRouter>
      <ServiceIntegrationsSection paused={[{ providerId: '01a10dc2-7dc5-7d4c-b3ab-7d3caaf7ebd3' }]} />
    </MemoryRouter>,
  );
  const dropbox = screen.getByRole('button', { name: /Dropbox/ });
  expect(dropbox).toHaveTextContent('1 paused');
  expect(dropbox).not.toHaveTextContent('Connected');
  expect(dropbox).toHaveAccessibleName(/Add another account/);
});
