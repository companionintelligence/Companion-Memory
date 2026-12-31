import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { LoginPage } from './LoginPage';

vi.mock('@/hooks', () => ({
  useAuth: () => [{ error: null, loading: false, authToken: null, expired: true }, { login: vi.fn() }],
}));

vi.mock('@/pages/DeviceConnectPage/oidc', () => ({ hasPendingPortalOidc: () => false }));

const renderFrom = (from: string | undefined) =>
  render(
    <MemoryRouter initialEntries={[{ pathname: '/login', state: from ? { from } : undefined }]}>
      <LoginPage />
    </MemoryRouter>,
  );

describe('LoginPage after a Companion account callback', () => {
  it('says the Memory was added when the callback landed here signed out', () => {
    renderFrom('/settings/companion-account?registration=added');

    expect(screen.getByRole('status')).toHaveTextContent('This Memory was added to your Companion account.');
  });

  it.each(['cancelled', 'expired', 'failed'])('says it was not added for %s', (result) => {
    renderFrom(`/settings/companion-account?registration=${result}`);

    expect(screen.getByRole('status')).toHaveTextContent('This Memory was not added');
  });

  it.each([undefined, '/settings/companion-account', '/memory?registration=added'])(
    'says nothing coming from %s',
    (from) => {
      renderFrom(from);

      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    },
  );
});

describe('LoginPage after a sign-in Memory refused', () => {
  it("says the Hub's owner has to open Memory first", () => {
    render(
      <MemoryRouter initialEntries={['/login?error=hub_owner_first']}>
        <LoginPage />
      </MemoryRouter>,
    );

    expect(screen.getByText(/it has to be the Hub's owner or an administrator/)).toBeInTheDocument();
  });
});
