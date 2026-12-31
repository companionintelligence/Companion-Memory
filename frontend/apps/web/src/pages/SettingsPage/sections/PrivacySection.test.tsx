import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrivacySection } from './PrivacySection';

const h = vi.hoisted(() => ({
  fetchJson: vi.fn(),
  destinations: vi.fn(),
  headers: { Authorization: 'Bearer token' },
}));

vi.mock('@/hooks', () => ({
  useSessionAuth: () => ({ ready: true, headers: h.headers }),
}));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  fetchJson: (url: string, options: unknown) =>
    url === '/api/llm/destinations' ? h.destinations(url, options) : h.fetchJson(url, options),
}));

const path = (key: string, over = {}) => ({
  key,
  enabled: true,
  effective: true,
  locked: false,
  lockedReason: null,
  ...over,
});

const settings = (canEdit: boolean, over: Record<string, object> = {}) => ({
  canEdit,
  paths: ['crash_reports', 'place_lookups', 'link_previews', 'portal_oauth'].map((k) => path(k, over[k])),
});

function renderPrivacy() {
  return render(
    <MemoryRouter>
      <PrivacySection />
    </MemoryRouter>,
  );
}

const routes = {
  chat: { origin: 'https://gateway.test', managed: true },
  embeddings: { source: 'pinned', origin: 'http://embed.test:8123', fallbackOrigin: null },
};

beforeEach(() => {
  h.fetchJson.mockReset().mockResolvedValue(settings(true));
  h.destinations.mockReset().mockResolvedValue(routes);
});

afterEach(() => localStorage.removeItem('memory.map.imagery.v1'));

describe('PrivacySection', () => {
  it('shows the active place lookup origin separately from imagery', async () => {
    h.fetchJson.mockResolvedValue({
      ...settings(true),
      geocoding: { provider: 'photon', origin: 'http://photon:2322' },
    });
    renderPrivacy();
    expect(await screen.findByText('http://photon:2322')).toBeInTheDocument();
    expect(screen.getByText(/Configured service · Photon/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('says what a place lookup sends, to whom, when, and what turning it off does', async () => {
    renderPrivacy();
    const hint = await screen.findByText(/To find place names/);

    expect(hint).toHaveTextContent(/exact positions from your records/);
    expect(hint).toHaveTextContent(/where your phone is or has been/);
    expect(hint).toHaveTextContent(
      /Lookups happen for things you add or import, and up to once a day for events and places where you stayed/,
    );
    expect(hint).toHaveTextContent(/Companion Intelligence.*outside map service/);
    expect(hint).toHaveTextContent(/When this is off, no new lookups are sent/);
  });

  it('hides paths and credentials and lets a non-admin select a browser-only XYZ service', async () => {
    h.fetchJson.mockResolvedValue({
      ...settings(false),
      geocoding: { provider: 'portal', origin: 'https://user:test@portal.test/path?secret' },
    });
    renderPrivacy();
    expect(await screen.findByText('Lookup destination unavailable')).toBeInTheDocument();
    expect(screen.queryByText(/portal.test|secret/)).not.toBeInTheDocument();
    const path = screen.getByLabelText('Tile service on this site');
    const apply = screen.getByRole('button', { name: 'Use this site' });
    fireEvent.change(path, { target: { value: '//example.com' } });
    expect(apply).toBeDisabled();
    fireEvent.change(path, { target: { value: '/tiles/world' } });
    fireEvent.click(apply);
    expect(localStorage.getItem('memory.map.imagery.v1')).toBe('/tiles/world');
    fireEvent.click(screen.getByRole('button', { name: 'Off' }));
    expect(localStorage.getItem('memory.map.imagery.v1')).toBeNull();
    expect(h.fetchJson).toHaveBeenCalledTimes(1);
  });

  it('shows both configured origins and links to control app access and export data', async () => {
    renderPrivacy();

    expect(await screen.findByText('https://gateway.test')).toBeInTheDocument();
    expect(h.destinations).toHaveBeenCalledWith(
      '/api/llm/destinations',
      expect.objectContaining({ headers: h.headers }),
    );
    expect(screen.getByText('http://embed.test:8123')).toBeInTheDocument();
    expect(screen.getByText(/Set by Hub or the host/)).toBeInTheDocument();
    expect(screen.getByText(/cloud provider/)).toBeInTheDocument();
    expect(screen.getByText(/read-only Memory key/)).toHaveTextContent(/Write access/);
    expect(screen.queryByText(/never leaves|Ollama fallback/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review or revoke keys' })).toHaveAttribute(
      'href',
      '/settings/api-keys',
    );
    expect(screen.getByRole('link', { name: 'Export your data' })).toHaveAttribute('href', '/settings/data');
    expect(screen.getByRole('link', { name: 'Model settings' })).toHaveAttribute('href', '/settings/model');
  });

  it('keeps the fallback separate from unresolved routing and rejects unsafe origins', async () => {
    h.destinations.mockResolvedValue({
      chat: { origin: 'https://user:test@gateway.test/private?token=x', managed: false },
      embeddings: { source: 'unresolved', origin: null, fallbackOrigin: 'http://ollama.test:11434' },
    });
    renderPrivacy();

    expect(await screen.findByText('http://ollama.test:11434')).toBeInTheDocument();
    expect(screen.getByText(/Ollama fallback/)).toBeInTheDocument();
    expect(screen.getAllByText('Destination unknown')).toHaveLength(2);
    expect(screen.queryByText(/token=x|gateway.test/)).not.toBeInTheDocument();
  });

  it('distinguishes a restricted address from an unknown route', async () => {
    h.destinations.mockResolvedValue({
      ...routes,
      embeddings: { ...routes.embeddings, origin: null, restricted: true },
    });
    renderPrivacy();

    expect(await screen.findByText(/Only an administrator signed in on the web/)).toBeInTheDocument();
    expect(screen.getByText(/separately from chat/)).toBeInTheDocument();
    expect(screen.queryByText('Destination unknown')).not.toBeInTheDocument();
  });

  it('handles a failed check independently from outbound controls and can retry', async () => {
    h.destinations.mockRejectedValueOnce(new Error('private endpoint'));
    renderPrivacy();

    expect(await screen.findByText(/Could not check model destinations/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Place lookups' })).toBeEnabled();
    expect(screen.queryByText(/private endpoint/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('https://gateway.test')).toBeInTheDocument();
    expect(screen.queryByText(/Could not check model destinations/)).not.toBeInTheDocument();
  });

  it('lists every outbound path', async () => {
    h.fetchJson.mockResolvedValue(settings(true));
    renderPrivacy();

    for (const name of ['Crash reports', 'Place lookups', 'Link previews', 'Sign-in through Portal']) {
      expect(await screen.findByRole('switch', { name })).toBeInTheDocument();
    }
  });

  it('says what link previews open, what those sites see and which links are not opened', async () => {
    renderPrivacy();

    const hint = await screen.findByText(/opens the links of saved items/);
    expect(hint).toHaveTextContent(/titles on Wikidata and Wikipedia/);
    expect(hint).toHaveTextContent(/Those sites see the link or title and the appliance's IP address/);
    expect(hint).toHaveTextContent(
      /Links to Google Maps, Google Search and Waze are not opened, apart from a few rare forms/,
    );
    // `UnfurlLoader` hands out no remote picture then, and a Spotify cover never has a copy.
    expect(hint).toHaveTextContent(
      /a picture that was never copied to the appliance, such as a Spotify cover, is not shown/,
    );
  });

  it('PUTs the new value when a switch is flipped', async () => {
    h.fetchJson.mockResolvedValueOnce(settings(true));
    h.fetchJson.mockResolvedValueOnce(
      settings(true, { link_previews: { enabled: false, effective: false } }),
    );
    renderPrivacy();

    await waitFor(() => expect(screen.getByRole('switch', { name: 'Link previews' })).toBeEnabled());
    fireEvent.click(screen.getByRole('switch', { name: 'Link previews' }));

    await waitFor(() =>
      expect(h.fetchJson).toHaveBeenLastCalledWith(
        '/api/privacy/outbound',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ key: 'link_previews', enabled: false }),
        }),
      ),
    );
  });

  it('disables the switches and says why for a non-admin', async () => {
    h.fetchJson.mockResolvedValue(settings(false));
    renderPrivacy();

    expect(await screen.findByText(/Only an administrator/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Crash reports' })).toBeDisabled();
  });

  it('shows the operator lock reason', async () => {
    h.fetchJson.mockResolvedValue(
      settings(true, {
        crash_reports: { effective: false, locked: true, lockedReason: 'Set by whoever runs the appliance.' },
      }),
    );
    renderPrivacy();

    expect(await screen.findByText('Set by whoever runs the appliance.')).toBeInTheDocument();
  });
});
