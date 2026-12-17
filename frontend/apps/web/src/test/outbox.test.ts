import { setApiKey } from '@ci/common/src/utils/apiAuth';
import { setApiBaseUrl } from '@ci/common/src/utils/apiBase';
import { FetchJsonError } from '@ci/common/src/utils/fetchJson';
import {
  clearOutbox,
  enqueueOutboxItem,
  getOutboxItem,
  listOutbox,
  outboxOwnerStamp,
  recordOutboxAttempt,
  removeOutboxItem,
  retryOutboxItem,
  type OutboxItem,
} from '@ci/common/src/utils/outbox';
import {
  DRAIN_PAGE_SIZE,
  MAX_REFUSED_IN_A_ROW,
  POSITION_BATCH_SIZE,
  clearOutboxAfterSignOut,
  countUnsentBeforeSignOut,
  drainOutboxBeforeSignOut,
  flushOutbox,
  isPermanentFlushFailure,
  oweIngestFinish,
  registerOutboxKind,
  resetIngestFinishState,
  settleIngestFinish,
  type FlushOutboxSummary,
} from '@ci/common/src/utils/outboxFlush';
import { afterEach, describe, expect, it, vi } from 'vitest';

type GlobalWithWindow = { window?: unknown };

const HUB_BASE = 'http://127.0.0.1:4100';
const HUB_TOKEN = 'tok-abc';
const DEVICE_KEY = 'device-key-for-owner';

function setWindow(value: unknown): void {
  (globalThis as GlobalWithWindow).window = value;
}

function urlOf(input: RequestInfo): string {
  return typeof input === 'string' ? input : (input as Request).url;
}

/**
 * Native shell with the LocalHub plugin present, signed in as {@link DEVICE_KEY} (the outbox
 * queues and drains only under an account). Returns the `start` spy.
 */
function setNativeWindow() {
  const start = vi.fn(async () => ({ baseUrl: HUB_BASE, token: HUB_TOKEN }));

  setApiKey(DEVICE_KEY);

  setWindow({
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: { LocalHub: { start, stop: vi.fn(), getStatus: vi.fn() } },
    },
  });

  return start;
}

/** A fetch response good enough for fetchJson's `res.ok` / `res.text()` reads. */
function jsonResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  } as unknown as Response;
}

interface RecordedCall {
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

type Handler = (call: RecordedCall) => Response;

/** Installs a routing `fetch` stub and returns the log of calls it saw. */
function installFetch(handler: Handler): RecordedCall[] {
  const calls: RecordedCall[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const url = urlOf(input);
      const call: RecordedCall = {
        url,
        path: url.startsWith(HUB_BASE) ? url.slice(HUB_BASE.length) : url,
        method: (init?.method ?? 'GET').toUpperCase(),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };

      calls.push(call);

      return handler(call);
    }),
  );

  return calls;
}

function item(overrides: Partial<OutboxItem> & Pick<OutboxItem, 'id' | 'seq'>): OutboxItem {
  return {
    kind: 'position',
    capturedAt: '2026-08-13T10:00:00.000Z',
    status: 'pending',
    attempts: 0,
    lastError: null,
    payload: { note: overrides.id },
    ...overrides,
  };
}

/**
 * In-memory stand-in for the sidecar's SQLite queue, faithful enough to assert the
 * behaviors the contract cares about: FIFO by `seq`, idempotent enqueue, MAX_ATTEMPTS
 * escalation to `needs_attention`, and rows only ever leaving on an explicit delete.
 */
function fakeSidecar(
  seed: OutboxItem[] = [],
  options: { max?: number; reassign?: boolean; paging?: boolean; batchDelete?: boolean } = {},
) {
  const max = options.max ?? 5000;
  const store = new Map(seed.map((entry) => [entry.id, { ...entry }]));
  const byKey = new Map<string, string>();
  let nextSeq = seed.reduce((highest, entry) => Math.max(highest, entry.seq), 0) + 1;

  const listOf = (status: string | null) =>
    [...store.values()]
      .filter((entry) => status == null || status === 'all' || entry.status === status)
      .sort((a, b) => a.seq - b.seq);

  const handler: Handler = (call) => {
    const [rawPath, query] = call.path.split('?');
    const segments = rawPath.split('/').filter(Boolean); // ['api','outbox', id?, verb?]
    const id = segments[2];
    const verb = segments[3];

    if (call.method === 'GET' && !id) {
      const params = new URLSearchParams(query ?? '');
      const status = params.get('status');
      const all = listOf('all');
      const paging = options.paging !== false;
      const after = paging ? Number(params.get('after') ?? 0) : 0;
      const limit = paging ? Number(params.get('limit') ?? Infinity) : Infinity;

      return jsonResponse(200, {
        // List responses deliberately omit payloads, exactly as the sidecar does.
        items: listOf(status)
          .filter((entry) => entry.seq > after)
          .slice(0, limit)
          .map((entry) => {
            const summary = { ...entry };

            delete summary.payload;

            return summary;
          }),
        counts: {
          pending: all.filter((entry) => entry.status === 'pending').length,
          needsAttention: all.filter((entry) => entry.status === 'needs_attention').length,
          total: all.length,
        },
        capacity: { max, used: all.length, warnAt: Math.floor(max * 0.8) },
      });
    }

    if (call.method === 'POST' && !id) {
      const body = call.body as {
        kind: string;
        payload: Record<string, unknown>;
        capturedAt: string;
        idempotencyKey: string;
        owner?: string;
      };
      const existingId = byKey.get(body.idempotencyKey);

      if (existingId) {
        const existing = store.get(existingId);

        return jsonResponse(201, {
          id: existing?.id,
          status: 'pending',
          capturedAt: existing?.capturedAt,
          seq: existing?.seq,
        });
      }

      if (store.size >= max) {
        return jsonResponse(507, { error: 'queue_full' });
      }

      const created = item({
        id: `row-${nextSeq}`,
        seq: nextSeq,
        kind: body.kind,
        capturedAt: body.capturedAt,
        payload: body.payload,
        owner: body.owner ?? null,
      });

      nextSeq += 1;
      store.set(created.id, created);
      byKey.set(body.idempotencyKey, created.id);

      return jsonResponse(201, {
        id: created.id,
        status: 'pending',
        capturedAt: created.capturedAt,
        seq: created.seq,
      });
    }

    if (call.method === 'DELETE' && !id) {
      const deleted = store.size;

      store.clear();

      return jsonResponse(200, { deleted });
    }

    if (call.method === 'POST' && id === 'owner' && !verb && options.reassign !== false) {
      const { from, to } = call.body as { from: string[]; to: string };
      let updated = 0;

      for (const entry of store.values()) {
        if (entry.owner != null && from.includes(entry.owner)) {
          entry.owner = to;
          updated += 1;
        }
      }

      return jsonResponse(200, { updated });
    }

    if (call.method === 'POST' && id === 'delete' && !verb && options.batchDelete !== false) {
      const { ids } = call.body as { ids: string[] };

      return jsonResponse(200, { deleted: ids.filter((each) => store.delete(each)).length });
    }

    const target = id ? store.get(id) : undefined;

    if (!target) {
      return jsonResponse(404, { error: 'not_found' });
    }

    if (call.method === 'GET') {
      return jsonResponse(200, target);
    }

    if (call.method === 'DELETE') {
      store.delete(id);

      return jsonResponse(204);
    }

    if (call.method === 'POST' && verb === 'retry') {
      target.status = 'pending';
      target.attempts = 0;

      return jsonResponse(200, target);
    }

    if (call.method === 'POST' && verb === 'attempt') {
      const outcome = call.body as { ok: boolean; error?: string; permanent?: boolean };

      if (outcome.ok) {
        store.delete(id);

        return jsonResponse(204);
      }

      target.attempts += 1;
      target.lastError = outcome.error ?? null;
      target.status = outcome.permanent || target.attempts >= 5 ? 'needs_attention' : 'pending';

      return jsonResponse(200, target);
    }

    return jsonResponse(404, { error: 'not_found' });
  };

  return { store, handler };
}

/** Routes sidecar traffic to `sidecar` and everything else (the appliance) to `appliance`. */
function route(sidecar: Handler, appliance: Handler): Handler {
  return (call) => (call.url.startsWith(HUB_BASE) ? sidecar(call) : appliance(call));
}

const applianceAccepts: Handler = () => jsonResponse(201, { id: 'server-side-id' });

afterEach(() => {
  delete (globalThis as GlobalWithWindow).window;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setApiBaseUrl('');
  setApiKey(null);
});

describe('outbox client — happy paths against a mocked sidecar', () => {
  it('enqueues through POST /api/outbox with the bearer token and a client capture time', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar();
    const calls = installFetch(handler);

    const result = await enqueueOutboxItem({
      kind: 'position',
      payload: { lat: 1, lng: 2 },
      capturedAt: '2026-08-13T09:59:00.000Z',
      idempotencyKey: 'key-1',
    });

    expect(result).toEqual({
      ok: true,
      value: { id: 'row-1', status: 'pending', capturedAt: '2026-08-13T09:59:00.000Z', seq: 1 },
    });
    expect(store.size).toBe(1);

    const [enqueue] = calls;
    expect(enqueue.url).toBe(`${HUB_BASE}/api/outbox`);
    expect(enqueue.method).toBe('POST');
    expect(enqueue.headers.Authorization).toBe(`Bearer ${HUB_TOKEN}`);
    expect(enqueue.body).toEqual({
      kind: 'position',
      payload: { lat: 1, lng: 2 },
      capturedAt: '2026-08-13T09:59:00.000Z',
      idempotencyKey: 'key-1',
      owner: outboxOwnerStamp(),
    });
  });

  it('never sends the appliance API key to the sidecar (it would fail the WebView CORS preflight)', async () => {
    setNativeWindow();
    setApiKey('appliance-secret');
    const { handler } = fakeSidecar();
    const calls = installFetch(handler);

    await enqueueOutboxItem({ kind: 'position', payload: {} });

    expect(calls[0].headers['x-api-key']).toBeUndefined();
  });

  it('defaults capturedAt and idempotencyKey, and re-POSTing the same key does not duplicate', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar();
    installFetch(handler);

    const first = await enqueueOutboxItem({ kind: 'position', payload: { a: 1 }, idempotencyKey: 'stable' });
    const second = await enqueueOutboxItem({ kind: 'position', payload: { a: 1 }, idempotencyKey: 'stable' });

    expect(first.ok && second.ok).toBe(true);
    expect(first.ok && first.value.id).toBe(second.ok && second.value.id);
    expect(store.size).toBe(1);
  });

  it('lists oldest-first with counts and capacity, omitting payloads', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar([
      item({ id: 'b', seq: 2 }),
      item({ id: 'a', seq: 1 }),
      item({ id: 'c', seq: 3, status: 'needs_attention', attempts: 5, lastError: 'boom' }),
    ]);
    installFetch(handler);

    const result = await listOutbox();

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.value.items.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    expect(result.value.items.every((entry) => entry.payload === undefined)).toBe(true);
    expect(result.value.counts).toEqual({ pending: 2, needsAttention: 1, total: 3 });
    expect(result.value.capacity).toEqual({ max: 5000, used: 3, warnAt: 4000 });
  });

  it('fetches a single item with its payload', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar([item({ id: 'a', seq: 1, payload: { big: 'blob' } })]);
    installFetch(handler);

    const result = await getOutboxItem('a');

    expect(result.ok && result.value.payload).toEqual({ big: 'blob' });
  });

  it('records a failed attempt: increments attempts, keeps the item, and reports lastError', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    installFetch(handler);

    const result = await recordOutboxAttempt('a', { ok: false, error: 'network down', permanent: false });

    expect(result.ok && result.value?.attempts).toBe(1);
    expect(result.ok && result.value?.status).toBe('pending');
    expect(result.ok && result.value?.lastError).toBe('network down');
    expect(store.has('a')).toBe(true);
  });

  it('records a permanent failure as needs_attention', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    installFetch(handler);

    const result = await recordOutboxAttempt('a', { ok: false, error: 'rejected', permanent: true });

    expect(result.ok && result.value?.status).toBe('needs_attention');
  });

  it('records a successful attempt as a 204 that removes the item', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    installFetch(handler);

    const result = await recordOutboxAttempt('a', { ok: true });

    expect(result).toEqual({ ok: true, value: null });
    expect(store.has('a')).toBe(false);
  });

  it('retries a needs_attention item back to pending with attempts reset', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar([
      item({ id: 'a', seq: 1, status: 'needs_attention', attempts: 5, lastError: 'boom' }),
    ]);
    installFetch(handler);

    const result = await retryOutboxItem('a');

    expect(result.ok && result.value.status).toBe('pending');
    expect(result.ok && result.value.attempts).toBe(0);
  });

  it('removes an item explicitly (user discard)', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    installFetch(handler);

    await expect(removeOutboxItem('a')).resolves.toEqual({ ok: true, value: undefined });
    expect(store.has('a')).toBe(false);
  });

  it('maps an unknown id to reason "not_found"', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar();
    installFetch(handler);

    const result = await getOutboxItem('nope');

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBe('not_found');
  });

  it('maps a full queue to reason "full" — user data is refused, never evicted', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })], { max: 1 });
    installFetch(handler);

    const result = await enqueueOutboxItem({ kind: 'position', payload: { x: 1 } });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBe('full');
    // The pre-existing capture is still there: nothing was dropped to make room.
    expect(store.has('a')).toBe(true);
  });
});

describe('outbox client — web (no sidecar) degradation', () => {
  it('reports "unavailable" rather than pretending an enqueue succeeded, and issues no request', async () => {
    setWindow({});
    const calls = installFetch(() => jsonResponse(200, {}));

    const result = await enqueueOutboxItem({ kind: 'position', payload: { x: 1 } });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBe('unavailable');
    expect(calls).toHaveLength(0);
  });

  it('degrades every read/write the same way', async () => {
    setWindow({});
    installFetch(() => jsonResponse(200, {}));

    const results = await Promise.all([
      listOutbox(),
      getOutboxItem('a'),
      removeOutboxItem('a'),
      recordOutboxAttempt('a', { ok: true }),
      retryOutboxItem('a'),
    ]);

    for (const result of results) {
      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toBe('unavailable');
    }
  });

  it('is "unavailable" natively too when the plugin is not installed/synced', async () => {
    setWindow({ Capacitor: { isNativePlatform: () => true, Plugins: {} } });
    installFetch(() => jsonResponse(200, {}));

    const result = await listOutbox();

    expect(!result.ok && result.reason).toBe('unavailable');
  });

  it('is "unavailable" when the sidecar refuses to start', async () => {
    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          LocalHub: {
            start: vi.fn(async () => {
              throw new Error('sidecar failed to start');
            }),
            stop: vi.fn(),
            getStatus: vi.fn(),
          },
        },
      },
    });
    installFetch(() => jsonResponse(200, {}));

    const result = await enqueueOutboxItem({ kind: 'position', payload: {} });

    expect(!result.ok && result.reason).toBe('unavailable');
  });
});

describe('flushOutbox — draining', () => {
  it('drains pending items in FIFO seq order, not the order the queue returned them', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([
      item({ id: 'third', seq: 30, payload: { n: 3 } }),
      item({ id: 'first', seq: 10, payload: { n: 1 } }),
      item({ id: 'second', seq: 20, payload: { n: 2 } }),
    ]);
    const calls = installFetch(route(handler, applianceAccepts));

    const summary = await flushOutbox();

    expect(summary).toEqual({
      attempted: 3,
      skipped: 0,
      succeeded: 3,
      failed: 0,
      unavailable: false,
      aborted: false,
    });

    const flushed = calls.filter((call) => call.url === '/api/position').map((call) => call.body);
    expect(flushed).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);

    // Every row was reported as flushed and is gone from the queue.
    expect(store.size).toBe(0);
  });

  it('does NOT delete an item whose flush failed — it reports the failure and leaves it queued', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    const calls = installFetch(route(handler, () => jsonResponse(503, { message: 'appliance restarting' })));

    const summary = await flushOutbox();

    expect(summary).toMatchObject({ attempted: 1, succeeded: 0, failed: 1 });
    expect(store.get('a')).toMatchObject({ attempts: 1, status: 'pending' });
    expect(store.get('a')?.lastError).toContain('appliance restarting');

    // The only two ways a row may leave the queue are DELETE and a successful attempt
    // report; neither happened here.
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    const attempts = calls.filter((call) => call.path.endsWith('/attempt'));
    expect(attempts).toHaveLength(1);
    expect(attempts[0].body).toMatchObject({ ok: false, permanent: false });
  });

  it('lostAcknowledgement: replays the same payload when the success report never reached the sidecar', async () => {
    setNativeWindow();
    const capture = item({ id: 'a', seq: 1, payload: { capture: 'original' } });
    const { handler, store } = fakeSidecar([capture]);
    let dropReport = true;
    const calls = installFetch(
      route((call) => {
        if (call.path === '/api/outbox/a/attempt' && dropReport) {
          dropReport = false;

          return jsonResponse(503, { message: 'sidecar restarting' });
        }

        return handler(call);
      }, applianceAccepts),
    );

    await expect(flushOutbox()).resolves.toMatchObject({ attempted: 1, succeeded: 0, failed: 1 });
    expect(store.get('a')).toEqual(capture);
    await expect(flushOutbox()).resolves.toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });
    expect(store.size).toBe(0);
    expect(calls.filter((call) => call.url === '/api/position').map((call) => call.body)).toEqual([
      capture.payload,
      capture.payload,
    ]);
  });

  it('classifies a 4xx rejection as permanent, parking the item in needs_attention', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    const calls = installFetch(route(handler, () => jsonResponse(422, { message: 'unprocessable' })));

    await flushOutbox();

    expect(calls.find((call) => call.path.endsWith('/attempt'))?.body).toMatchObject({
      ok: false,
      permanent: true,
    });
    expect(store.get('a')).toMatchObject({ status: 'needs_attention', attempts: 1 });
  });

  // Refused for the key, not the row: it goes through once the person signs in again, so a run of
  // them must not walk it toward needs_attention.
  it('spends none of a row’s attempts on a 401', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    const calls = installFetch(route(handler, () => jsonResponse(401, { message: 'Unauthorized' })));

    const summary = await flushOutbox();

    expect(summary).toMatchObject({ attempted: 1, failed: 1 });
    expect(calls.some((call) => call.path.endsWith('/attempt'))).toBe(false);
    expect(store.get('a')).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('classifies a network failure as transient, leaving the item pending for the next drain', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    const calls = installFetch(
      route(handler, () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    await flushOutbox();

    expect(calls.find((call) => call.path.endsWith('/attempt'))?.body).toMatchObject({ permanent: false });
    expect(store.get('a')).toMatchObject({ status: 'pending' });
  });

  it('treats an unroutable kind as permanent rather than retrying it forever or dropping it', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1, kind: 'no-such-kind' })]);
    const calls = installFetch(route(handler, applianceAccepts));

    await flushOutbox();

    // Nothing was POSTed onward — there was nowhere to POST it.
    expect(calls.some((call) => !call.url.startsWith(HUB_BASE))).toBe(false);
    expect(store.get('a')).toMatchObject({ status: 'needs_attention' });
  });

  it('flushes a kind registered at runtime', async () => {
    setNativeWindow();
    registerOutboxKind('test-note', '/api/test-notes');
    const { handler, store } = fakeSidecar([
      item({ id: 'a', seq: 1, kind: 'test-note', payload: { text: 'hi' } }),
    ]);
    const calls = installFetch(route(handler, applianceAccepts));

    await flushOutbox();

    expect(calls.find((call) => call.url === '/api/test-notes')?.body).toEqual({ text: 'hi' });
    expect(store.size).toBe(0);
  });

  it.each([
    ['reads a queue longer than one page', true, DRAIN_PAGE_SIZE + 1],
    ['sends each row once from a phone app that predates paging', false, DRAIN_PAGE_SIZE],
    ['and from one holding more than a page', false, DRAIN_PAGE_SIZE + 1],
  ])('%s, past rows that stay queued', async (_name, paging, mine) => {
    setNativeWindow();
    // Another account's rows fill the front of the queue and never leave it.
    const theirs = paging ? DRAIN_PAGE_SIZE : 0;
    const seed = Array.from({ length: theirs + mine }, (_, index) =>
      item({ id: `r${index}`, seq: index + 1, owner: index < theirs ? 'someone else' : null }),
    );
    const { handler, store } = fakeSidecar(seed, { paging });
    const calls = installFetch(route(handler, applianceAccepts));

    const summary = await flushOutbox();

    expect(summary).toMatchObject({ succeeded: mine, skipped: theirs, failed: 0 });
    expect(store.size).toBe(theirs);
    expect(calls.filter((call) => call.url === '/api/position')).toHaveLength(mine);
  });

  describe('location fixes go out in batches', () => {
    const fixes = (count: number) =>
      Array.from({ length: count }, (_, n) =>
        item({ id: `f${n}`, seq: n + 1, kind: 'positions', payload: { records: [{ n }] } }),
      );
    const sentBatches = (calls: RecordedCall[]) =>
      calls
        .filter((call) => call.url === '/api/v1/positions')
        .map((call) => (call.body as { records: { n: number }[] }).records.map((record) => record.n));
    /** Answers as the appliance does: 201, with what it refused listed by index. */
    const refusing =
      (refuse: (n: number) => boolean): Handler =>
      (call) => {
        const records = (call.body as { records?: { n: number }[] } | undefined)?.records ?? [];

        return jsonResponse(201, {
          ingested: 0,
          duplicate: 0,
          rejected: records.flatMap(({ n }, index) => (refuse(n) ? [{ index, reason: 'no' }] : [])),
        });
      };

    it.each([true, false])('in order, and off the queue together (batch delete: %s)', async (batchDelete) => {
      setNativeWindow();
      const { handler, store } = fakeSidecar(fixes(POSITION_BATCH_SIZE + 2), { batchDelete });
      const calls = installFetch(
        route(
          handler,
          refusing(() => false),
        ),
      );

      const summary = await flushOutbox();

      expect(summary).toMatchObject({ succeeded: POSITION_BATCH_SIZE + 2, failed: 0 });
      expect(sentBatches(calls).map((batch) => batch.length)).toEqual([POSITION_BATCH_SIZE, 2]);
      expect(sentBatches(calls).flat()).toEqual(fixes(POSITION_BATCH_SIZE + 2).map((_, n) => n));
      expect(store.size).toBe(0);
    });

    it('keeps a fix refused inside a 201, alone or in a batch', async () => {
      setNativeWindow();
      const { handler, store } = fakeSidecar(fixes(4));
      const calls = installFetch(
        route(
          handler,
          refusing((n) => n === 2),
        ),
      );

      expect(await flushOutbox()).toMatchObject({ succeeded: 3, failed: 1 });
      expect(sentBatches(calls)).toEqual([[0, 1, 2, 3], [2]]);
      expect([...store.values()]).toMatchObject([{ id: 'f2', status: 'pending', attempts: 1 }]);
    });

    it('parks only the invalid fix when it fails the whole batch', async () => {
      setNativeWindow();
      const { handler, store } = fakeSidecar(fixes(3));
      installFetch(
        route(handler, (call) =>
          JSON.stringify(call.body ?? null).includes('"n":1')
            ? jsonResponse(400, { message: 'Validation failed' })
            : refusing(() => false)(call),
        ),
      );

      expect(await flushOutbox()).toMatchObject({ succeeded: 2, failed: 1 });
      expect([...store.values()]).toMatchObject([{ id: 'f1', status: 'needs_attention' }]);
    });

    it('leaves the rest for later when everything is refused', async () => {
      setNativeWindow();
      const { handler, store } = fakeSidecar(fixes(POSITION_BATCH_SIZE * 2));
      const calls = installFetch(
        route(
          handler,
          refusing(() => true),
        ),
      );

      await flushOutbox();

      expect(store.size).toBe(POSITION_BATCH_SIZE * 2);
      expect(sentBatches(calls)).toHaveLength(1 + MAX_REFUSED_IN_A_ROW);
      expect([...store.values()].filter((row) => row.attempts > 0)).toHaveLength(MAX_REFUSED_IN_A_ROW);
    });

    it('spends no attempts on an unreachable appliance, and does not try every batch against it', async () => {
      setNativeWindow();
      const { handler, store } = fakeSidecar(fixes(POSITION_BATCH_SIZE * 3));
      const calls = installFetch(route(handler, () => jsonResponse(503, {})));

      await flushOutbox();

      expect(sentBatches(calls)).toHaveLength(1);
      expect([...store.values()].every((row) => row.attempts === 0 && row.status === 'pending')).toBe(true);
    });

    it('sends no batch when the drain aborts while its fixes are read', async () => {
      setNativeWindow();
      const controller = new AbortController();
      const { handler, store } = fakeSidecar(fixes(3));
      const calls = installFetch(
        route(
          (call) => {
            if (call.method === 'GET' && call.path === '/api/outbox/f2') {
              controller.abort();
            }

            return handler(call);
          },
          refusing(() => false),
        ),
      );

      expect(await flushOutbox({ signal: controller.signal })).toMatchObject({
        aborted: true,
        attempted: 0,
        failed: 0,
      });
      expect(sentBatches(calls)).toHaveLength(0);
      expect([...store.values()].every((row) => row.attempts === 0 && row.status === 'pending')).toBe(true);
      expect(store.size).toBe(3);
    });

    it('stops the row-at-a-time retry of a refused batch when the drain aborts', async () => {
      setNativeWindow();
      const controller = new AbortController();
      const { handler, store } = fakeSidecar(fixes(3));
      let readsOfF1 = 0;
      const calls = installFetch(
        route(
          (call) => {
            // The batch reads f1 once; the second read is its own retry.
            if (call.method === 'GET' && call.path === '/api/outbox/f1' && ++readsOfF1 === 2) {
              controller.abort();
            }

            return handler(call);
          },
          refusing((n) => n >= 1),
        ),
      );

      const summary = await flushOutbox({ signal: controller.signal });

      expect(summary).toMatchObject({ aborted: true, succeeded: 1, failed: 0 });
      // The batch, and no single-row retry after the abort.
      expect(sentBatches(calls)).toEqual([[0, 1, 2]]);
      expect(store.get('f1')).toMatchObject({ status: 'pending', attempts: 0 });
      expect(store.get('f2')).toMatchObject({ status: 'pending', attempts: 0 });
    });

    it('keeps every fix when a refusal names none of them', async () => {
      setNativeWindow();
      const { handler, store } = fakeSidecar(fixes(2));
      installFetch(route(handler, () => jsonResponse(201, { rejected: [{ index: 9, reason: 'unclear' }] })));

      await flushOutbox();

      expect(store.size).toBe(2);
    });
  });

  it('serializes: a second call joins the drain in flight instead of double-flushing', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar([item({ id: 'a', seq: 1 }), item({ id: 'b', seq: 2 })]);
    const calls = installFetch(route(handler, applianceAccepts));

    const [first, second] = await Promise.all([flushOutbox(), flushOutbox()]);

    expect(first).toBe(second);
    expect(first.attempted).toBe(2);

    // One drain means exactly one list request and one onward POST per item.
    expect(calls.filter((call) => call.path.startsWith('/api/outbox?status=pending'))).toHaveLength(1);
    expect(calls.filter((call) => call.url === '/api/position')).toHaveLength(2);
  });

  it('stops cleanly when the signal aborts (connection mode dropped mid-drain)', async () => {
    setNativeWindow();
    const controller = new AbortController();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 }), item({ id: 'b', seq: 2 })]);
    const calls = installFetch(
      route(handler, (call) => {
        // Abort after the first onward POST, mid-drain.
        if (call.url === '/api/position') {
          controller.abort();
        }

        return applianceAccepts(call);
      }),
    );

    const summary = await flushOutbox({ signal: controller.signal });

    expect(summary).toMatchObject({ attempted: 1, succeeded: 1, aborted: true });
    expect(calls.filter((call) => call.url === '/api/position')).toHaveLength(1);
    // The undrained item is untouched, not lost.
    expect(store.get('b')).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('abortBeforeSend: lets the follow-up send a row when the first drain aborts during its read', async () => {
    setNativeWindow();
    const controller = new AbortController();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    let followUp: Promise<FlushOutboxSummary> | undefined;
    const calls = installFetch(
      route((call) => {
        if (call.method === 'GET' && call.path === '/api/outbox/a' && !controller.signal.aborted) {
          controller.abort();
          followUp = flushOutbox();
        }

        return handler(call);
      }, applianceAccepts),
    );

    expect(await flushOutbox({ signal: controller.signal })).toMatchObject({
      aborted: true,
      attempted: 0,
      succeeded: 0,
    });
    expect(followUp).toBeDefined();
    expect(await followUp).toMatchObject({ aborted: false, attempted: 1, succeeded: 1 });
    expect(calls.filter((call) => call.url === '/api/position')).toHaveLength(1);
    expect(store.size).toBe(0);
  });

  it('runs a follow-up drain for a call that lands while the drain in flight is being aborted', async () => {
    setNativeWindow();
    const controller = new AbortController();
    const { handler, store } = fakeSidecar([
      item({ id: 'a', seq: 1 }),
      item({ id: 'b', seq: 2 }),
      item({ id: 'c', seq: 3 }),
    ]);
    let second: Promise<FlushOutboxSummary> | null = null;
    let third: Promise<FlushOutboxSummary> | null = null;
    const calls = installFetch(
      route(handler, (call) => {
        // The mode flickers after the first send: the running drain is aborted, and in
        // the same breath two triggers arrive (the mode coming back, a resume). Joining
        // the aborted drain used to swallow both — nothing drained b and c until the next
        // transition, which could be half an hour away.
        if (call.url === '/api/position' && second == null) {
          controller.abort();
          second = flushOutbox();
          third = flushOutbox();
        }

        return applianceAccepts(call);
      }),
    );

    const first = await flushOutbox({ signal: controller.signal });

    expect(first).toMatchObject({ attempted: 1, succeeded: 1, aborted: true });
    expect(second).not.toBeNull();
    // One follow-up, shared by every call that landed in the window.
    expect(third).toBe(second);

    const followUp = await second!;

    expect(followUp).toMatchObject({ attempted: 2, succeeded: 2, aborted: false });
    expect(calls.filter((call) => call.url === '/api/position')).toHaveLength(3);
    expect(store.size).toBe(0);
  });

  it('still joins a healthy drain: a follow-up is only for an aborted one', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar([item({ id: 'a', seq: 1 }), item({ id: 'b', seq: 2 })]);
    let joined: Promise<FlushOutboxSummary> | null = null;
    const calls = installFetch(
      route(handler, (call) => {
        if (call.url === '/api/position' && joined == null) {
          joined = flushOutbox({ signal: new AbortController().signal });
        }

        return applianceAccepts(call);
      }),
    );

    const first = await flushOutbox();

    expect(await joined!).toBe(first);
    expect(calls.filter((call) => call.path.startsWith('/api/outbox?status=pending'))).toHaveLength(1);
  });

  it('reports unavailable on web without attempting anything', async () => {
    setWindow({});
    const calls = installFetch(() => jsonResponse(200, {}));

    await expect(flushOutbox()).resolves.toEqual({
      attempted: 0,
      skipped: 0,
      succeeded: 0,
      failed: 0,
      unavailable: true,
      aborted: false,
    });
    expect(calls).toHaveLength(0);
  });
});

describe('outbox owner stamp: a capture only ever uploads to the account it was taken for', () => {
  it('stamps an enqueue with the signed-in key and server, and the stamp tells them apart', async () => {
    setNativeWindow();
    setApiBaseUrl('https://memory-a.example.com');
    const { handler, store } = fakeSidecar();
    installFetch(handler);

    await enqueueOutboxItem({ kind: 'position', payload: {} });
    const asA = outboxOwnerStamp();

    setApiKey('another-device-key');
    const otherKey = outboxOwnerStamp();
    setApiKey(DEVICE_KEY);
    setApiBaseUrl('https://memory-b.example.com');
    const otherServer = outboxOwnerStamp();

    expect([...store.values()][0].owner).toBe(asA);
    expect(asA).toContain('https://memory-a.example.com');
    expect(asA).not.toContain(DEVICE_KEY);
    expect(new Set([asA, otherKey, otherServer]).size).toBe(3);
  });

  it('queues nothing on a phone with nobody signed in', async () => {
    setNativeWindow();
    setApiKey(null);
    const { handler, store } = fakeSidecar();
    const calls = installFetch(handler);

    const result = await enqueueOutboxItem({ kind: 'position', payload: { lat: 1 } });

    expect(result).toMatchObject({ ok: false, reason: 'error' });
    expect(store.size).toBe(0);
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('leaves a row stamped for another account where it is: not sent, no attempt spent', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([
      item({ id: 'theirs', seq: 1, owner: 'https://memory.example.com 00000000000000' }),
    ]);
    const calls = installFetch(route(handler, applianceAccepts));

    const summary = await flushOutbox();

    expect(summary).toMatchObject({ attempted: 0, skipped: 1, succeeded: 0, failed: 0 });
    expect(calls.some((call) => !call.url.startsWith(HUB_BASE))).toBe(false);
    // Not even its payload was read.
    expect(calls.some((call) => call.path === '/api/outbox/theirs')).toBe(false);
    expect(store.get('theirs')).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('sends a row stamped for this session, and one queued before stamping existed', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([
      item({ id: 'mine', seq: 1, owner: outboxOwnerStamp(), payload: { n: 1 } }),
      item({ id: 'legacy', seq: 2, owner: null, payload: { n: 2 } }),
    ]);
    const calls = installFetch(route(handler, applianceAccepts));

    const summary = await flushOutbox();

    expect(summary).toMatchObject({ attempted: 2, skipped: 0, succeeded: 2 });
    expect(calls.filter((call) => call.url === '/api/position').map((call) => call.body)).toEqual([
      { n: 1 },
      { n: 2 },
    ]);
    expect(store.size).toBe(0);
  });

  it('sends nothing at all with nobody signed in', async () => {
    setNativeWindow();
    setApiKey(null);
    const { handler, store } = fakeSidecar([item({ id: 'legacy', seq: 1, owner: null })]);
    const calls = installFetch(route(handler, applianceAccepts));

    const summary = await flushOutbox();

    expect(summary).toMatchObject({ attempted: 0, skipped: 1 });
    expect(calls.some((call) => !call.url.startsWith(HUB_BASE))).toBe(false);
    expect(store.get('legacy')).toMatchObject({ attempts: 0 });
  });

  it('re-checks right before sending: a sign-out while the row is read keeps it home', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1, owner: outboxOwnerStamp() })]);
    const calls = installFetch(
      route((call) => {
        if (call.method === 'GET' && call.path === '/api/outbox/a') {
          // The session ends between the list and the send.
          setApiKey(null);
        }

        return handler(call);
      }, applianceAccepts),
    );

    const summary = await flushOutbox();

    expect(summary).toMatchObject({ attempted: 0, skipped: 1 });
    expect(calls.some((call) => !call.url.startsWith(HUB_BASE))).toBe(false);
    expect(store.get('a')).toMatchObject({ attempts: 0 });
  });
});

/** A localStorage stand-in, for the ledger of which account each stamp was made under. */
function memoryStorage(): Storage {
  const values = new Map<string, string>();

  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
    setItem: (key: string, value: string) => {
      values.set(key, String(value));
    },
  };
}

/** {@link setNativeWindow}, plus a localStorage. Returns the storage. */
function setNativeWindowWithStorage(storage: Storage = memoryStorage()): Storage {
  setNativeWindow();
  Object.assign((globalThis as GlobalWithWindow).window as object, { localStorage: storage });

  return storage;
}

/** An appliance that answers `me` as `accountFor(the key the request carried)` and takes every send. */
function applianceAs(accountFor: (key: string | undefined) => string | null): Handler {
  return (call) => {
    if (call.url.endsWith('/api/graphql')) {
      const id = accountFor(call.headers['x-api-key']);

      return jsonResponse(200, { data: { me: id ? { id } : null } });
    }

    return applianceAccepts(call);
  };
}

describe('outbox owner ledger: a new key for the same account picks up what the old one queued', () => {
  it("sends the rows queued under the account's earlier key, once that key is gone", async () => {
    setNativeWindowWithStorage();
    const { handler, store } = fakeSidecar();
    const calls = installFetch(
      route(
        handler,
        applianceAs(() => 'account-1'),
      ),
    );

    // Online under the first key: Memory says whose it is.
    await flushOutbox();
    const firstStamp = outboxOwnerStamp();

    // Offline, two notes queue under that key. Then "Sign out everywhere" revokes it, and the
    // phone signs in again as the same account on the same Memory.
    store.set('a', item({ id: 'a', seq: 1, owner: firstStamp, payload: { n: 1 } }));
    store.set('b', item({ id: 'b', seq: 2, owner: firstStamp, payload: { n: 2 } }));
    setApiKey('second-key-same-account');
    calls.length = 0;

    const summary = await flushOutbox();

    expect(calls.find((call) => call.path === '/api/outbox/owner')?.body).toEqual({
      from: [firstStamp],
      to: outboxOwnerStamp(),
    });
    expect(summary).toMatchObject({ attempted: 2, succeeded: 2, skipped: 0 });
    expect(calls.filter((call) => call.url === '/api/position').map((call) => call.body)).toEqual([
      { n: 1 },
      { n: 2 },
    ]);
    expect(store.size).toBe(0);

    // The old key is settled: later drains neither ask Memory again nor call the sidecar.
    calls.length = 0;
    await flushOutbox();
    expect(calls.some((call) => call.url.endsWith('/api/graphql'))).toBe(false);
    expect(calls.some((call) => call.path === '/api/outbox/owner')).toBe(false);
  });

  it("never moves another account's rows onto this one", async () => {
    setNativeWindowWithStorage();
    const { handler, store } = fakeSidecar();
    const calls = installFetch(
      route(
        handler,
        applianceAs((key) => (key === DEVICE_KEY ? 'account-1' : 'account-2')),
      ),
    );

    await flushOutbox();
    const firstStamp = outboxOwnerStamp();
    store.set('theirs', item({ id: 'theirs', seq: 1, owner: firstStamp }));

    setApiKey('someone-elses-key');
    calls.length = 0;
    const summary = await flushOutbox();

    expect(calls.some((call) => call.path === '/api/outbox/owner')).toBe(false);
    expect(summary).toMatchObject({ attempted: 0, skipped: 1 });
    expect(store.get('theirs')).toMatchObject({ owner: firstStamp, attempts: 0 });
  });

  it('never moves rows queued for the same account on a different Memory', async () => {
    setNativeWindowWithStorage();
    setApiBaseUrl('https://memory-a.example.com');
    const { handler, store } = fakeSidecar();
    const calls = installFetch(
      route(
        handler,
        applianceAs(() => 'account-1'),
      ),
    );

    await flushOutbox();
    const onA = outboxOwnerStamp();
    store.set('for-a', item({ id: 'for-a', seq: 1, owner: onA }));

    setApiBaseUrl('https://memory-b.example.com');
    setApiKey('key-on-b');
    calls.length = 0;
    await flushOutbox();

    expect(calls.some((call) => call.path === '/api/outbox/owner')).toBe(false);
    expect(store.get('for-a')).toMatchObject({ owner: onA });
  });

  it('records nothing when Memory does not say whose the key is', async () => {
    const storage = setNativeWindowWithStorage();
    const { handler, store } = fakeSidecar();
    const calls = installFetch(
      route(
        handler,
        applianceAs(() => null),
      ),
    );

    await flushOutbox();
    store.set('a', item({ id: 'a', seq: 1, owner: outboxOwnerStamp() }));
    const firstStamp = outboxOwnerStamp();
    setApiKey('second-key');
    calls.length = 0;
    await flushOutbox();

    expect(storage.length).toBe(0);
    expect(calls.some((call) => call.path === '/api/outbox/owner')).toBe(false);
    expect(store.get('a')).toMatchObject({ owner: firstStamp });
  });

  it('keeps trying while the sidecar predates the route, without holding up the drain', async () => {
    setNativeWindowWithStorage();
    const { handler, store } = fakeSidecar([], { reassign: false });
    const calls = installFetch(
      route(
        handler,
        applianceAs(() => 'account-1'),
      ),
    );

    await flushOutbox();
    const firstStamp = outboxOwnerStamp();
    store.set('old', item({ id: 'old', seq: 1, owner: firstStamp }));
    setApiKey('second-key');

    await flushOutbox();
    calls.length = 0;
    const summary = await flushOutbox();

    expect(calls.filter((call) => call.path === '/api/outbox/owner')).toHaveLength(1);
    expect(summary).toMatchObject({ attempted: 0, skipped: 1 });
    expect(store.get('old')).toMatchObject({ owner: firstStamp });
  });

  it('sign-out forgets every recorded key along with the rows', async () => {
    const storage = setNativeWindowWithStorage();
    const { handler } = fakeSidecar();
    installFetch(
      route(
        handler,
        applianceAs(() => 'account-1'),
      ),
    );

    await flushOutbox();
    expect(storage.length).toBe(1);

    setApiKey(null);
    await clearOutboxAfterSignOut();

    expect(storage.length).toBe(0);
  });
});

describe('sign-out and the outbox', () => {
  it('clears every row through DELETE /api/outbox', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([
      item({ id: 'a', seq: 1 }),
      item({ id: 'b', seq: 2, status: 'needs_attention' }),
    ]);
    const calls = installFetch(handler);

    await expect(clearOutbox()).resolves.toEqual({ ok: true, value: 2 });
    expect(store.size).toBe(0);
    expect(calls.find((call) => call.method === 'DELETE')?.path).toBe('/api/outbox');
  });

  it('drains under the outgoing account before the key goes, then settles what it owes', async () => {
    setNativeWindow();
    resetIngestFinishState();
    const { handler, store } = fakeSidecar([
      item({ id: 'a', seq: 1, kind: 'positions', owner: outboxOwnerStamp(), payload: { records: [] } }),
    ]);
    const calls = installFetch(route(handler, applianceAccepts));

    await drainOutboxBeforeSignOut();

    const onward = calls.filter((call) => !call.url.startsWith(HUB_BASE));
    expect(onward.map((call) => call.url)).toEqual(['/api/v1/positions', '/api/v1/ingest/finish']);
    expect(onward.every((call) => call.headers['x-api-key'] === DEVICE_KEY)).toBe(true);
    expect(store.size).toBe(0);
  });

  it('spends no attempt on a send that failed only because the appliance was out of reach', async () => {
    setNativeWindow();
    const { handler, store } = fakeSidecar([
      item({ id: 'offline', seq: 1, owner: outboxOwnerStamp() }),
      item({ id: 'refused', seq: 2, owner: outboxOwnerStamp() }),
    ]);
    const calls = installFetch(
      route(handler, (call) => {
        if (call.body?.note === 'refused') {
          return jsonResponse(400, { message: 'Bad Request' });
        }

        throw new TypeError('Failed to fetch');
      }),
    );

    await drainOutboxBeforeSignOut();

    // Both were tried. The offline one is left exactly as it was, so a sign-out the person
    // then cancels costs it nothing; a refusal that will never pass is still recorded.
    expect(calls.filter((call) => call.url === '/api/position')).toHaveLength(2);
    expect(store.get('offline')).toMatchObject({ status: 'pending', attempts: 0, lastError: null });
    expect(store.get('refused')).toMatchObject({ status: 'needs_attention', attempts: 1 });
  });

  it('counts every row sign-out would delete, including ones this session cannot send', async () => {
    setNativeWindow();
    const mine = outboxOwnerStamp();
    const { handler } = fakeSidecar([
      item({ id: 'waiting', seq: 1, owner: mine }),
      item({ id: 'parked', seq: 2, owner: mine, status: 'needs_attention', attempts: 5 }),
      item({ id: 'older-build', seq: 3, owner: null }),
      // Queued under a key the phone no longer has. Sign-out deletes it too, so the person is
      // asked about it rather than have it vanish.
      item({ id: 'earlier-key', seq: 4, owner: 'https://memory.example.com 00000000000000' }),
    ]);
    installFetch(handler);

    await expect(countUnsentBeforeSignOut()).resolves.toBe(4);
  });

  it('counts nothing where there is no queue to read', async () => {
    setWindow({});
    setApiKey(DEVICE_KEY);
    const calls = installFetch(() => jsonResponse(500));

    await expect(countUnsentBeforeSignOut()).resolves.toBe(0);
    expect(calls).toHaveLength(0);

    // A sidecar that does not answer is not a reason to hold sign-out either.
    setNativeWindow();
    await expect(countUnsentBeforeSignOut()).resolves.toBe(0);
  });

  it('gives up on the drain at the deadline instead of holding sign-out open', async () => {
    setNativeWindow();
    const { handler } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    let answer: (response: Response) => void = () => {};

    // An appliance that never answers on its own.
    const hung = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    installFetch(route(handler, () => hung as unknown as Response));

    const started = Date.now();
    await drainOutboxBeforeSignOut(50);

    expect(Date.now() - started).toBeLessThan(2_000);

    // Let the abandoned drain finish, so the next test does not join it.
    answer(jsonResponse(201, {}));
    await flushOutbox();
  });

  it('after sign-out, nothing queued and no enrichment owed is left for the next account', async () => {
    setNativeWindow();
    oweIngestFinish(['reverse_position']);
    const { handler, store } = fakeSidecar([item({ id: 'a', seq: 1 })]);
    installFetch(route(handler, applianceAccepts));

    setApiKey(null);
    await clearOutboxAfterSignOut();

    expect(store.size).toBe(0);

    // The next account signs in: there is no finish left to send on the old one's behalf.
    // Forced, so the debounce cannot be what keeps it quiet.
    setApiKey('next-account-key');
    const calls = installFetch(route(handler, applianceAccepts));
    await settleIngestFinish({ force: true });
    expect(calls.some((call) => call.url === '/api/v1/ingest/finish')).toBe(false);
  });

  it('a send still in flight when sign-out clears leaves no enrichment owed to the next account', async () => {
    setNativeWindow();
    resetIngestFinishState();
    const { handler } = fakeSidecar([
      item({ id: 'a', seq: 1, kind: 'positions', owner: outboxOwnerStamp(), payload: { records: [] } }),
    ]);

    let answer: (response: Response) => void = () => {};

    let sent: () => void = () => {};

    const posted = new Promise<void>((resolve) => {
      sent = resolve;
    });
    // The appliance accepts the row, but only answers once sign-out has run, and refuses
    // anything that arrives without a key.
    installFetch(
      route(handler, (call) => {
        if (!call.headers['x-api-key']) {
          return jsonResponse(401, { error: 'unauthorized' });
        }

        sent();

        return new Promise<Response>((resolve) => {
          answer = resolve;
        }) as unknown as Response;
      }),
    );

    const drained = flushOutbox();
    await posted;

    setApiKey(null);
    await clearOutboxAfterSignOut();
    answer(jsonResponse(201, {}));
    await drained;

    setApiKey('next-account-key');
    const calls = installFetch(route(handler, applianceAccepts));
    await settleIngestFinish({ force: true });
    expect(calls.some((call) => call.url === '/api/v1/ingest/finish')).toBe(false);
  });
});

describe('isPermanentFlushFailure', () => {
  it('treats a plain 4xx as permanent', () => {
    expect(isPermanentFlushFailure(new FetchJsonError(400, 'Bad Request'))).toBe(true);
    expect(isPermanentFlushFailure(new FetchJsonError(422, 'Unprocessable'))).toBe(true);
  });

  it('treats repairable/timing 4xx as transient', () => {
    for (const status of [401, 403, 408, 425, 429]) {
      expect(isPermanentFlushFailure(new FetchJsonError(status, 'nope'))).toBe(false);
    }
  });

  it('treats 5xx and non-HTTP errors as transient', () => {
    expect(isPermanentFlushFailure(new FetchJsonError(500, 'Server Error'))).toBe(false);
    expect(isPermanentFlushFailure(new TypeError('Failed to fetch'))).toBe(false);
    expect(isPermanentFlushFailure('not even an error')).toBe(false);
  });
});
