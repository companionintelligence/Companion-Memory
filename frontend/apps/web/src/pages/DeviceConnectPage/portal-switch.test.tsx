import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ServerSettingsPage } from '@/pages/ServerSettingsPage/ServerSettingsPage';

import { DeviceConnectPage } from './DeviceConnectPage';
import { type PortalSignIn } from './oidc';

/*
 * Switching the Companion URL under Advanced, end to end through the sign-in storage the two
 * pages share (./oidc and ./portal-client run for real; only the Portal's answers are faked).
 * The person signs in at hub.ci.computer, finds no Memory Servers there, and points the app at
 * the dev Portal. Log in has to reach that Portal next, not list hub.ci.computer again.
 */

const navigate = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();

  return { ...actual, useNavigate: () => navigate };
});

const h = vi.hoisted(() => ({
  listMemoryServersByCode: vi.fn(),
}));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  getApiBaseUrl: () => '',
  needsNativeCloudConnect: () => false,
  isIosPlatform: () => false,
  persistApiBaseUrl: vi.fn(),
  // The app was not launched by the callback: what resumes the sign-in is what it stored.
  getLaunchUrl: async () => null,
  closeBrowser: async () => {},
}));

vi.mock('@/components/ThemePicker', () => ({
  ThemeToggle: () => null,
}));

vi.mock('@/hooks', () => ({
  useAuth: () => [
    { authenticated: false, initializing: false, signInEnded: false },
    { completePortalMemoryConnect: vi.fn(), completeMemoryPasswordConnect: vi.fn() },
  ],
  useCurrentUser: () => ({ user: null, loading: false, error: null, refetch: vi.fn() }),
}));

vi.mock('./portal-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./portal-client')>()),
  listMemoryServersByCode: h.listMemoryServersByCode,
}));

const PRODUCTION = 'https://hub.ci.computer';
const DEV = 'https://hub.companionintelligence.com';

/** What signing in at hub.ci.computer leaves behind while its (empty) Memory list is shown. */
function signedInAtProduction(): void {
  const pending = JSON.stringify({
    verifier: 'v'.repeat(43),
    state: 'state-1',
    portal: PRODUCTION,
    startedAt: Date.now(),
  });

  localStorage.setItem('ci-memory.oidc.pending', pending);
  localStorage.setItem('ci-memory.oidc.callback', 'companion://auth/callback?code=auth-code-1&state=state-1');
}

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;

  navigate.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  h.listMemoryServersByCode.mockReset();
  h.listMemoryServersByCode.mockResolvedValue([]);
});

describe('changing the Companion URL under Advanced', () => {
  it('sends Log in to the new Companion server instead of listing the old one again', async () => {
    signedInAtProduction();

    // The picker for the hub.ci.computer sign-in, with nothing on that account.
    const picker = render(<DeviceConnectPage />);

    expect(await screen.findByText(/No Memory Servers on this account/)).toBeInTheDocument();
    expect(h.listMemoryServersByCode).toHaveBeenCalledTimes(1);
    expect((h.listMemoryServersByCode.mock.calls[0][0] as PortalSignIn).portal).toBe(PRODUCTION);
    picker.unmount();

    // Advanced: point the app at the dev Portal.
    const advanced = render(<ServerSettingsPage />);

    fireEvent.change(screen.getByLabelText('Companion URL'), { target: { value: DEV } });
    fireEvent.submit(screen.getByRole('button', { name: /^save url$/i }).closest('form')!);
    expect(navigate).toHaveBeenCalledWith('/device-connect');
    advanced.unmount();

    // Back on Log in. It used to pick the hub.ci.computer sign-in up again and show its empty list.
    render(<DeviceConnectPage />);

    expect(await screen.findByTestId('oidc-login-btn')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText(/No Memory Servers on this account/)).not.toBeInTheDocument(),
    );
    expect(h.listMemoryServersByCode).toHaveBeenCalledTimes(1);
  });
});
