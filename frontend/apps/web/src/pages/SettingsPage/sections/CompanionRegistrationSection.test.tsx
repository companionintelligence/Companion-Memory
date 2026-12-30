import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ADD_AGAIN_HINT,
  POST_QUANTUM_ONLY_HINT,
  CompanionRegistrationSection,
  type CompanionRegistrationStatus,
} from './CompanionRegistrationSection';

const h = vi.hoisted(() => ({
  fetchJson: vi.fn(),
  openLinkOutsideApp: vi.fn(async (_url: string) => {}),
  tauri: false,
  native: false,
}));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  fetchJson: h.fetchJson,
  openLinkOutsideApp: h.openLinkOutsideApp,
  isTauriPlatform: () => h.tauri,
  isNativePlatform: () => h.native,
}));

vi.mock('@/hooks', () => ({
  useAuth: () => [{ authToken: 'jwt-abc' }, {}],
}));

const DEVICE_ID = 'sh-0193f2a0-1111-7222-8333-944455556666';

const status = (over: Partial<CompanionRegistrationStatus> = {}): CompanionRegistrationStatus => ({
  available: true,
  unavailableReason: null,
  portalUrl: 'https://hub.ci.computer',
  allowedUrls: ['https://memory.example.com'],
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

const ADD = 'Add to my Companion account';
const addButton = () => screen.findByRole('button', { name: ADD });
const statusPath = () => `/api/portal-registration?origin=${encodeURIComponent(window.location.origin)}`;
const sentUrl = () => {
  const call = h.fetchJson.mock.calls.find(([u]) => u === '/api/portal-registration/start');

  return JSON.parse((call![1] as { body: string }).body).url as string;
};

beforeEach(() => {
  h.fetchJson.mockReset();
  h.openLinkOutsideApp.mockClear();
  h.tauri = false;
  h.native = false;
  window.history.replaceState(null, '', '/settings/companion-account');
});

describe('Settings > Companion account', () => {
  it('asks with its own address, shows what the server offers and sends it', async () => {
    answer(status());
    renderSection();

    const add = await addButton();
    expect(h.fetchJson).toHaveBeenCalledWith(statusPath(), expect.anything());
    expect(screen.getByText('https://memory.example.com')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    fireEvent.click(add);

    await waitFor(() =>
      expect(h.openLinkOutsideApp).toHaveBeenCalledWith('https://hub.ci.computer/self-hosted/add?state=s'),
    );
    const [, init] = h.fetchJson.mock.calls.find(([u]) => u === '/api/portal-registration/start') as [
      string,
      { method: string; headers: Record<string, string> },
    ];
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer jwt-abc');
    expect(sentUrl()).toBe('https://memory.example.com');
  });

  it.each([
    ['the one this page is at unless another is chosen', false],
    ['the other one when chosen', true],
  ])('offers both addresses and adds %s', async (_label, chooseOther) => {
    answer(status({ allowedUrls: [window.location.origin, 'https://memory.example.com'] }));
    renderSection();

    const add = await addButton();
    const here = screen.getByRole('radio', { name: window.location.origin });
    const other = screen.getByRole('radio', { name: 'https://memory.example.com' });
    expect(here).toBeChecked();
    expect(here).toHaveAccessibleDescription('The address you are using now');
    expect(other).toHaveAccessibleDescription('From APP_BASE_URL');

    if (chooseOther) {
      fireEvent.click(other);
      expect(other).toBeChecked();
    }

    fireEvent.click(add);

    await waitFor(() => expect(h.openLinkOutsideApp).toHaveBeenCalled());
    expect(sentUrl()).toBe(chooseOther ? 'https://memory.example.com' : window.location.origin);
  });

  it('offers nothing to add from an address that cannot be added', async () => {
    answer(status({ allowedUrls: [] }));
    renderSection();

    expect(await screen.findByText(/The address you are using cannot be added/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: ADD })).not.toBeInTheDocument();
  });

  it('does not name its own address from the phone app', async () => {
    h.native = true;
    answer(status({ allowedUrls: [] }));
    renderSection();

    expect(await screen.findByText(/open this page in a browser/)).toBeInTheDocument();
    expect(h.fetchJson).toHaveBeenCalledWith('/api/portal-registration', expect.anything());
  });

  it('can add again after the browser’s Back brings the page back as it was', async () => {
    answer(status());
    renderSection();

    const add = await addButton();
    fireEvent.click(add);
    await waitFor(() => expect(h.openLinkOutsideApp).toHaveBeenCalled());
    expect(add).toBeDisabled();

    fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }));

    await waitFor(() => expect(add).toBeEnabled());
  });

  it('says to finish in the browser when the desktop app opens it there', async () => {
    h.tauri = true;
    answer(status({ allowedUrls: ['http://127.0.0.1:8642'] }));
    renderSection();

    fireEvent.click(await addButton());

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

    fireEvent.click(await addButton());

    expect(await screen.findByText('Use a host name instead of an IP address.')).toBeInTheDocument();
    expect(h.openLinkOutsideApp).not.toHaveBeenCalled();
  });

  describe('a Memory the Portal still signs the older way for', () => {
    it('offers to add it again, at its own address', async () => {
      answer(
        status({
          allowedUrls: ['https://memory.example.com'],
          registrations: [{ ...REGISTERED, url: 'https://memory.example.com', tokenAlgsCurrent: false }],
        }),
      );
      renderSection();

      const again = await screen.findByRole('button', { name: 'Add https://memory.example.com again' });

      expect(screen.getByText(new RegExp(ADD_AGAIN_HINT))).toBeInTheDocument();
      fireEvent.click(again);

      await waitFor(() =>
        expect(h.openLinkOutsideApp).toHaveBeenCalledWith('https://hub.ci.computer/self-hosted/add?state=s'),
      );
      expect(sentUrl()).toBe('https://memory.example.com');
    });

    it('says where to do it when this page is not at that address', async () => {
      answer(status({ registrations: [{ ...REGISTERED, tokenAlgsCurrent: false }] }));
      renderSection();

      expect(
        await screen.findByText(/Open this page at http:\/\/127\.0\.0\.1:8642 to do it\./),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /again/ })).not.toBeInTheDocument();
    });

    it('says when one takes only post-quantum sign-ins, and how to undo it', async () => {
      answer(status({ registrations: [{ ...REGISTERED, tokenAlgsCurrent: true, postQuantumOnly: true }] }));
      renderSection();

      expect(await screen.findByText(new RegExp(POST_QUANTUM_ONLY_HINT))).toBeInTheDocument();
    });

    it('says nothing for one that is current, or from a server that does not tell', async () => {
      for (const registration of [{ ...REGISTERED, tokenAlgsCurrent: true }, REGISTERED]) {
        answer(status({ allowedUrls: [REGISTERED.url], registrations: [registration] }));

        const { unmount } = renderSection();

        expect(await screen.findByText(REGISTERED.url, { selector: 'span' })).toBeInTheDocument();
        expect(screen.queryByText(new RegExp(ADD_AGAIN_HINT))).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /again/ })).not.toBeInTheDocument();
        unmount();
      }
    });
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

    await addButton();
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
    expect(screen.queryByRole('button', { name: ADD })).not.toBeInTheDocument();
    expect(screen.queryByText(/The address you are using cannot be added/)).not.toBeInTheDocument();
  });
});
