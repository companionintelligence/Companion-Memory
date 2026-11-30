/**
 * The replica's sync stream under CapacitorHttp. The stub `fetch` below does what the patched one
 * does with a POST: it settles only once the whole response is in. The tests go through the real
 * SDK classes, from the database the app opens down to the lines its sync client reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => 'ios',
    Plugins: { PowerSync: { registerCore: async () => ({ responseCode: 0 }) } },
  },
  registerPlugin: () => ({}),
  WebPlugin: class {},
}));

vi.mock('@capacitor-community/sqlite', () => {
  const connection = {
    open: async () => undefined,
    close: async () => undefined,
    query: async () => ({ values: [] }),
  };

  return {
    CapacitorSQLite: {},
    SQLiteConnection: class {
      isDatabase = async () => ({ result: false });

      isDatabaseEncrypted = async () => ({ result: false });

      isSecretStored = async () => ({ result: true });

      closeConnection = async () => undefined;

      createConnection = async () => connection;
    },
  };
});

import { openNativePowerSyncDatabase } from './nativeDatabase';
import { syncServiceFetch } from './syncStreamFetch';

const SERVICE = 'https://memory.test/powersync';
const CHECKPOINT = '{"checkpoint":{"last_op_id":"7","buckets":[]}}';

type CapacitorWindow = Window & { CapacitorWebFetch?: typeof fetch };

/** The slice of the SDK's remote the sync client calls. */
interface SyncRemote {
  fetchStream(options: {
    path: string;
    data: unknown;
    abortSignal: AbortSignal;
  }): Promise<{ next(): Promise<IteratorResult<unknown>> }>;
  get(path: string): Promise<unknown>;
}

/** The remote of the sync client `connect()` would build for the app's database. */
function syncRemote(): SyncRemote {
  const database = openNativePowerSyncDatabase() as unknown as {
    waitForReady(): Promise<void>;
    generateSyncStreamImplementation(
      connector: unknown,
      options: unknown,
    ): { options: { remote: SyncRemote } };
  };

  // There is no SQLite here, so the database's own startup fails; nothing below needs it.
  void database.waitForReady().catch(() => undefined);

  const connector = {
    fetchCredentials: async () => ({ endpoint: SERVICE, token: 'token' }),
    uploadData: async () => undefined,
  };

  return database.generateSyncStreamImplementation(connector, {
    subscriptions: [],
    retryDelayMs: 5_000,
    crudUploadThrottleMs: 1_000,
  }).options.remote;
}

function streamRequest(abortSignal = new AbortController().signal) {
  return { path: '/sync/stream', data: {}, abortSignal };
}

/** The service's side of one sync stream: open until `end()`. */
function openStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
  });

  return {
    response: new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }),
    send: (line: string) => controller.enqueue(new TextEncoder().encode(`${line}\n`)),
    end: () => controller.close(),
  };
}

/** Fail with a reason instead of the test timeout: a buffered stream never settles while it is open. */
function soon<T>(promise: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error(`${what} did not happen while the stream was open`)), 2_000);
    }),
  ]);
}

describe('the sync stream in the phone app', () => {
  let service: ReturnType<typeof openStream>;
  /** The web view's own fetch, which Capacitor keeps. It answers as the response arrives. */
  let webViewFetch: ReturnType<typeof vi.fn<typeof fetch>>;
  /** CapacitorHttp's `window.fetch`: the answer comes once the whole body is in. */
  let patchedFetch: ReturnType<typeof vi.fn<typeof fetch>>;

  async function answer(url: string): Promise<Response> {
    return url.includes('write-checkpoint')
      ? new Response('{"data":{"write_checkpoint":"3"}}', { headers: { 'content-type': 'application/json' } })
      : service.response;
  }

  beforeEach(() => {
    service = openStream();
    webViewFetch = vi.fn<typeof fetch>((input) => answer(String(input)));
    patchedFetch = vi.fn<typeof fetch>(async (input) => {
      const response = await answer(String(input));

      return new Response(await response.arrayBuffer(), { headers: response.headers });
    });
    (window as CapacitorWindow).CapacitorWebFetch = webViewFetch;
    vi.stubGlobal('fetch', patchedFetch);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete (window as CapacitorWindow).CapacitorWebFetch;
    vi.unstubAllGlobals();
  });

  it('hands the client each line while the stream is still open', async () => {
    const lines = await soon(syncRemote().fetchStream(streamRequest()), 'the response');

    service.send(CHECKPOINT);

    await expect(soon(lines.next(), 'the first line')).resolves.toEqual({ done: false, value: CHECKPOINT });
    expect(webViewFetch).toHaveBeenCalledWith(
      `${SERVICE}/sync/stream`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(patchedFetch).not.toHaveBeenCalled();
  });

  // The patched fetch ignores the abort signal, so a disconnect waited for the stream to expire.
  it('ends the stream as soon as the client disconnects', async () => {
    const abort = new AbortController();
    const lines = await soon(syncRemote().fetchStream(streamRequest(abort.signal)), 'the response');
    const next = lines.next();

    abort.abort();

    await expect(soon(next, 'the end of the stream')).resolves.toMatchObject({ done: true });
  });

  it('sends the other requests to the service through the patched fetch', async () => {
    await syncRemote().get('/write-checkpoint2.json?client_id=1');

    expect(patchedFetch).toHaveBeenCalledTimes(1);
    expect(webViewFetch).not.toHaveBeenCalled();
  });

  it('still syncs through the patched fetch when the web view cannot reach the service', async () => {
    // What WebKit says for a refused CORS preflight.
    webViewFetch.mockRejectedValue(new TypeError('Load failed'));

    const pending = syncRemote().fetchStream(streamRequest());

    service.send(CHECKPOINT);
    service.end();

    await expect((await pending).next()).resolves.toEqual({ done: false, value: CHECKPOINT });
    expect(patchedFetch).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
  });

  it('does not send a stream again that the client has given up on', async () => {
    const abort = new AbortController();

    webViewFetch.mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );

    const pending = syncRemote().fetchStream(streamRequest(abort.signal));

    await vi.waitFor(() => expect(webViewFetch).toHaveBeenCalled());
    abort.abort();

    await expect(pending).rejects.toThrow();
    expect(patchedFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['https://memory.example.com/powersync', true],
    ['http://192.168.1.20:8642/powersync', true],
    ['http://172.31.0.4/powersync', true],
    ['http://100.101.102.103/powersync', true],
    ['http://127.0.0.1:18080', true],
    ['http://[fd7a:115c:a1e0::1]:8642/powersync', true],
    ['http://memory-box:8642/powersync', true],
    ['http://companion.local/powersync', true],
    // The native stack refuses these in cleartext, so the web view must not carry them.
    ['http://memory.example.com/powersync', false],
    ['http://203.0.113.7/powersync', false],
    ['http://172.32.0.4/powersync', false],
    ['http://[2001:db8::1]/powersync', false],
  ])('sends the stream for %s through the web view: %s', async (endpoint, throughWebView) => {
    // Ended, so that the patched fetch can answer too.
    service.end();

    await syncServiceFetch(`${endpoint}/sync/stream`, { method: 'POST' });

    expect(webViewFetch).toHaveBeenCalledTimes(throughWebView ? 1 : 0);
    expect(patchedFetch).toHaveBeenCalledTimes(throughWebView ? 0 : 1);
  });

  it('leaves a fetch nothing patched alone, as in the Android shell', async () => {
    const fetchAsIs = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));

    (window as CapacitorWindow).CapacitorWebFetch = fetchAsIs;
    vi.stubGlobal('fetch', fetchAsIs);

    await expect(syncRemote().fetchStream(streamRequest())).rejects.toThrow('Failed to fetch');
    expect(fetchAsIs).toHaveBeenCalledTimes(1);
  });
});
