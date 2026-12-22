import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * `public/push-events.js`, the PWA worker's push handler, run in a fake worker scope. A reminder
 * push carries no text (ADR 005 decision 5): the handler fetches it with the push's notice, and
 * says only that a reminder is due when it cannot.
 */
const source = readFileSync(new URL('../../public/push-events.js', import.meta.url), 'utf8');

const REMINDER = '00000000-0000-4000-8000-0000000000a1';
const FALLBACK_TITLE = 'Reminder';

type Listener = (event: unknown) => void;

function loadWorker(fetchImpl: typeof fetch) {
  const listeners: Record<string, Listener> = {};
  const showNotification = vi.fn(async () => undefined);
  const self = {
    addEventListener: (type: string, listener: Listener) => {
      listeners[type] = listener;
    },
    registration: { showNotification },
    location: { origin: 'https://memory.example' },
    clients: { matchAll: vi.fn(async () => []), openWindow: vi.fn(async () => undefined) },
  };

  new Function('self', 'fetch', source)(self, fetchImpl);

  async function push(payload: unknown): Promise<void> {
    const waits: Promise<unknown>[] = [];

    listeners.push({
      data: { json: () => payload },
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
    });
    await Promise.all(waits);
  }

  return { push, showNotification };
}

const NOTICE_PAYLOAD = { v: 2, reminderId: REMINDER, notice: 'body.mac', tag: `reminder:${REMINDER}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('push-events.js', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fetches the reminder's text with its notice and shows it", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ title: 'Task reminder', body: 'Call the dentist', url: '/plan' }),
    );
    const { push, showNotification } = loadWorker(fetchMock as unknown as typeof fetch);

    await push(NOTICE_PAYLOAD);

    expect(fetchMock).toHaveBeenCalledWith(
      `/api/reminders/${REMINDER}/notice`,
      expect.objectContaining({ headers: { 'x-reminder-notice': 'body.mac' }, cache: 'no-store' }),
    );
    expect(showNotification).toHaveBeenCalledWith('Task reminder', {
      body: 'Call the dentist',
      tag: `reminder:${REMINDER}`,
      data: { url: '/plan' },
      icon: '/logo-192x192.png',
    });
  });

  it('says only that a reminder is due when Memory refuses, fails or answers nonsense', async () => {
    const answers: Array<() => Promise<Response>> = [
      async () => jsonResponse({ message: 'Not Found' }, 404),
      async () => {
        throw new TypeError('Failed to fetch');
      },
      async () => jsonResponse({ title: 7 }),
      async () => new Response('not json', { status: 200 }),
    ];

    for (const answer of answers) {
      const { push, showNotification } = loadWorker(vi.fn(answer) as unknown as typeof fetch);

      await push(NOTICE_PAYLOAD);

      expect(showNotification).toHaveBeenCalledWith(
        FALLBACK_TITLE,
        expect.objectContaining({
          body: 'A reminder is due. Open Memory to see it.',
          data: { url: '/plan' },
        }),
      );
    }
  });

  it('gives up on a fetch that hangs and still shows the notice', async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const { push, showNotification } = loadWorker(fetchMock as unknown as typeof fetch);
    const shown = push(NOTICE_PAYLOAD);

    await vi.advanceTimersByTimeAsync(8000);
    await shown;

    expect(showNotification).toHaveBeenCalledWith(FALLBACK_TITLE, expect.anything());
  });

  it('follows only a same-origin path from the answer', async () => {
    const { push, showNotification } = loadWorker(
      vi.fn(async () =>
        jsonResponse({ title: 'T', body: 'B', url: '//evil.example/x' }),
      ) as unknown as typeof fetch,
    );

    await push(NOTICE_PAYLOAD);

    expect(showNotification).toHaveBeenCalledWith('T', expect.objectContaining({ data: { url: '/plan' } }));
  });

  it('ignores a push that is not a reminder notice, fetching nothing', async () => {
    const fetchMock = vi.fn();
    const { push, showNotification } = loadWorker(fetchMock as unknown as typeof fetch);

    for (const payload of [
      null,
      { title: 'Task reminder', body: 'Call the dentist', url: '/plan', tag: 'reminder:1' },
      { ...NOTICE_PAYLOAD, v: 1 },
      { ...NOTICE_PAYLOAD, reminderId: '../../authenticate/logout' },
      { ...NOTICE_PAYLOAD, notice: 42 },
    ]) {
      await push(payload);
    }

    expect(fetchMock).not.toHaveBeenCalled();
    expect(showNotification).not.toHaveBeenCalled();
  });
});
