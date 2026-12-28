import { jwtDecode } from 'jwt-decode';

import { visitFile, type VisitFile } from './visitImport';

const domain = 'companion.visits.pending.v1';
const store = 'approvals';
const lifetime = 24 * 60 * 60 * 1000;

type Sealed = {
  createdAt: number;
  ticket: string;
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  box: ArrayBuffer;
};
type Pending = { pair: VisitFile; ticket: string };

function current(createdAt: number) {
  const age = Date.now() - createdAt;

  return Number.isSafeInteger(createdAt) && age >= 0 && age < lifetime;
}

// Keep cleanup, collision detection, add and compare-and-delete in a single
// readwrite transaction. No async crypto inside it. Report success only after
// commit, including when the browser refuses to clone a CryptoKey or runs out
// of space. An old tab cannot remove a later approval.
function transact<T>(
  slot: string,
  action: (records: IDBObjectStore, existing?: Sealed) => T,
): Promise<T | null> {
  return new Promise((resolve) => {
    const request = indexedDB.open(domain, 1);
    let transaction: IDBTransaction | undefined;
    let done = false;
    const finish = (value: T | null) => {
      done = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      finish(null);
      try {
        transaction?.abort();
      } catch {
        // May have already finished.
      }
    }, 5000);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
    request.onerror = request.onblocked = () => finish(null);
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (done) {
          return;
        }

        const tx = db.transaction(store, 'readwrite');
        transaction = tx;
        const records = tx.objectStore(store);
        let existing: Sealed | undefined;
        let result: T | null = null;
        tx.oncomplete = () => finish(result);
        tx.onabort = () => finish(null);
        const scan = records.openCursor();
        scan.onsuccess = () => {
          const cursor = scan.result;
          if (!cursor) {
            try {
              result = action(records, existing);
            } catch {
              // Some browsers reject structured cloning of a non-exportable key.
              tx.abort();
            }

            return;
          }

          const item = cursor.value as Sealed;
          if (!current(item?.createdAt)) {
            cursor.delete();
          } else if (cursor.key === slot) {
            existing = item;
          }

          cursor.continue();
        };
      } catch {
        finish(null);
      } finally {
        // IDB waits for outstanding transactions before closing the connection.
        db.close();
      }
    };
  });
}

function algorithm(slot: string, { iv, createdAt, ticket }: Omit<Sealed, 'key' | 'box'>) {
  return {
    name: 'AES-GCM',
    iv,
    additionalData: new TextEncoder().encode(JSON.stringify([domain, slot, createdAt, ticket])),
  };
}

// Decode for cache partitioning only. The server still verifies every session.
export function visitSessionIdentity(bearer: string) {
  if (!/^[\w-]+\.[\w-]+\.[\w-]{43,}$/.test(bearer)) {
    return null;
  }

  try {
    const { sub, sid } = jwtDecode<{ sub?: string; sid?: string }>(bearer);
    if (
      typeof sub !== 'string' ||
      !sub ||
      typeof sid !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[47][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(sid)
    ) {
      return null;
    }

    return { sub, sid };
  } catch {
    return null;
  }
}

// Call only after /session authenticated this bearer and returned the account.
// Decoding a JWT never grants access. Its stable session ID scopes the cache
// across access-token rotation, while a new login gets a different slot.
// This is trusted, opt-in device storage: same-origin code can use a stored
// non-exportable key. No bearer, user ID or review contents are stored in clear.
export function pendingVisitSlot(server: string, account: string, bearer: string) {
  async function scoped<T>(action: (slot: string) => Promise<T>): Promise<T | null> {
    try {
      const identity = visitSessionIdentity(bearer);
      if (!identity || identity.sub !== account) {
        return null;
      }

      const { sid } = identity;
      const origin = window.location.origin;
      const context = JSON.stringify([domain, origin, server || origin, account, sid]);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(context));

      return await action(btoa(String.fromCharCode(...new Uint8Array(digest))));
    } catch {
      // No fallback to plaintext or a less narrowly scoped slot.
      return null;
    }
  }

  return {
    read: (): Promise<Pending | null> =>
      scoped(async (slot) => {
        const item = await transact(slot, (_, existing) => existing);
        if (!item || !item.ticket || item.key.extractable !== false || !current(item.createdAt)) {
          return null;
        }

        const bytes = await crypto.subtle.decrypt(algorithm(slot, item), item.key, item.box);
        const pair = visitFile.parse(JSON.parse(new TextDecoder().decode(bytes)));

        return current(item.createdAt) ? { pair, ticket: item.ticket } : null;
      }),
    stage: (pair: VisitFile): Promise<string | null> =>
      scoped(async (slot) => {
        const bytes = new TextEncoder().encode(JSON.stringify(visitFile.parse(pair)));
        const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
          'encrypt',
          'decrypt',
        ]);
        const header = {
          ticket: crypto.randomUUID(),
          createdAt: Date.now(),
          iv: crypto.getRandomValues(new Uint8Array(12)),
        };
        const box = await crypto.subtle.encrypt(algorithm(slot, header), key, bytes);

        return transact(slot, (records, existing) => {
          if (existing || !current(header.createdAt)) {
            return null;
          }

          records.add({ ...header, key, box }, slot);

          return header.ticket;
        });
      }),
    async clear(ticket: string): Promise<boolean> {
      return (
        (await scoped((slot) =>
          transact(slot, (records, existing) => {
            if (ticket && existing?.ticket === ticket) {
              records.delete(slot);
            }

            return true;
          }),
        )) === true
      );
    },
  };
}
