import { startDeviceAccessTokens, stopDeviceAccessTokens, type DeviceAccessTokenResult } from '@ci/common';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEVICE_APP_OUTDATED_COPY, MIN_CHECKING_MS } from './DeviceAppOutdated';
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

  // Against a Memory on the same computer the answer came back within a frame: the button never
  // visibly changed and the card stayed as it was. A second click within ten seconds asked nothing.
  it('keeps saying it is checking long enough to read, then says Memory is still too old', async () => {
    const source = vi.fn(async () => legacy('memory'));

    await act(async () => {
      await startDeviceAccessTokens(source);
    });

    renderPage();
    const clicked = performance.now();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

    // The answer is in once the promises settle. The label stays up regardless.
    await act(async () => {});
    expect(source).toHaveBeenLastCalledWith({ refresh: true });
    // Still focusable, so a keyboard user keeps their place, but a second press asks nothing.
    const button = screen.getByRole('button', { name: 'Checking…' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toBeEnabled();
    button.focus();
    fireEvent.click(button);
    expect(source).toHaveBeenCalledTimes(2);
    expect(button).toHaveFocus();

    expect(await screen.findByText(/^Still needs an update\. Checked at .+\.$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
    // Timers round to the millisecond, hence the slack.
    expect(performance.now() - clicked).toBeGreaterThanOrEqual(MIN_CHECKING_MS - 5);
  });

  it('asks Memory on every click', async () => {
    const source = vi.fn(async () => legacy('memory'));

    await act(async () => {
      await startDeviceAccessTokens(source);
    });

    renderPage();
    for (let click = 0; click < 2; click += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
      await screen.findByRole('button', { name: 'Check again' }, { timeout: MIN_CHECKING_MS * 3 });
    }

    // The launch's question, then one for each click.
    expect(source).toHaveBeenCalledTimes(3);
  });

  it('takes the card away once the updated Memory hands out a token', async () => {
    const source = vi
      .fn<() => Promise<DeviceAccessTokenResult>>()
      .mockResolvedValueOnce(legacy('memory'))
      .mockResolvedValue({
        ...legacy('memory'),
        status: 'ok',
        token: 'token-1',
        expiresAt: Date.now() + 300_000,
      });

    await act(async () => {
      await startDeviceAccessTokens(source);
    });

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));

    await waitFor(() => expect(screen.queryByTestId('device-app-outdated')).not.toBeInTheDocument());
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
