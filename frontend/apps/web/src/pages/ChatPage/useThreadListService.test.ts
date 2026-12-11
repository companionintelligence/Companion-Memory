import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { enterNativeShell } from '@/test/nativeShell';

import type { Thread } from './types';
import { TITLE_POLL_MS, TITLE_WAIT_MS, useThreadListService } from './useThreadListService';

const h = vi.hoisted(() => ({
  auth: {
    authToken: 'tok' as string | null,
    authenticated: true,
    expired: false,
    loading: false,
    error: null,
  },
}));

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => [h.auth, {}],
}));

const thread = (id: string) => ({ id, title: `Thread ${id}` }) as unknown as Thread;

function setFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const mock = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(handler(String(input), init)),
  );
  vi.stubGlobal('fetch', mock);

  return mock;
}

const ok = (body: unknown): Response =>
  ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) as Response;

beforeEach(() => {
  h.auth.authToken = 'tok';
  h.auth.authenticated = true;
  h.auth.expired = false;
});

afterEach(() => vi.unstubAllGlobals());

describe('useThreadListService', () => {
  it('loads threads on mount', async () => {
    setFetch(() => ok([thread('t1'), thread('t2')]));

    const { result } = renderHook(() => useThreadListService());

    await waitFor(() => expect(result.current[0].threads).toHaveLength(2));
    expect(result.current[0].loading).toBe(false);
  });

  it('deletes a thread and removes it from the list', async () => {
    const fetchMock = setFetch((_url, init) => {
      if (init?.method === 'DELETE') {
        return { ok: true, status: 200 } as Response;
      }

      return ok([thread('t1'), thread('t2')]);
    });

    const { result } = renderHook(() => useThreadListService());
    await waitFor(() => expect(result.current[0].threads).toHaveLength(2));

    await act(async () => {
      await result.current[1].delete('t1');
    });

    expect(result.current[0].threads.map((t) => t.id)).toEqual(['t2']);
    expect(fetchMock).toHaveBeenCalledWith('/api/threads/t1', expect.objectContaining({ method: 'DELETE' }));
  });

  // iOS QA CHAT-03: the server answers the delete 204 and has already archived the
  // chat. Every other test here hands the service a hand-rolled Response-shaped
  // object, which is why nothing noticed that the REAL Response constructor throws
  // on `new Response('', { status: 204 })` — the native wrapper's own call — so the
  // delete rejected before the list was refreshed and the row stayed on screen.
  it('removes the row when the native shell answers the delete 204', async () => {
    h.auth.authToken = null;
    const leaveNativeShell = enterNativeShell({ apiKey: 'native-key' });
    const request = vi.fn(async ({ method }: { method?: string }) =>
      method === 'DELETE' ? { status: 204, data: '' } : { status: 200, data: [thread('t1'), thread('t2')] },
    );

    (window as unknown as { Capacitor: { Plugins?: unknown } }).Capacitor.Plugins = {
      CapacitorHttp: { request },
    };

    try {
      const { result } = renderHook(() => useThreadListService());
      await waitFor(() => expect(result.current[0].threads).toHaveLength(2));

      await act(async () => {
        await result.current[1].delete('t1');
      });

      expect(result.current[0].threads.map((t) => t.id)).toEqual(['t2']);
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://memory.example/api/threads/t1', method: 'DELETE' }),
      );
    } finally {
      leaveNativeShell();
    }
  });

  it('throws when a delete fails', async () => {
    setFetch((_url, init) => {
      if (init?.method === 'DELETE') {
        return { ok: false, status: 500 } as Response;
      }

      return ok([thread('t1')]);
    });

    const { result } = renderHook(() => useThreadListService());
    await waitFor(() => expect(result.current[0].threads).toHaveLength(1));

    await expect(result.current[1].delete('t1')).rejects.toThrow(/Failed to delete/);
  });

  it('polls the thread list while any thread is queued or running', async () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    setFetch(() => ok([{ ...thread('t1'), generationStatus: 'running' }]));

    try {
      const { result } = renderHook(() => useThreadListService());

      await waitFor(() => expect(result.current[0].threads).toHaveLength(1));
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 2000);
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it('captures an error when the list request fails', async () => {
    setFetch(() => ({ ok: false, status: 500, text: async () => '' }) as Response);

    const { result } = renderHook(() => useThreadListService());

    await waitFor(() => expect(result.current[0].error).toBeTruthy());
    expect(result.current[0].threads).toEqual([]);
  });

  it('loads threads when authenticated with no JWT (native API key session)', async () => {
    h.auth.authToken = null;
    h.auth.authenticated = true;
    const fetchMock = setFetch(() => ok([thread('t1')]));

    const { result } = renderHook(() => useThreadListService());

    await waitFor(() => expect(result.current[0].threads).toHaveLength(1));
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
  });

  describe('awaitTitle', () => {
    const named = (name: string | null) =>
      ({ id: 't1', name, generationStatus: 'idle' }) as unknown as Thread;

    beforeEach(() => {
      // Intervals and the clock only: the fetch promises still settle on their own.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Let time pass one poll at a time, with every read landing and rendering before the next. */
    async function advanceInSteps(ms: number) {
      for (let passed = 0; passed < ms; passed += TITLE_POLL_MS) {
        await act(() => vi.advanceTimersByTimeAsync(TITLE_POLL_MS));
      }
    }

    /** Render the hook and let its first read of the list land. */
    async function renderLoaded() {
      const view = renderHook(() => useThreadListService());

      await act(() => vi.advanceTimersByTimeAsync(0));

      return view;
    }

    it('shows a title that is written well after the reply ended', async () => {
      // Seen live: the reply ended and the title was written 10 seconds later. The page read the list when the
      // reply ended and once 5 seconds after, so the row kept "Chat · <time>" until a manual refresh.
      let titleAt = Infinity;
      setFetch(() => ok([named(Date.now() >= titleAt ? 'Five Words Plus Or Minus A' : null)]));
      const { result } = await renderLoaded();

      titleAt = Date.now() + 10_000;
      await act(async () => {
        result.current[1].awaitTitle('t1');
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current[0].threads[0]?.name).toBeNull();

      await advanceInSteps(12_000);

      expect(result.current[0].threads[0]?.name).toBe('Five Words Plus Or Minus A');
    });

    it('stops reading the list once the chat has its title', async () => {
      let titled = false;
      const fetchMock = setFetch(() => ok([named(titled ? 'Hello' : null)]));
      const { result } = await renderLoaded();

      await act(async () => {
        result.current[1].awaitTitle('t1');
        await vi.advanceTimersByTimeAsync(0);
      });
      titled = true;
      await act(() => vi.advanceTimersByTimeAsync(TITLE_POLL_MS));
      expect(result.current[0].threads[0]?.name).toBe('Hello');

      const reads = fetchMock.mock.calls.length;
      await advanceInSteps(TITLE_POLL_MS * 10);

      expect(fetchMock.mock.calls.length).toBe(reads);
    });

    it('gives up when no title comes, as for a reply that was stopped', async () => {
      const fetchMock = setFetch(() => ok([named(null)]));
      const { result } = await renderLoaded();

      await act(async () => {
        result.current[1].awaitTitle('t1');
        await vi.advanceTimersByTimeAsync(0);
      });
      await advanceInSteps(TITLE_WAIT_MS + TITLE_POLL_MS);

      const reads = fetchMock.mock.calls.length;
      expect(reads).toBeGreaterThan(TITLE_WAIT_MS / TITLE_POLL_MS - 2);

      await advanceInSteps(TITLE_WAIT_MS);

      expect(fetchMock.mock.calls.length).toBe(reads);
    });
  });
});
