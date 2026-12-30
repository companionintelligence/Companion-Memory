import { GlobalUID } from '@ci/common';
import { fireEvent, render, screen, within } from '@testing-library/react';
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

import { SERVICE_PROVIDERS, ServiceIntegrationsSection } from './ServiceIntegrationsSection';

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
    expect(card).toHaveTextContent('Needs your own developer app');
    expect(card).toHaveAccessibleName(/Set up your developer app/);
    fireEvent.click(card);
    expect(screen.getByRole('dialog')).toHaveTextContent('http://localhost/oauth/callback');
    expect(screen.getByRole('dialog')).toHaveTextContent('user-library-read');
    expect(screen.getByRole('link', { name: /OAuth credentials/ })).toHaveAttribute(
      'href',
      '/settings/oauth',
    );
  });

  it('tells someone setting up Slack to add its permissions as user token scopes', () => {
    h.providers = [
      { ...provider('019e3c66-b5d2-7f03-c9e5-1a4f6b9d0c08', 'Slack', 'oauth2'), scopes: ['im:history'] },
    ];
    renderCards();

    fireEvent.click(screen.getByRole('button', { name: /Slack/ }));

    const steps = screen.getByRole('dialog');
    expect(steps).toHaveTextContent('Under OAuth & Permissions, add these as User Token Scopes.');
    expect(steps).toHaveTextContent('im:history');
    expect(steps).not.toHaveTextContent('Enable these permissions if prompted.');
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

/**
 * First-run setup shows the same services as the Services page, and used to
 * leave out the one thing that page says about them: that this service connects
 * only through a developer app you create yourself. On an appliance without CI
 * Portal credentials, such as Memory Desktop, that is every OAuth service.
 */
describe('which services need your own developer app', () => {
  const OAUTH_IDS: Record<string, string> = {
    Microsoft: '0198779b-3c33-73da-84e5-82e0df145260',
    Google: '0198779b-182c-716e-9275-b81d99a47fdb',
    Meta: 'dbb8002f-12da-4cd9-b02b-37db7791a900',
    Spotify: '019cbaf2-d789-7723-aada-7e3d709663f5',
    GitHub: '019d7a32-e4b0-7f01-b5c2-8a1d3e6f9c04',
    Slack: '019e3c66-b5d2-7f03-c9e5-1a4f6b9d0c08',
    Reddit: '019e2b55-a4c1-7f02-b8d4-0c3e5a8f6b07',
    Dropbox: '01a10dc2-7dc5-7d4c-b3ab-7d3caaf7ebd3',
  };
  const ALL_OAUTH = Object.keys(OAUTH_IDS);

  /** The list as the server sends it. `localOnly` names the OAuth services it cannot sign people in for. */
  function serverList(localOnly: string[], keysSaved: string[] = []) {
    const row = { appSetupUrl: null, scopes: null, providerKeys: null };

    return [
      ...ALL_OAUTH.map((name) => ({
        ...row,
        id: GlobalUID.encode('provider', OAUTH_IDS[name]),
        name,
        authType: 'oauth2',
        localOnly: localOnly.includes(name),
        providerKeys: keysSaved.includes(name) ? { id: `key-${name}` } : null,
      })),
      {
        ...row,
        id: GlobalUID.encode('provider', '019d6470-f9e1-720f-a3ce-299842abaece'),
        name: 'Steam',
        authType: 'openid',
        localOnly: false,
      },
      {
        ...row,
        id: GlobalUID.encode('provider', '019e3d77-c6e3-8f14-da06-2b5f7c0e1d19'),
        name: 'Signal',
        authType: 'api_key',
        localOnly: true,
      },
    ];
  }

  function markedOn(variant: 'page' | 'onboarding') {
    const view = render(
      <MemoryRouter>
        <ServiceIntegrationsSection variant={variant} onProviderSelect={() => {}} />
      </MemoryRouter>,
    );
    const marked = SERVICE_PROVIDERS.map(({ name }) => name).filter((name) =>
      screen
        .queryByRole('button', { name: new RegExp(`^${name}\\b`) })
        ?.textContent?.includes('Needs your own developer app'),
    );

    view.unmount();

    return marked;
  }

  it.each([
    { where: 'without CI Portal credentials', list: serverList(ALL_OAUTH), marked: ALL_OAUTH },
    { where: 'where a Hub installed Memory', list: serverList(['Spotify']), marked: ['Spotify'] },
    {
      where: 'once the app for one of them is saved',
      list: serverList(ALL_OAUTH, ['Google']),
      marked: ALL_OAUTH.filter((name) => name !== 'Google'),
    },
    { where: 'before the list has arrived', list: [], marked: [] },
  ])('marks the same services in setup as on the Services page $where', ({ list, marked }) => {
    h.connections = [];
    h.providers = list;

    expect(markedOn('page')).toEqual(marked);
    expect(markedOn('onboarding')).toEqual(marked);
  });

  it('opens the steps from a marked setup card, and says that Settings comes after setup', () => {
    const onSelect = vi.fn();
    h.providers = serverList(ALL_OAUTH);
    render(
      <MemoryRouter>
        <ServiceIntegrationsSection variant="onboarding" onProviderSelect={onSelect} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Google/ }));

    // Settings stays closed until setup is finished, so "save it in Settings" cannot be done yet,
    // and a link to it would only lead back here.
    const steps = screen.getByRole('dialog');
    expect(steps).toHaveTextContent(/Once setup is done, save it with the client ID in Settings/);
    expect(steps).toHaveTextContent('Then open Sources → Services and select Google to connect.');
    expect(within(steps).queryByRole('link', { name: /OAuth credentials/ })).not.toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('does not mention setup in the steps on the Services page', () => {
    h.providers = serverList(ALL_OAUTH);
    render(
      <MemoryRouter>
        <ServiceIntegrationsSection />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Google/ }));

    const steps = screen.getByRole('dialog');
    expect(steps).toHaveTextContent(/Save it with the client ID in Settings/);
    expect(steps).not.toHaveTextContent(/setup is done/);
    expect(within(steps).getByRole('link', { name: /OAuth credentials/ })).toHaveAttribute(
      'href',
      '/settings/oauth',
    );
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
