import { startDeviceAccessTokens, stopDeviceAccessTokens, type DeviceAccessTokenResult } from '@ci/common';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEVICE_APP_OUTDATED_COPY } from './DeviceAppOutdated';
import { ProtectedRoute } from './ProtectedRoute';
import { RedirectKnownUser } from './RedirectKnownUser';

vi.mock('@/common/feature', () => ({
  useFeatures: () => ({ loading: false }),
}));

const logout = vi.hoisted(() => vi.fn(async (): Promise<void> => {}));

vi.mock('@/hooks', () => ({
  // Signed in on a phone, with no profile: it cannot load without a credential.
  useAuth: () => [
    { expired: false, loading: false, authToken: null, authenticated: true, unreachable: false },
    { refresh: vi.fn(), logout },
  ],
  useCurrentUser: () => ({ user: null, loading: false, unreachable: false, refetch: vi.fn() }),
}));

const legacy = (outdated?: 'memory' | 'app'): DeviceAccessTokenResult => ({
  status: 'legacy',
  token: null,
  expiresAt: null,
  keyId: 'key-1',
  ownerStamp: null,
  ...(outdated ? { outdated } : {}),
});

function renderPage() {
  return render(
    <MemoryRouter>
      <ProtectedRoute>
        <p>the page</p>
      </ProtectedRoute>
    </MemoryRouter>,
  );
}

describe('a signed-in app that cannot be handed tokens', () => {
  afterEach(() => {
    stopDeviceAccessTokens();
    logout.mockClear();
    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  });

  it.each(['memory', 'app'] as const)(
    'says to update %s instead of the page or a sign-in',
    async (outdated) => {
      await act(async () => {
        await startDeviceAccessTokens(async () => legacy(outdated));
      });

      renderPage();

      expect(screen.getByTestId('device-app-outdated')).toHaveTextContent(
        DEVICE_APP_OUTDATED_COPY[outdated].title,
      );
      expect(screen.queryByText('the page')).not.toBeInTheDocument();
    },
  );

  it('says so on a cold launch too, instead of sending the signed-in person to sign in again', async () => {
    await act(async () => {
      await startDeviceAccessTokens(async () => legacy('memory'));
    });

    render(
      <MemoryRouter>
        <RedirectKnownUser>
          <p>the sign-in</p>
        </RedirectKnownUser>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('device-app-outdated')).toHaveTextContent(
      DEVICE_APP_OUTDATED_COPY.memory.title,
    );
    expect(screen.queryByText('the sign-in')).not.toBeInTheDocument();
  });

  it('offers to check again only when Memory is what needs updating', async () => {
    await act(async () => {
      await startDeviceAccessTokens(async () => legacy());
    });

    renderPage();

    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  // Updating that Memory may not be up to the person, and the card used to be the only screen the
  // app would show, launch after launch.
  it.each(['memory', 'app'] as const)(
    'lets a phone that needs %s updated sign out and pick another server',
    async (outdated) => {
      (window as unknown as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
      await act(async () => {
        await startDeviceAccessTokens(async () => legacy(outdated));
      });

      render(
        <MemoryRouter>
          <RedirectKnownUser>
            <p>the sign-in</p>
          </RedirectKnownUser>
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Use another Memory Server' }));

      expect(logout).toHaveBeenCalledTimes(1);
    },
  );

  it('calls it signing out on the desktop, which has no other Memory to pick', async () => {
    await act(async () => {
      await startDeviceAccessTokens(async () => legacy('memory'));
    });

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(logout).toHaveBeenCalledTimes(1);
  });

  it('says it is signing out while sign-out runs, and comes back if sign-out stops to ask', async () => {
    let settle: () => void = () => {};

    logout.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    await act(async () => {
      await startDeviceAccessTokens(async () => legacy('memory'));
    });

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(screen.getByTestId('device-app-outdated-sign-out')).toHaveTextContent('Signing out…');
    expect(screen.getByTestId('device-app-outdated-sign-out')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeDisabled();

    // The unsent-captures question was answered with Cancel: still signed in, on this card.
    await act(async () => {
      settle();
    });

    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
  });
});
