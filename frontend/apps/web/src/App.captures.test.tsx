/**
 * Whether a photo or recording made while Memory is away ever gets there. The queue has tests of
 * its own (`lib/memoryUploadQueue.test.ts`); what they cannot show is that the running app sends
 * it. For as long as only a test called the resend, every capture made offline stayed on the phone.
 */
import { type ReactNode } from 'react';

import { getLatestConnectionMode } from '@ci/common';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { enqueueMemoryUpload, flushMemoryUploadQueue } from '@/lib/memoryUploadQueue';
import { fakeIndexedDb } from '@/test/fakeIndexedDb';

import App from './App';

const h = vi.hoisted(() => ({
  session: (account: string) => `head.${btoa(JSON.stringify({ sub: account }))}.signature`,
}));

vi.mock('@/hooks/useAuth', () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => children,
  useAuth: () => [
    {
      expired: false,
      authToken: h.session('owner'),
      subject: 'owner',
      authenticated: true,
      loading: false,
      initializing: false,
      unreachable: false,
      error: null,
      signOutPrompt: { open: false, unsentCaptures: 0 },
      signInEnded: false,
    },
    { login: vi.fn(), logout: vi.fn(), confirmSignOut: vi.fn(), cancelSignOut: vi.fn(), signup: vi.fn() },
  ],
}));

vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: { id: 'owner', name: 'Test', email: 'test@example.com', onboarded: true },
    loading: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock('@/hooks/useLocationTracking', () => ({
  useLocationTracking: () => {},
  isLocationTrackingEnabled: () => false,
}));

vi.mock('@/components/ThemePicker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ThemePicker')>();

  return {
    ...actual,
    ColorPicker: () => null,
    TexturePicker: () => null,
    ThemeProvider: ({ children }: { children: ReactNode }) => children,
    BackgroundProvider: ({ children }: { children: ReactNode }) => children,
    useTheme: () => ({ themeState: { mode: 'light' }, setTheme: vi.fn() }),
  };
});

vi.mock('@/api/ApolloProvider', async () => {
  const { ApolloClient, ApolloLink, InMemoryCache, Observable } = await import('@apollo/client');
  const { ApolloProvider: Provider } = await import('@apollo/client/react');

  const client = new ApolloClient({
    cache: new InMemoryCache(),
    link: new ApolloLink(() => new Observable(() => {})),
  });

  return {
    ApolloProvider: ({ children }: { children: ReactNode }) => (
      <Provider client={client}>{children}</Provider>
    ),
  };
});

vi.mock('@/api/powersync/PowerSyncProvider', () => ({
  PowerSyncProvider: ({ children }: { children: ReactNode }) => children,
}));

/** Memory, which can be away, and the names of the files it was sent. */
function installMemory() {
  const memory = { up: true, received: [] as string[] };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (!memory.up) {
        throw new TypeError('Failed to fetch');
      }

      const answer = (body: unknown) =>
        ({ ok: true, status: 200, text: async () => JSON.stringify(body) }) as Response;

      if (url.endsWith('/api/files/upload')) {
        memory.received.push(...(init!.body as FormData).getAll('files').map((file) => (file as File).name));

        return answer([{ id: 'file-1' }]);
      }

      return answer(url.endsWith('/api/graphql') ? { data: { __typename: 'Query' } } : {});
    }),
  );

  return memory;
}

/** Take Memory away or bring it back, and wait until the app has noticed. */
async function setMemory(memory: { up: boolean }, up: boolean) {
  memory.up = up;
  await act(async () => {
    window.dispatchEvent(new Event(up ? 'online' : 'offline'));
  });
  await waitFor(() => expect(getLatestConnectionMode()).toBe(up ? 'connected' : 'fresh'));
}

const video = () => new File([new Uint8Array(3 * 1024 * 1024)], 'clip.mp4', { type: 'video/mp4' });

beforeEach(() => {
  vi.stubGlobal('indexedDB', fakeIndexedDb().factory);
  localStorage.clear();
  window.history.pushState({}, '', '/no-such-page');
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('sends a capture made while Memory was away, once, as soon as Memory is back', async () => {
  const memory = installMemory();
  render(<App />);
  await setMemory(memory, true);

  await setMemory(memory, false);
  await act(async () => {
    await enqueueMemoryUpload([video()], { authToken: h.session('owner'), memoryCapture: true }).catch(
      () => undefined,
    );
  });
  expect(memory.received).toEqual([]);

  await setMemory(memory, true);
  await waitFor(() => expect(memory.received).toEqual(['clip.mp4']));

  await setMemory(memory, false);
  await setMemory(memory, true);
  await act(flushMemoryUploadQueue);
  expect(memory.received).toEqual(['clip.mp4']);
});

it('does not send a capture that an earlier version kept without its owner', async () => {
  const memory = installMemory();
  const kept = JSON.stringify([
    {
      id: 'upload-1766000000000-1',
      createdAt: '2025-12-17T19:33:20.000Z',
      options: { memoryCapture: true },
      files: [{ name: 'memo.m4a', type: 'audio/mp4', lastModified: 1_766_000_000_000, base64: btoa('memo') }],
    },
  ]);
  localStorage.setItem('ci.memoryUploadQueue.v1', kept);

  render(<App />);
  await setMemory(memory, true);
  await setMemory(memory, false);
  await act(async () => {
    await enqueueMemoryUpload([video()], { authToken: h.session('owner'), memoryCapture: true }).catch(
      () => undefined,
    );
  });
  await setMemory(memory, true);

  // The resend has run: it sent the capture that has an owner, and only that one.
  await waitFor(() => expect(memory.received).toEqual(['clip.mp4']));
  await act(flushMemoryUploadQueue);
  expect(memory.received).toEqual(['clip.mp4']);
  expect(localStorage.getItem('ci.memoryUploadQueue.v1')).toBe(kept);
});

it('never sends a capture to another account', async () => {
  const memory = installMemory();

  memory.up = false;
  await enqueueMemoryUpload([video()], { authToken: h.session('someone else'), memoryCapture: true }).catch(
    () => undefined,
  );
  await enqueueMemoryUpload([new File(['a'], 'mine.jpg')], {
    authToken: h.session('owner'),
    memoryCapture: true,
  }).catch(() => undefined);

  memory.up = true;
  render(<App />);

  await waitFor(() => expect(memory.received).toEqual(['mine.jpg']));
});
