import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSyncControls } from './useSyncControls';

const mock = vi.hoisted(() => ({
  subject: 'owner',
  authenticated: true,
  fetch: vi.fn(),
  refetchQueries: vi.fn(),
}));

vi.mock('@ci/common', () => ({ fetchJson: mock.fetch }));
vi.mock('@/hooks', () => ({
  useAuth: () => [{ authenticated: mock.authenticated, subject: mock.subject, authToken: null }],
}));
vi.mock('@apollo/client/react', () => ({ useApolloClient: () => ({ refetchQueries: mock.refetchQueries }) }));

describe('useSyncControls', () => {
  beforeEach(() => {
    mock.authenticated = true;
    mock.subject = 'owner';
    mock.fetch.mockReset().mockResolvedValue({ paused: [], pausable: ['account'] });
    mock.refetchQueries.mockReset().mockResolvedValue([]);
  });

  it('only submits an explicit change and refreshes both lists after confirmation', async () => {
    const { result } = renderHook(() => useSyncControls());
    await waitFor(() => expect(result.current.pausable).toEqual(['account']));
    expect(mock.fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/connections/sync-controls',
      expect.objectContaining({ cache: 'no-store' }),
    );
    mock.fetch
      .mockResolvedValueOnce({ id: 'account', paused: true })
      .mockResolvedValueOnce({ paused: [{ id: 'account' }], pausable: [] });
    await act(async () => result.current.change('account', true));
    expect(mock.fetch).toHaveBeenNthCalledWith(
      2,
      '/api/connections/account/pause',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mock.refetchQueries).toHaveBeenCalledOnce();
    await waitFor(() => expect(result.current.paused).toEqual([{ id: 'account' }]));
    mock.fetch.mockResolvedValueOnce({ id: 'account', paused: false });
    await act(async () => result.current.change('account', false));
    expect(mock.fetch).toHaveBeenNthCalledWith(
      4,
      '/api/connections/account/resume',
      expect.objectContaining({ method: 'POST' }),
    );
    await waitFor(() => expect(result.current.paused).toEqual([]));
  });

  it('does not leak cached paused accounts across owners when a refresh fails', async () => {
    mock.fetch
      .mockResolvedValueOnce({ paused: [{ id: 'private' }], pausable: [] })
      .mockRejectedValueOnce(new Error('offline'));
    const { result, rerender } = renderHook(() => useSyncControls());
    await waitFor(() => expect(result.current.paused).toHaveLength(1));
    mock.subject = 'other';
    rerender();
    expect(result.current.paused).toEqual([]);
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.paused).toEqual([]);
  });
});
