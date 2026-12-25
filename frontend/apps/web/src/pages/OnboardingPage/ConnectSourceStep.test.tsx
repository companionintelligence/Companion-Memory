import type { MockedResponse } from '@apollo/client/testing';
import { MockedProvider } from '@apollo/client/testing/react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { GET_PROVIDERS } from '@/queries';

import { ConnectSourceStep } from './ConnectSourceStep';
import { CHROME_EXTENSION_URL, FIREFOX_EXTENSION_URL } from './constants';

vi.mock('@/components/connect/ConnectedAccountsSection', () => ({
  ConnectedAccountsSection: () => <div data-testid="connected-accounts">Accounts</div>,
}));

vi.mock('@/components/connect/ServiceIntegrationsSection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/connect/ServiceIntegrationsSection')>()),
  ServiceIntegrationsSection: () => (
    <div data-testid="service-integrations">
      <button type="button">Google</button>
    </div>
  ),
}));

vi.mock('@/components/connect/ProviderConnectDialog', () => ({
  ProviderConnectDialog: () => null,
}));

/** The providers as the server lists them, with the OAuth services it cannot sign people in for. */
function providersAnswer(localOnly: string[]): MockedResponse {
  const services = [
    { name: 'Google', authType: 'oauth2' },
    { name: 'Microsoft', authType: 'oauth2' },
    { name: 'Spotify', authType: 'oauth2' },
    { name: 'Steam', authType: 'openid' },
    { name: 'Signal', authType: 'api_key' },
  ];

  return {
    request: { query: GET_PROVIDERS },
    result: {
      data: {
        providers: {
          __typename: 'ProviderConnection',
          edges: services.map(({ name, authType }) => ({
            __typename: 'ProviderEdge',
            cursor: name,
            node: {
              __typename: 'ProviderType',
              id: name,
              name,
              description: null,
              logoUrl: null,
              localOnly: localOnly.includes(name),
              appSetupUrl: null,
              authType,
              scopes: null,
              providerKeys: null,
            },
          })),
        },
      },
    },
  };
}

/** No CI Portal credentials, as in Memory Desktop: the server marks every OAuth service. */
const WITHOUT_PORTAL = providersAnswer(['Google', 'Microsoft', 'Spotify', 'Signal']);
/** Installed by a Hub: the shared sign-in works, except for Spotify, which has none. */
const WITH_PORTAL = providersAnswer(['Spotify', 'Signal']);

function renderStep(answer: MockedResponse = WITH_PORTAL, { importFollows = true } = {}) {
  return render(
    <MemoryRouter>
      <MockedProvider mocks={[answer]}>
        <ConnectSourceStep importFollows={importFollows} />
      </MockedProvider>
    </MemoryRouter>,
  );
}

describe('ConnectSourceStep', () => {
  it('shows Capture, then the browser extension, then service cards', () => {
    renderStep();

    const capture = screen.getByText(/Companion Capture/);
    const extension = screen.getByText(/browser extension/i);
    const servicesIntro = screen.getByText(/Connect an account you already use/);
    const services = screen.getByTestId('service-integrations');
    const macos = screen.getByRole('button', { name: /macOS/ });
    const chrome = screen.getByRole('button', { name: /Chrome/ });

    expect(capture.compareDocumentPosition(extension) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(extension.compareDocumentPosition(servicesIntro) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(servicesIntro.compareDocumentPosition(services) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(macos.compareDocumentPosition(chrome) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(chrome.compareDocumentPosition(services) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('opens the Firefox add-on listing instead of marking it coming soon', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderStep();

    const firefox = screen.getByRole('button', { name: /Firefox/ });
    expect(firefox).not.toBeDisabled();
    expect(firefox).not.toHaveTextContent(/coming soon/i);

    fireEvent.click(firefox);
    expect(open).toHaveBeenCalledWith(FIREFOX_EXTENSION_URL, '_blank', 'noopener,noreferrer');
    open.mockRestore();
  });

  it("opens the Chrome Web Store listing without anyone's account index attached", () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderStep();

    fireEvent.click(screen.getByRole('button', { name: /Chrome/ }));

    expect(open).toHaveBeenCalledWith(CHROME_EXTENSION_URL, '_blank', 'noopener,noreferrer');
    expect(CHROME_EXTENSION_URL).not.toMatch(/[?&](authuser|hl)=/);
    open.mockRestore();
  });

  it('keeps the iPhone & iPad card inert — the iOS app is a closed preview with nothing to download', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderStep();

    const iphone = screen.getByRole('button', { name: /iPhone & iPad/ });
    expect(iphone).toBeDisabled();
    expect(iphone).toHaveTextContent(/coming soon/i);

    fireEvent.click(iphone);
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('lists connected accounts above the service gallery', () => {
    renderStep();

    const accounts = screen.getByTestId('connected-accounts');
    const services = screen.getByTestId('service-integrations');
    expect(accounts.compareDocumentPosition(services) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps service cards clickable so another account can be added', () => {
    renderStep();
    expect(screen.getByRole('button', { name: 'Google' })).not.toBeDisabled();
  });
});

/**
 * Email and calendar come in by themselves only where the shared sign-in works,
 * which takes a Hub. Setup used to promise it to everyone.
 */
describe('what ConnectSourceStep promises', () => {
  const PROMISE = /automatically/;

  it('keeps the promise where a Hub installed Memory', async () => {
    renderStep(WITH_PORTAL);

    expect(await screen.findByText('Pull your email and calendar in automatically.')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Connect an account you already use. Email, calendar, photos, and social history come in automatically.',
      ),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/developer app/);
  });

  it('offers files first and names the developer app where every service needs one', async () => {
    renderStep(WITHOUT_PORTAL);
    expect(document.body).not.toHaveTextContent(PROMISE);

    expect(
      await screen.findByText('You can import email, calendar and photos as files in the next step.'),
    ).toBeInTheDocument();
    expect(screen.getByText(/Connect an account you already use/)).toHaveTextContent(
      'Where a card says “Needs your own developer app”, you first create an app with that service.',
    );
    expect(document.body).not.toHaveTextContent(PROMISE);
  });

  it('does not point to an import step that is switched off', async () => {
    renderStep(WITHOUT_PORTAL, { importFollows: false });

    await screen.findByText(/Needs your own developer app/);
    expect(document.body).not.toHaveTextContent(/next step/);
    expect(document.body).not.toHaveTextContent(PROMISE);
  });

  it.each([
    { state: 'is on its way', answer: { ...WITH_PORTAL, delay: Infinity } },
    {
      state: 'does not come',
      answer: { request: { query: GET_PROVIDERS }, error: new Error('The appliance did not answer') },
    },
  ])('promises nothing and warns of nothing while the answer $state', async ({ answer }) => {
    renderStep(answer);
    await waitFor(() =>
      expect(screen.getByText(/Connect an account you already use/).textContent).toBe(
        'Connect an account you already use.',
      ),
    );
    // Long enough for a failed answer to reach the page.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(document.body).not.toHaveTextContent(PROMISE);
    expect(document.body).not.toHaveTextContent(/developer app|next step/);
  });
});
