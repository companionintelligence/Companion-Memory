/**
 * An in-memory IndexedDB, which jsdom does not have: one database, stores keyed by `id`. As in a
 * browser, transactions run one after another, end once no request is pending, and leave nothing
 * behind when they abort.
 */

type Row = { id: string };

interface FakeRequest<T> {
  result: T;
  onsuccess: (() => void) | null;
}

export interface FakeIndexedDb {
  /** For `vi.stubGlobal('indexedDB', …)`. */
  factory: IDBFactory;
  /** While true, a transaction that wrote aborts, as it does on a full disk. */
  full: boolean;
}

export function fakeIndexedDb(): FakeIndexedDb {
  const stores = new Map<string, Map<string, Row>>();
  let lastTransaction: Promise<void> = Promise.resolve();

  function transaction(name: string) {
    let rows = new Map<string, Row>();
    let pending = 0;
    let wrote = false;
    let end = () => {};

    const turn = lastTransaction.then(() => {
      rows = new Map(stores.get(name));
    });

    lastTransaction = new Promise((resolve) => {
      end = resolve;
    });

    const ended = {
      error: null as DOMException | null,
      oncomplete: null as (() => void) | null,
      onabort: null as (() => void) | null,
    };

    const settle = () => {
      if (wrote && fake.full) {
        ended.error = new DOMException('The disk is full.', 'QuotaExceededError');
        ended.onabort?.();
      } else {
        stores.set(name, rows);
        ended.oncomplete?.();
      }

      end();
    };

    function ask<T>(answer: () => T, writes = false): FakeRequest<T> {
      const request: FakeRequest<T> = { result: undefined as T, onsuccess: null };

      wrote ||= writes;
      pending += 1;
      void turn.then(() => {
        request.result = answer();
        request.onsuccess?.();
        pending -= 1;

        if (pending === 0) {
          settle();
        }
      });

      return request;
    }

    const sorted = () => [...rows.keys()].sort();

    return Object.assign(ended, {
      objectStore: () => ({
        put: (row: Row) => ask(() => rows.set(row.id, row) && row.id, true),
        delete: (id: string) => ask(() => void rows.delete(id), true),
        clear: () => ask(() => rows.clear(), true),
        get: (id: string) => ask(() => rows.get(id)),
        getAll: () => ask(() => sorted().map((id) => rows.get(id))),
        getAllKeys: () => ask(sorted),
      }),
    });
  }

  function open() {
    const opening = {
      result: {
        createObjectStore: (name: string) => stores.set(name, new Map()),
        transaction,
        close: () => {},
      },
      onupgradeneeded: null as (() => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };

    queueMicrotask(() => {
      if (stores.size === 0) {
        opening.onupgradeneeded?.();
      }

      opening.onsuccess?.();
    });

    return opening;
  }

  const fake: FakeIndexedDb = { factory: { open } as unknown as IDBFactory, full: false };

  return fake;
}
