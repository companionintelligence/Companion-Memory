import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import TwinPage from './TwinPage';

const owner = 'test-owner';
const state = vi.hoisted(() => ({
  subject: 'test-owner',
  authToken: null as string | null,
  request: vi.fn(),
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => [
    { subject: state.subject, authToken: state.authToken, authenticated: true, expired: false },
  ],
}));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: null }) }));
vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  fetchJson: state.request,
  getApiBaseUrl: () => '',
}));

describe('Room twins on the signed-in Memory website', () => {
  beforeEach(() => {
    state.subject = owner;
    state.authToken = null;
    state.request.mockReset();
  });

  it('does not substitute a device credential for a web session', () => {
    render(<TwinPage />);
    expect(screen.getByText(/sign in to continue/)).toBeVisible();
    expect(state.request).not.toHaveBeenCalled();
  });

  it('uses the owner session and clears the result when sign-in ends', async () => {
    state.authToken = 'test-bearer';
    state.request
      .mockResolvedValueOnce({ accountId: owner, version: 1, canTwins: true, scanOrigin: null })
      .mockResolvedValueOnce({ items: [] });
    const view = render(<TwinPage />);
    expect(await screen.findByText('Saved twins (0)')).toBeVisible();
    const common = {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      skipApiKey: true,
    };
    expect(state.request).toHaveBeenNthCalledWith(
      1,
      '/api/v1/spatial/twin-session',
      expect.objectContaining({
        ...common,
        headers: { Authorization: 'Bearer test-bearer' },
      }),
    );
    expect(state.request).toHaveBeenNthCalledWith(
      2,
      '/api/v1/spatial/activities/twins',
      expect.objectContaining({
        ...common,
        headers: { Authorization: 'Bearer test-bearer', 'X-Spatial-Account': owner },
      }),
    );
    state.authToken = null;
    view.rerender(<TwinPage />);
    expect(screen.queryByText('Saved twins (0)')).toBeNull();
    expect(screen.getByText(/sign in to continue/)).toBeVisible();
  });
});
