import { useQuery } from '@apollo/client/react';
import {
  refreshDeviceAccessToken,
  setApiBaseUrl,
  startDeviceAccessTokens,
  stopDeviceAccessTokens,
  type DeviceAccessTokenResult,
} from '@ci/common';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { graphQLFailure, httpFailure, transportFailure } from '@/test/apolloErrors';

import { MEMORY_ANSWER_DEADLINE_MS, forgetUser, rememberUser } from './rememberedUser';
import { useCurrentUser } from './useCurrentUser';

const h = vi.hoisted(() => ({ authToken: 'tok' as string | null }));

vi.mock('./useAuth', () => ({
  // `useCurrentUser` gates on `authenticated` (true for a web JWT session OR a native
  // API key); derive it from the token so both credentials are covered.
  useAuth: () => [
    {
      authToken: h.authToken,
      authenticated: Boolean(h.authToken),
      expired: false,
      loading: false,
      error: null,
    },
    {},
  ],
}));

vi.mock('@apollo/client/react', async (orig) => ({
  ...(await orig<typeof import('@apollo/client/react')>()),
  useQuery: vi.fn(),
}));

const mockedUseQuery = vi.mocked(useQuery);

beforeEach(() => {
  h.authToken = 'tok';
});

afterEach(() => {
  mockedUseQuery.mockReset();
  stopDeviceAccessTokens();
});

describe('useCurrentUser', () => {
  it('returns the current user from the query', () => {
    const me = { id: 'u1', name: 'John', email: 'j@example.com', onboarded: true };
    mockedUseQuery.mockReturnValue({
      data: { me },
      loading: false,
      error: undefined,
    } as unknown as ReturnType<typeof useQuery>);

    const { result } = renderHook(() => useCurrentUser());

    expect(result.current.user).toEqual(me);
    expect(result.current.loading).toBe(false);
  });

  it('skips the query when there is no auth token', () => {
    h.authToken = null;
    mockedUseQuery.mockReturnValue({
      data: undefined,
      loading: false,
      error: undefined,
    } as unknown as ReturnType<typeof useQuery>);

    const { result } = renderHook(() => useCurrentUser());

    const options = mockedUseQuery.mock.calls.at(-1)?.[1] as { skip: boolean };
    expect(options.skip).toBe(true);
    expect(result.current.user).toBeNull();
  });

  // A Memory from before tokens: the key is stored but nothing can be sent with it, and a Hub
  // answers a request without a credential with its sign-in page.
  it('skips the profile while the key cannot be traded for tokens, and asks once it can', async () => {
    const legacy: DeviceAccessTokenResult = {
      status: 'legacy',
      outdated: 'memory',
      token: null,
      expiresAt: null,
      keyId: 'key-1',
      ownerStamp: null,
    };
    const answers = [
      legacy,
      {
        ...legacy,
        status: 'ok' as const,
        outdated: undefined,
        token: 'tok-1',
        expiresAt: Date.now() + 600_000,
      },
    ];
    await startDeviceAccessTokens(async () => answers.shift() ?? legacy);
    mockedUseQuery.mockReturnValue({
      data: undefined,
      loading: false,
      error: undefined,
    } as unknown as ReturnType<typeof useQuery>);

    const { result } = renderHook(() => useCurrentUser());

    const before = mockedUseQuery.mock.calls.at(-1)?.[1] as { skip: boolean };
    expect(before.skip).toBe(true);
    expect(result.current.loading).toBe(false);

    // Memory was updated and "Check again" asked for a token.
    await act(async () => {
      await refreshDeviceAccessToken(null);
    });

    const after = mockedUseQuery.mock.calls.at(-1)?.[1] as { skip: boolean };
    expect(after.skip).toBe(false);
  });

  it('gives the profile query a deadline, so a Memory that never answers still ends in an error', () => {
    mockedUseQuery.mockReturnValue({
      data: undefined,
      loading: true,
      error: undefined,
    } as unknown as ReturnType<typeof useQuery>);

    renderHook(() => useCurrentUser());

    const options = mockedUseQuery.mock.calls.at(-1)?.[1] as { context: { timeoutMs: number } };
    expect(options.context.timeoutMs).toBe(MEMORY_ANSWER_DEADLINE_MS);
  });

  describe('when Memory does not answer for the profile', () => {
    it('reports unreachable after the deadline error', () => {
      mockedUseQuery.mockReturnValue({
        data: undefined,
        loading: false,
        error: Object.assign(new Error(`No answer within ${MEMORY_ANSWER_DEADLINE_MS} ms`), {
          name: 'TimeoutError',
        }),
        refetch: vi.fn(),
      } as unknown as ReturnType<typeof useQuery>);

      const { result } = renderHook(() => useCurrentUser());

      expect(result.current.unreachable).toBe(true);
      expect(result.current.loading).toBe(false);
    });

    it.each([
      ['a network failure', transportFailure()],
      ['a gateway 502', httpFailure(502)],
      [
        'a server error with the database down',
        graphQLFailure([{ message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } }]),
      ],
    ])('reports unreachable rather than signed out after %s', (_label, error) => {
      mockedUseQuery.mockReturnValue({
        data: { me: null },
        loading: false,
        error,
        refetch: vi.fn(),
      } as unknown as ReturnType<typeof useQuery>);

      const { result } = renderHook(() => useCurrentUser());

      expect(result.current.user).toBeNull();
      expect(result.current.unreachable).toBe(true);
    });

    it.each([
      [
        'an UNAUTHENTICATED answer',
        graphQLFailure([{ message: 'Unauthorized', extensions: { code: 'UNAUTHENTICATED' } }]),
      ],
      ['a 401', httpFailure(401)],
    ])('is not unreachable after %s, which is the server saying no', (_label, error) => {
      mockedUseQuery.mockReturnValue({
        data: { me: null },
        loading: false,
        error,
        refetch: vi.fn(),
      } as unknown as ReturnType<typeof useQuery>);

      const { result } = renderHook(() => useCurrentUser());

      expect(result.current.unreachable).toBe(false);
    });

    it('asks again every few seconds until Memory answers', () => {
      vi.useFakeTimers();

      try {
        const refetch = vi.fn().mockResolvedValue(undefined);
        mockedUseQuery.mockReturnValue({
          data: undefined,
          loading: false,
          error: transportFailure(),
          refetch,
        } as unknown as ReturnType<typeof useQuery>);

        renderHook(() => useCurrentUser());
        vi.advanceTimersByTime(10_000);

        expect(refetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('reports loading while authed with no data yet', () => {
    mockedUseQuery.mockReturnValue({
      data: undefined,
      loading: false,
      error: undefined,
    } as unknown as ReturnType<typeof useQuery>);

    const { result } = renderHook(() => useCurrentUser());

    // loading || (authenticated && !skip && !data && !error) → true even though query loading is false.
    expect(result.current.loading).toBe(true);
  });

  describe('on a phone while the appliance cannot be reached', () => {
    const native = () => {
      (window as unknown as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
      setApiBaseUrl('https://box.local');
    };

    afterEach(() => {
      delete (window as unknown as { Capacitor?: unknown }).Capacitor;
      setApiBaseUrl('');
      forgetUser();
    });

    it('keeps the profile the appliance gave, and answers with it when a later query is an outage', () => {
      native();
      const me = { id: 'u1', name: 'John', email: 'j@example.com', onboarded: true };
      mockedUseQuery.mockReturnValue({
        data: { me },
        loading: false,
        error: undefined,
      } as unknown as ReturnType<typeof useQuery>);
      const first = renderHook(() => useCurrentUser());
      expect(first.result.current.remembered).toBe(false);
      first.unmount();

      mockedUseQuery.mockReturnValue({
        data: undefined,
        loading: false,
        error: httpFailure(500),
      } as unknown as ReturnType<typeof useQuery>);
      const { result } = renderHook(() => useCurrentUser());

      expect(result.current.user).toEqual(me);
      expect(result.current.remembered).toBe(true);
      expect(result.current.loading).toBe(false);
    });

    it('signs out when the appliance answers that the key is no good', () => {
      native();
      rememberUser('https://box.local', { id: 'u1' });
      mockedUseQuery.mockReturnValue({
        data: undefined,
        loading: false,
        error: httpFailure(401),
      } as unknown as ReturnType<typeof useQuery>);

      const { result } = renderHook(() => useCurrentUser());

      expect(result.current.user).toBeNull();
      expect(result.current.remembered).toBe(false);
    });

    it('never answers a browser with a kept profile', () => {
      setApiBaseUrl('https://box.local');
      rememberUser('https://box.local', { id: 'u1' });
      mockedUseQuery.mockReturnValue({
        data: undefined,
        loading: false,
        error: httpFailure(500),
      } as unknown as ReturnType<typeof useQuery>);

      const { result } = renderHook(() => useCurrentUser());

      expect(result.current.user).toBeNull();
    });
  });

  it('skips GraphQL on native until a Memory origin is set', () => {
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
    };
    setApiBaseUrl('');
    mockedUseQuery.mockReturnValue({
      data: undefined,
      loading: false,
      error: undefined,
    } as unknown as ReturnType<typeof useQuery>);

    const { result } = renderHook(() => useCurrentUser());

    const options = mockedUseQuery.mock.calls.at(-1)?.[1] as { skip: boolean };
    expect(options.skip).toBe(true);
    expect(result.current.loading).toBe(false);

    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
    setApiBaseUrl('');
  });
});
