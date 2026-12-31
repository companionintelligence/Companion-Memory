import { fetchJson } from '@ci/common';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RedirectKnownUser } from './RedirectKnownUser';

const h = vi.hoisted(() => ({ native: false }));

vi.mock('@/hooks', () => ({
  // As after a session check that found nobody signed in.
  useAuth: () => [{ expired: true, authToken: null, authenticated: false, initializing: false }, {}],
  useCurrentUser: () => ({ user: null, loading: false }),
}));

vi.mock('@/common/feature', () => ({ useFeatures: () => ({ loading: false }) }));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  isNativePlatform: () => h.native,
  fetchJson: vi.fn(),
}));

function open(refused: string | null) {
  vi.mocked(fetchJson).mockResolvedValue({ username: 'kid@example.com', accountId: null, refused });
  render(
    <MemoryRouter>
      <RedirectKnownUser>
        <div>login form</div>
      </RedirectKnownUser>
    </MemoryRouter>,
  );
}

describe('RedirectKnownUser on a Hub whose Memory nobody has claimed', () => {
  beforeEach(() => {
    h.native = false;
  });

  it('asks a member to let the owner in first, instead of offering a form that cannot work', async () => {
    open('hub_owner_first');

    expect(await screen.findByText('Ask the owner to open Memory first')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText('login form')).not.toBeInTheDocument();
  });

  it('says to update a Hub that does not say who its owner is', async () => {
    open('hub_role_unknown');

    expect(await screen.findByText('Update the Hub first')).toBeInTheDocument();
  });

  it.each([null, 'account_unproven'])('keeps the form for every other answer (%s)', async (refused) => {
    open(refused);

    expect(await screen.findByText('login form')).toBeInTheDocument();
  });
});
