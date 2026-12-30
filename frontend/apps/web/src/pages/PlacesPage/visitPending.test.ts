import { webcrypto } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Visit, VisitFile } from './visitImport';
import { pendingVisitSlot } from './visitPending';

const server = 'https://example.invalid';
const account = 'owner-test-id';
const session = '01921234-1111-7345-8c09-97f13456abcd';
const token = (sub = account, sid = session, rev = 1) =>
  'eyJhbGciOiJIUzI1NiJ9.' +
  btoa(JSON.stringify({ sub, sid, rev })).replace(/=+$/, '') +
  '.' +
  'sig'.repeat(16);
const slot = () => pendingVisitSlot(server, account, token());
const visit = (n: number): Visit => ({
  visitId: String(n).repeat(32),
  revision: 1,
  roomId: 'a'.repeat(32),
  placeId: 'b'.repeat(32),
  roomName: 'Private room',
  placeName: 'Private place',
  aligned: false,
  frameId: null,
  observedAt: '2025-01-0' + n + 'T00:00:00Z',
  objects: [],
});
const pair: VisitFile = { schema: 'companion.visits.v1', visits: [visit(1), visit(2)] };
const changed: VisitFile = { schema: pair.schema, visits: [visit(1), visit(3)] };

type Stored = { key: CryptoKey; createdAt: number; box: ArrayBuffer; ticket: string };

// jsdom lacks IndexedDB. Serialize the transaction callbacks, and expose a
// failed commit separately from successful requests. Crypto remains real.
const rows = new Map<string, Stored>();
let abortCommit = false;
function open() {
  const request = {
    onsuccess: () => {},
    result: {
      close: () => {},
      transaction: () => {
        const draft = new Map(rows);
        const keys = [...draft.keys()];
        const scan = {
          result: null as null | { key: string; value: Stored; delete: () => boolean; continue: () => void },
          onsuccess: () => {},
        };
        const advance = () => {
          const key = keys.shift();
          scan.result = key
            ? { key, value: draft.get(key)!, delete: () => draft.delete(key), continue: advance }
            : null;
          scan.onsuccess();
        };

        const tx = {
          onabort: () => {},
          oncomplete: () => {},
          objectStore: () => ({
            add(value: Stored, key: string) {
              if (draft.has(key)) {
                throw new Error('duplicate');
              }

              draft.set(key, value);
            },
            delete: (key: string) => draft.delete(key),
            openCursor: () => scan,
          }),
        };
        queueMicrotask(() => {
          advance();
          if (abortCommit) {
            tx.onabort();

            return;
          }

          rows.clear();
          draft.forEach((value, key) => rows.set(key, value));
          tx.oncomplete();
        });

        return tx;
      },
    },
  };
  queueMicrotask(() => request.onsuccess());

  return request;
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('indexedDB', { open });
  abortCommit = false;
  rows.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('approved pending visit pair', () => {
  it('recovers the approved body after JWT rotation with the same session and no readable identifiers', async () => {
    const ticket = await pendingVisitSlot('', account, token()).stage(pair);
    expect(ticket).toBeTruthy();
    expect(await pendingVisitSlot(location.origin, account, token(account, session, 2)).read()).toEqual({
      ticket,
      pair,
    });
    const [[name, row]] = [...rows];
    expect(row.key.extractable).toBe(false);
    expect(row.key.algorithm.name).toBe('AES-GCM');
    for (const value of [
      location.origin,
      account,
      session,
      token(),
      pair.visits[0].roomName,
      pair.visits[0].visitId,
    ]) {
      expect(JSON.stringify([name, row])).not.toContain(value);
    }
  });

  it('binds to the server, account and exact login even when a record is copied', async () => {
    const ticket = await slot().stage(pair);
    const [[original, record]] = [...rows];
    for (const other of [
      pendingVisitSlot('', account, token()),
      pendingVisitSlot(server, 'another', token('another')),
      pendingVisitSlot(server, account, token(account, session.replace('abcd', 'ffff'))),
    ]) {
      expect(await other.read()).toBeNull();
      await other.clear(ticket!);
      expect(await other.stage(changed)).toBeTruthy();
      const key = [...rows.keys()].find((k) => k !== original)!;
      rows.set(key, record);
      expect(await other.read()).toBeNull();
      rows.delete(key);
    }

    expect(await slot().read()).toEqual({ ticket, pair });
  });

  it('requires matching signed-in account and stable session claim', async () => {
    for (const jwt of ['invalid', token('another'), token(account, ''), token(account, 'not-a-session')]) {
      expect(await pendingVisitSlot(server, account, jwt).stage(pair)).toBeNull();
    }

    expect(rows.size).toBe(0);
  });

  it('refuses concurrent overwrite and ignores a stale clear after a new approval', async () => {
    const results = await Promise.all([slot().stage(pair), slot().stage(changed)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const prior = (await slot().read())!;
    expect(await slot().stage(prior.pair)).toBeNull();
    expect(await slot().clear(prior.ticket)).toBe(true);
    expect(await slot().clear(prior.ticket)).toBe(true);
    const ticket = await slot().stage(pair);
    expect(ticket).not.toBe(prior.ticket);
    expect(await slot().clear(prior.ticket)).toBe(true);
    expect(await slot().read()).toEqual({ ticket, pair });
  });

  it('rejects tampering with ciphertext, approval time and ticket', async () => {
    await slot().stage(pair);
    const [[name, record]] = [...rows];
    for (const edit of [
      { box: new ArrayBuffer(32) },
      { createdAt: record.createdAt - 1000 },
      { ticket: 'changed' },
    ]) {
      rows.set(name, { ...record, ...edit });
      expect(await slot().read()).toBeNull();
    }
  });

  it('enforces a fixed 24-hour deadline and sweeps on access by a different login', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const ticket = await slot().stage(pair);
    clock.mockReturnValue(now + 86_399_999);
    expect(await slot().read()).toEqual({ ticket, pair });
    clock.mockReturnValue(now + 86_400_000);
    await pendingVisitSlot(server, 'other', token('other')).read();
    expect(rows.size).toBe(0);
    expect(await slot().read()).toBeNull();
  });

  it('reports failed commits and unavailable storage without a plaintext fallback', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    abortCommit = true;
    expect(await slot().stage(pair)).toBeNull();
    expect(rows.size).toBe(0);
    abortCommit = false;
    const ticket = await slot().stage(pair);
    abortCommit = true;
    expect(await slot().clear(ticket!)).toBe(false);
    expect(rows.size).toBe(1);
    vi.stubGlobal('indexedDB', undefined);
    expect(await slot().read()).toBeNull();
    expect(await slot().stage(pair)).toBeNull();
    expect(await slot().clear(ticket!)).toBe(false);
    expect(writes).not.toHaveBeenCalled();
  });
});
