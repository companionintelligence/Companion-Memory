import { useSyncExternalStore } from 'react';

import { currentOutboxOwner, getApiBaseUrl, isNativePlatform } from '@ci/common';
import { jwtDecode } from 'jwt-decode';

import type { MemoryUploadOptions } from './memoryUpload';

/**
 * The captures on this device that Memory does not have yet: photos, videos, recordings and files
 * saved from the Capture sheet. `memoryUploadQueue.ts` puts one here before its upload starts and
 * takes it out once Memory has accepted it, so what is left waits for the next try.
 *
 * In IndexedDB, which takes the files themselves and has no small limit on their size. The phone's
 * encrypted outbox holds JSON only. A failed write rejects, and the capture then has only the one
 * upload it was made with.
 */
const DATABASE = 'ci-waiting-uploads';
const STORE = 'uploads';

/** A browser that never answers `open` must not hold up an upload that worked. */
const OPEN_TIMEOUT_MS = 5_000;

/**
 * Where versions before this store kept captures of up to 2 MB, and never sent them. They did not
 * write down whose they were, nor delete them at sign-out, so on a shared device a capture here may
 * be somebody else's. It stays here until the person who is signed in saves or deletes it.
 */
const EARLIER_STORAGE_KEY = 'ci.memoryUploadQueue.v1';

/** Whose capture it is, so that it never goes to the next account that signs in on this device. */
export interface UploadOwner {
  /** The Memory it was made for. Empty for the one that serves this page. */
  origin: string;
  /** The account there. Null while Memory has not named it yet. */
  account: string | null;
  /** The device key it was made under (`outboxOwnerStamp`). Null for a browser session. */
  stamp: string | null;
}

export interface WaitingUpload {
  id: string;
  createdAt: string;
  owner: UploadOwner;
  options: Omit<MemoryUploadOptions, 'authToken'>;
  files: File[];
  /** How often Memory has answered with an error that may pass. */
  tries?: number;
  /** What Memory said when it turned the capture down. Not sent again until the person asks. */
  refused?: string;
}

/** A capture as versions before this store left it in localStorage. */
export interface EarlierUpload {
  id: string;
  createdAt: string;
  options: Omit<MemoryUploadOptions, 'authToken'>;
  files: Array<{ name: string; type: string; lastModified: number; base64: string }>;
}

/** Whose a capture made now is, or null when nobody is signed in. */
export function currentOwner(authToken?: string | null): UploadOwner | null {
  const origin = getApiBaseUrl();
  const key = currentOutboxOwner();

  if (key) {
    return { origin, ...key };
  }

  try {
    return authToken ? { origin, account: jwtDecode<{ sub: string }>(authToken).sub, stamp: null } : null;
  } catch {
    return null;
  }
}

/** Whether `current` may be sent a capture of `owner`: the same account on the same Memory. */
export function sameOwner(owner: UploadOwner, current: UploadOwner | null): boolean {
  if (current?.origin !== owner.origin) {
    return false;
  }

  // The key stands in for the account only where Memory had not named the account yet.
  return owner.account != null
    ? owner.account === current.account
    : owner.stamp != null && owner.stamp === current.stamp;
}

export interface WaitingUploadCounts {
  /** Sent without being asked, once Memory can be reached. */
  waiting: number;
  /** Turned down by Memory: sent again, or deleted, when the person asks. */
  refused: number;
  /** What Memory said about the last one it turned down. */
  reason: string | null;
  /** Waiting for a confirmed owner on this device. */
  others: number;
  /** Left by an earlier version, nobody knows by whom: sent, or deleted, when the person asks. */
  unowned: Array<Pick<EarlierUpload, 'id' | 'createdAt'>>;
}

const NOTHING: WaitingUploadCounts = { waiting: 0, refused: 0, reason: null, others: 0, unowned: [] };

let counts = NOTHING;
/** The browser session the counts are for. An app has a device key instead. */
let session: string | null = null;
const listeners = new Set<() => void>();

/** Run `action` in one transaction and resolve with its request's result once it is committed. */
function transact<T>(
  mode: IDBTransactionMode,
  action: (uploads: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DATABASE, 1);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('This device did not open its storage.'));
    }, OPEN_TIMEOUT_MS);

    opening.onupgradeneeded = () => {
      opening.result.createObjectStore(STORE, { keyPath: 'id' });
    };

    opening.onerror = () => {
      clearTimeout(timer);
      reject(opening.error);
    };

    opening.onsuccess = () => {
      clearTimeout(timer);
      const database = opening.result;

      // Rejecting the promise cannot cancel indexedDB.open(). A late write
      // could otherwise restore a capture or clear a new account's queue.
      if (timedOut) {
        database.close();

        return;
      }

      try {
        const transaction = database.transaction(STORE, mode);
        const request = action(transaction.objectStore(STORE));

        // Committed, not merely requested: a full disk fails the commit.
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
      } catch (error) {
        reject(error);
      } finally {
        // Waits for the transaction above to end.
        database.close();
      }
    };
  });
}

/** The captures an earlier version left behind ({@link EARLIER_STORAGE_KEY}). */
export function readEarlierUploads(): EarlierUpload[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(EARLIER_STORAGE_KEY) ?? '[]');

    return Array.isArray(parsed) ? (parsed as EarlierUpload[]) : [];
  } catch {
    return [];
  }
}

/** Delete one of them, from this device and for good. */
export function forgetEarlierUpload(id: string): Promise<void> {
  const rest = readEarlierUploads().filter((upload) => upload.id !== id);

  if (rest.length === 0) {
    localStorage.removeItem(EARLIER_STORAGE_KEY);
  } else {
    localStorage.setItem(EARLIER_STORAGE_KEY, JSON.stringify(rest));
  }

  return refreshWaitingUploadCounts();
}

async function readCounts(): Promise<WaitingUploadCounts> {
  const uploads = await transact<WaitingUpload[]>('readonly', (store) => store.getAll()).catch(() => []);
  // Refusal messages can contain private filenames. Use the same positive match as
  // the sender, including while a replacement device key is still being identified.
  const current = currentOwner(session);
  const own = uploads.filter((upload) => sameOwner(upload.owner, current));
  const refused = own.filter((upload) => upload.refused != null);

  return {
    waiting: own.length - refused.length,
    refused: refused.length,
    reason: refused.at(-1)?.refused ?? null,
    others: uploads.length - own.length,
    unowned: readEarlierUploads().map(({ id, createdAt }) => ({ id, createdAt })),
  };
}

/** Count for the account of this browser session, now that it has signed in or out. */
export function countWaitingUploadsFor(authToken: string | null): Promise<void> {
  session = authToken;
  // Clear the previous account's reason before waiting on IndexedDB.
  publishCounts(NOTHING);

  return refreshWaitingUploadCounts();
}

function publishCounts(next: WaitingUploadCounts): void {
  if (JSON.stringify(next) !== JSON.stringify(counts)) {
    counts = next;
    listeners.forEach((listener) => listener());
  }
}

/** Read the counts again and tell the screens that show them. */
export async function refreshWaitingUploadCounts(): Promise<void> {
  publishCounts(await readCounts());
}

export async function addWaitingUpload(upload: WaitingUpload): Promise<void> {
  if (isNativePlatform()) {
    // Ask the phone not to clear it when space runs low. Not in a browser, where asking can put a
    // question on the screen.
    void navigator.storage?.persist?.().catch(() => undefined);
  }

  await transact('readwrite', (uploads) => uploads.put(upload));
  await refreshWaitingUploadCounts();
}

/** Oldest first: an id starts with the time it was made. */
export function waitingUploadIds(): Promise<string[]> {
  return transact('readonly', (uploads) => uploads.getAllKeys() as IDBRequest<string[]>);
}

export function getWaitingUpload(id: string): Promise<WaitingUpload | undefined> {
  return transact('readonly', (uploads) => uploads.get(id));
}

export async function changeWaitingUpload(id: string, change: Partial<WaitingUpload>): Promise<void> {
  await transact('readwrite', (uploads) => {
    const found: IDBRequest<WaitingUpload | undefined> = uploads.get(id);

    // Only while it is there: signing out may have deleted it in the meantime.
    found.onsuccess = () => {
      if (found.result) {
        uploads.put({ ...found.result, ...change });
      }
    };

    return found;
  });
  await refreshWaitingUploadCounts();
}

export async function removeWaitingUpload(id: string): Promise<void> {
  await transact('readwrite', (uploads) => uploads.delete(id));
  await refreshWaitingUploadCounts();
}

async function forEachRefused(action: (id: string) => Promise<void>): Promise<void> {
  const owner = currentOwner(session);
  if (!owner) {
    return;
  }

  for (const id of await waitingUploadIds()) {
    const upload = await getWaitingUpload(id);

    // A session switch while reading must not redirect an earlier Delete or Retry.
    if (!sameOwner(owner, currentOwner(session))) {
      return;
    }

    if (upload?.refused != null && sameOwner(upload.owner, owner)) {
      await action(id);
    }
  }
}

/** Put the captures Memory turned down back among the ones that are sent. */
export function retryRefusedUploads(): Promise<void> {
  return forEachRefused((id) => changeWaitingUpload(id, { refused: undefined }));
}

/** Delete the captures Memory turned down, from this device and for good. */
export function deleteRefusedUploads(): Promise<void> {
  return forEachRefused(removeWaitingUpload);
}

/** How many captures signing out would delete, which are all of them, whoever made them. */
export async function countWaitingUploads(): Promise<number> {
  const { waiting, refused, others, unowned } = await readCounts();

  return waiting + refused + others + unowned.length;
}

/**
 * Sign-out: nothing of the account that leaves stays on the device, and nothing of it can go to the
 * next one. Never rejects, so a storage that does not answer cannot keep anyone signed in.
 */
export async function clearWaitingUploads(): Promise<void> {
  try {
    localStorage.removeItem(EARLIER_STORAGE_KEY);
    await transact('readwrite', (uploads) => uploads.clear());
  } catch {
    // Nothing kept, or storage that is blocked.
  }

  await refreshWaitingUploadCounts();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  void refreshWaitingUploadCounts();

  return () => listeners.delete(listener);
}

/** What waits on this device, for a screen that says so. */
export function useWaitingUploads(): WaitingUploadCounts {
  return useSyncExternalStore(subscribe, () => counts);
}
