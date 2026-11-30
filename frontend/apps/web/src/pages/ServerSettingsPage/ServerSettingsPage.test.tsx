import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ServerSettingsPage } from './ServerSettingsPage';

const navigate = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();

  return { ...actual, useNavigate: () => navigate };
});

const h = vi.hoisted(() => ({
  apiBaseUrl: '',
  ios: false,
  persistApiBaseUrl: vi.fn(),
  completeMemoryPasswordConnect: vi.fn(async () => true),
}));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  getApiBaseUrl: () => h.apiBaseUrl,
  isIosPlatform: () => h.ios,
  persistApiBaseUrl: h.persistApiBaseUrl,
}));

vi.mock('@/hooks', () => ({
  useAuth: () => [
    { authenticated: false, initializing: false },
    { completeMemoryPasswordConnect: h.completeMemoryPasswordConnect },
  ],
}));

beforeEach(() => {
  h.apiBaseUrl = '';
  h.ios = false;
  h.persistApiBaseUrl.mockReset();
  h.completeMemoryPasswordConnect.mockReset();
  h.completeMemoryPasswordConnect.mockResolvedValue(true);
  navigate.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

describe('ServerSettingsPage', () => {
  it('defaults the Companion URL to production hub.ci.computer', () => {
    render(<ServerSettingsPage />);

    expect(screen.getByLabelText('Companion URL')).toHaveValue('https://hub.ci.computer');
    expect(screen.queryByText(/portal/i)).not.toBeInTheDocument();
  });

  it('names Safari on iOS and stays browser-neutral everywhere else', () => {
    const { unmount } = render(<ServerSettingsPage />);

    expect(screen.getByText(/Your browser signs in here\./)).toBeInTheDocument();
    expect(screen.queryByText(/Safari/)).not.toBeInTheDocument();
    unmount();

    h.ios = true;
    render(<ServerSettingsPage />);

    expect(screen.getByText(/Safari signs in here\./)).toBeInTheDocument();
  });

  it('saves the Companion URL and returns to Log in', () => {
    render(<ServerSettingsPage />);

    fireEvent.change(screen.getByLabelText('Companion URL'), {
      target: { value: 'https://hub.companionintelligence.com' },
    });
    fireEvent.submit(screen.getByRole('button', { name: /^save url$/i }).closest('form')!);

    expect(localStorage.getItem('ci.deviceConnect.portalUrl.v2')).toBe(
      'https://hub.companionintelligence.com',
    );
    expect(navigate).toHaveBeenCalledWith('/device-connect');
    expect(h.persistApiBaseUrl).not.toHaveBeenCalled();
  });

  // What a sign-in at hub.ci.computer leaves while its Memory list is on screen: the sign-in held
  // for the pick (with the callback that carries its code), and an older Portal's tokens.
  function signInAtProduction(): void {
    const pending = JSON.stringify({
      verifier: 'v'.repeat(43),
      state: 'state-1',
      portal: 'https://hub.ci.computer',
      startedAt: Date.now(),
    });
    const callback = 'companion://auth/callback?code=auth-code-1&state=state-1';
    const tokens = JSON.stringify({ token: 'oidc-at', idToken: 'id', cookie: null, kind: 'oauth' });

    for (const storage of [localStorage, sessionStorage]) {
      storage.setItem('ci-memory.oidc.pending', pending);
      storage.setItem('ci-memory.oidc.callback', callback);
      storage.setItem('ci.deviceConnect.portalAuth', tokens);
    }
  }

  const signInKeys = ['ci-memory.oidc.pending', 'ci-memory.oidc.callback', 'ci.deviceConnect.portalAuth'];

  it('forgets the sign-in at the old Companion server when the URL changes', () => {
    signInAtProduction();
    render(<ServerSettingsPage />);

    fireEvent.change(screen.getByLabelText('Companion URL'), {
      target: { value: 'https://hub.companionintelligence.com' },
    });
    fireEvent.submit(screen.getByRole('button', { name: /^save url$/i }).closest('form')!);

    // Left in place, Log in found the hub.ci.computer sign-in again and listed its Memory Servers.
    for (const key of signInKeys) {
      expect(localStorage.getItem(key)).toBeNull();
      expect(sessionStorage.getItem(key)).toBeNull();
    }

    expect(navigate).toHaveBeenCalledWith('/device-connect');
  });

  it('keeps the sign-in when Save URL leaves the Companion server as it was', () => {
    signInAtProduction();
    render(<ServerSettingsPage />);

    fireEvent.change(screen.getByLabelText('Companion URL'), {
      target: { value: 'https://hub.ci.computer/' },
    });
    fireEvent.submit(screen.getByRole('button', { name: /^save url$/i }).closest('form')!);

    for (const key of signInKeys) {
      expect(localStorage.getItem(key)).not.toBeNull();
    }

    expect(navigate).toHaveBeenCalledWith('/device-connect');
  });

  it('does not offer a Memory URL field that pretends to connect the phone', () => {
    render(<ServerSettingsPage />);

    expect(screen.getByTestId('memory-origin-hint')).toHaveTextContent(/not paired yet/i);
    expect(screen.queryByLabelText('Memory Server URL')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /test & connect/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /scan qr code/i })).not.toBeInTheDocument();
  });

  it('hides offline email unlock until this phone already has a paired Memory origin', () => {
    render(<ServerSettingsPage />);

    expect(screen.queryByTestId('local-unlock-submit')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('you@example.com')).not.toBeInTheDocument();
  });

  it('unlocks an already-paired Memory with email and password, without Portal login', async () => {
    h.apiBaseUrl = 'https://memory.example.com';

    render(<ServerSettingsPage />);

    expect(screen.getByTestId('memory-origin-hint')).toHaveTextContent('https://memory.example.com');
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'a@b.com' } });
    fireEvent.change(screen.getByPlaceholderText('Password'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByTestId('local-unlock-submit'));

    await waitFor(() => {
      expect(h.completeMemoryPasswordConnect).toHaveBeenCalledWith(
        'a@b.com',
        'secret',
        'https://memory.example.com',
      );
    });
    expect(navigate).toHaveBeenCalledWith('/', { replace: true });
  });

  it('does not treat a leftover docker origin as a paired Memory', () => {
    h.apiBaseUrl = 'http://localhost:64669';

    render(<ServerSettingsPage />);

    expect(screen.queryByTestId('local-unlock-submit')).not.toBeInTheDocument();
    expect(screen.getByTestId('memory-origin-hint')).toHaveTextContent(/not paired yet/i);
  });
});
