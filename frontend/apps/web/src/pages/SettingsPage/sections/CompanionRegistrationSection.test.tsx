import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CompanionRegistrationSection,
  type CompanionRegistrationStatus,
} from './CompanionRegistrationSection';

const h = vi.hoisted(() => ({
  fetchJson: vi.fn(),
  openLinkOutsideApp: vi.fn(async (_url: string) => {}),
  tauri: false,
  native: false,
  apiBase: '',
}));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  fetchJson: h.fetchJson,
  openLinkOutsideApp: h.openLinkOutsideApp,
  isTauriPlatform: () => h.tauri,
  isNativePlatform: () => h.native,
  getApiBaseUrl: () => h.apiBase,
}));

vi.mock('@/hooks', () => ({
  useAuth: () => [{ authToken: 'jwt-abc' }, {}],
}));

const DEVICE_ID = 'sh-0193f2a0-1111-7222-8333-944455556666';

const status = (over: Partial<CompanionRegistrationStatus> = {}): CompanionRegistrationStatus => ({
  available: true,
  unavailableReason: null,
  portalUrl: 'https://hub.ci.computer',
  defaultUrl: 'https://memory.example.com',
  companionAccountConnected: true,
  companionSignInAvailable: true,
  registrations: [],
  ...over,
});

const REGISTERED = {
  deviceId: DEVICE_ID,
  resource: `urn:ci:device:${DEVICE_ID}`,
  url: 'http://127.0.0.1:8642',
  scope: 'this-computer' as const,
  portalUrl: 'https://hub.ci.computer',
  createdAt: '2026-11-29T10:00:00.000Z',
};

function answer(current: CompanionRegistrationStatus) {
  h.fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/portal-registration/start') {
      return { redirectUrl: 'https://hub.ci.computer/self-hosted/add?state=s' };
    }

    return init?.method === 'DELETE' ? undefined : current;
  });
}

const renderSection = () =>
  render(
    <MemoryRouter>
      <CompanionRegistrationSection />
    </MemoryRouter>,
  );

const addressField = () => screen.findByLabelText('Address');

beforeEach(() => {
  h.fetchJson.mockReset();
  h.openLinkOutsideApp.mockClear();
  h.tauri = false;
  h.native = false;
  h.apiBase = '';
  window.history.replaceState(null, '', '/settings/companion-account');
});

describe('Settings > Companion account', () => {
  it('starts with the address the server names, and sends the person to the Portal with it', async () => {
    answer(status());
    renderSection();

    expect(await addressField()).toHaveValue('https://memory.example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Add to my Companion account' }));

    await waitFor(() =>
      expect(h.openLinkOutsideApp).toHaveBeenCalledWith('https://hub.ci.computer/self-hosted/add?state=s'),
    );
    const [url, init] = h.fetchJson.mock.calls.find(([u]) => u === '/api/portal-registration/start') as [
      string,
      { method: string; body: string; headers: Record<string, string> },
    ];
    expect(url).toBe('/api/portal-registration/start');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ url: 'https://memory.example.com' });
    expect(init.headers.Authorization).toBe('Bearer jwt-abc');
  });

  it('falls back to the address in use, and takes the one typed', async () => {
    answer(status({ defaultUrl: null }));
    renderSection();

    const field = await addressField();
    expect(field).toHaveValue(window.location.origin);

    fireEvent.change(field, { target: { value: 'https://box.tail1.ts.net' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to my Companion account' }));

    await waitFor(() => expect(h.openLinkOutsideApp).toHaveBeenCalled());
    const [, init] = h.fetchJson.mock.calls.find(([u]) => u === '/api/portal-registration/start') as [
      string,
      { body: string },
    ];
    expect(JSON.parse(init.body)).toEqual({ url: 'https://box.tail1.ts.net' });
  });

  it('can add again after the browser’s Back brings the page back as it was', async () => {
    answer(status());
    renderSection();

    await addressField();
    const add = screen.getByRole('button', { name: 'Add to my Companion account' });
    fireEvent.click(add);
    await waitFor(() => expect(h.openLinkOutsideApp).toHaveBeenCalled());
    expect(add).toBeDisabled();

    fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }));

    await waitFor(() => expect(add).toBeEnabled());
  });

  it('says to finish in the browser when the desktop app opens it there', async () => {
    h.tauri = true;
    answer(status({ defaultUrl: 'http://127.0.0.1:8642' }));
    renderSection();

    await addressField();
    fireEvent.click(screen.getByRole('button', { name: 'Add to my Companion account' }));

    expect(
      await screen.findByText('Finish adding it in your browser, then come back here.'),
    ).toBeInTheDocument();
    // Back in the app, it looks again.
    const before = h.fetchJson.mock.calls.length;
    fireEvent.focus(window);
    await waitFor(() => expect(h.fetchJson.mock.calls.length).toBeGreaterThan(before));
  });

  it('says why the Memory could not start the round trip', async () => {
    const { FetchJsonError } = await import('@ci/common');
    h.fetchJson.mockImplementation(async (url: string) => {
      if (url === '/api/portal-registration/start') {
        throw new FetchJsonError(400, 'Bad Request', 'Use a host name instead of an IP address.');
      }

      return status();
    });
    renderSection();

    await addressField();
    fireEvent.click(screen.getByRole('button', { name: 'Add to my Companion account' }));

    expect(await screen.findByText('Use a host name instead of an IP address.')).toBeInTheDocument();
    expect(h.openLinkOutsideApp).not.toHaveBeenCalled();
  });

  it('lists what was added and removes one, saying to remove it in the Portal too', async () => {
    answer(status({ registrations: [REGISTERED] }));
    renderSection();

    expect(await screen.findByText('http://127.0.0.1:8642')).toBeInTheDocument();
    expect(screen.getByText('This computer')).toBeInTheDocument();

    answer(status());
    fireEvent.click(screen.getByRole('button', { name: 'Remove http://127.0.0.1:8642' }));

    expect(await screen.findByText(/Remove it from your Companion account too/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://hub.ci.computer' })).toHaveAttribute(
      'href',
      'https://hub.ci.computer',
    );
    expect(h.fetchJson).toHaveBeenCalledWith(
      `/api/portal-registration?device_id=${DEVICE_ID}`,
      expect.objectContaining({ method: 'DELETE' }),
    );
    await waitFor(() => expect(screen.queryByText('This computer')).not.toBeInTheDocument());
  });

  it.each([
    ['added', 'Added to your Companion account.'],
    ['cancelled', 'Nothing was added.'],
    ['expired', 'or the link was already used'],
    ['failed', 'did not add this Memory'],
    ['something-else', 'did not add this Memory'],
  ])('reports ?registration=%s once', async (result, text) => {
    window.history.replaceState(null, '', `/settings/companion-account?registration=${result}`);
    answer(status());
    renderSection();

    expect(await screen.findByText(new RegExp(text))).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('asks for the Companion account to be connected here too', async () => {
    answer(status({ companionAccountConnected: false }));
    renderSection();

    expect(await screen.findByRole('link', { name: 'Account' })).toHaveAttribute('href', '/self');
  });

  it('says nothing about signing in once a Companion account is connected', async () => {
    answer(status({ companionSignInAvailable: false }));
    renderSection();

    await addressField();
    expect(screen.queryByText(/OIDC_ISSUER_URL/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Account' })).not.toBeInTheDocument();
  });

  it('warns when this Memory cannot connect a Companion sign-in', async () => {
    answer(status({ companionSignInAvailable: false, companionAccountConnected: false }));
    renderSection();

    expect(await screen.findByText(/OIDC_ISSUER_URL/)).toBeInTheDocument();
  });

  it.each([
    ['hub_managed', /already lists it/],
    ['portal_disabled', /turned off on this Memory/],
  ] as const)('offers nothing to add when %s', async (reason, text) => {
    answer(status({ available: false, unavailableReason: reason }));
    renderSection();

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByLabelText('Address')).not.toBeInTheDocument();
  });
});
