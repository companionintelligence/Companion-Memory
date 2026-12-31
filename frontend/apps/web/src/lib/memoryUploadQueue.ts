import {
  adoptEarlierOutboxRows,
  applianceWritesBlocked,
  currentOutboxOwner,
  FetchJsonError,
  hasNotificationPermission,
  isPermanentFlushFailure,
  memorySignInEnded,
  OUTBOX_MAX_ATTEMPTS,
  scheduleLocalNotification,
} from '@ci/common';

import type { File as FileData } from '@/api/types';

import { uploadFilesToMemory, type MemoryUploadOptions } from './memoryUpload';
import {
  addWaitingUpload,
  changeWaitingUpload,
  currentOwner,
  forgetEarlierUpload,
  getWaitingUpload,
  readEarlierUploads,
  refreshWaitingUploadCounts,
  removeWaitingUpload,
  sameOwner,
  waitingUploadIds,
  type EarlierUpload,
} from './waitingUploads';

/** The upload did not go through, but the capture is kept and is sent again without being asked. */
export class UploadWaitingError extends Error {
  constructor(cause: unknown) {
    super('Not saved to Memory yet. It is kept on this device and sent again.', { cause });
    this.name = 'UploadWaitingError';
  }
}

/**
 * Serial Memory ingest that is not tied to a React tree. Closing Capture (or
 * leaving the page) does not abort the POST, and every capture is kept on the
 * device (`waitingUploads.ts`) until Memory has accepted it, so one made while
 * Memory is away, or cut off when the app closed, goes out later through
 * {@link rehydrateMemoryUploadQueue}.
 */
let tail: Promise<unknown> = Promise.resolve();
let jobSequence = 0;
// Tabs share IndexedDB, but their counters start at zero independently. Keep the
// sortable time and sequence prefix and give each writer its own suffix.
const writerId = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);

/**
 * Captures whose first upload has not ended yet: the resend leaves them alone. Another open tab
 * reads it from the lock each of them holds until then, which has the capture's id for a name.
 */
const inHand = new Set<string>();

/** The captures that any open tab has in hand. Pages served over plain HTTP have no locks. */
async function inHandAnywhere(): Promise<Set<string | undefined>> {
  const locks = await navigator.locks?.query();

  return new Set([...inHand, ...(locks?.held ?? []).map(({ name }) => name)]);
}

export function enqueueMemoryUpload(files: File[], options: MemoryUploadOptions = {}): Promise<FileData[]> {
  if (files.length === 0) {
    return Promise.resolve([]);
  }

  jobSequence += 1;
  // Sorts in the order the captures were made, which is the order they are sent in.
  const id = `upload-${Date.now()}-${String(jobSequence).padStart(5, '0')}-${writerId}`;
  const { authToken, ...keptOptions } = options;
  const owner = currentOwner(authToken);

  inHand.add(id);

  const kept = owner
    ? addWaitingUpload({ id, createdAt: new Date().toISOString(), owner, options: keptOptions, files }).then(
        () => true,
        () => false,
      )
    : Promise.resolve(false);

  const job = tail
    .then(() => {
      // Behind a long upload, this account can have signed out and the next one signed in.
      if (owner && !sameOwner(owner, currentOwner(authToken))) {
        throw new Error('The account this was saved for is no longer signed in.');
      }

      return uploadFilesToMemory(files, options);
    })
    .then(
      async (uploaded) => {
        if (await kept) {
          // Left behind by a failed delete, it is sent once more, and Memory knows the file by its hash.
          await removeWaitingUpload(id).catch(() => undefined);
        }

        return uploaded;
      },
      async (error: unknown) => {
        if (!(await kept)) {
          throw error;
        }

        throw (await keepForLater(id, error)) ? new UploadWaitingError(error) : error;
      },
    )
    .finally(() => inHand.delete(id));

  const ended = job.catch(() => undefined);

  tail = ended;
  void navigator.locks?.request(id, () => ended);

  return job.then(async (uploaded) => {
    try {
      await notifyIfBackgrounded(files);
    } catch {
      // Ingest already succeeded; a notification failure must not surface as a failed save.
    }

    return uploaded;
  });
}

/**
 * Note a failed try on the kept capture `id`. True when it will be sent again without being asked.
 * Memory's own "no" ends that, and so does the last of {@link OUTBOX_MAX_ATTEMPTS} errors in a row:
 * the capture stays, with the reason, until the person tries again or deletes it. Without an answer,
 * or with one about the sign-in, or while Memory restarts, nothing is held against the capture.
 */
async function keepForLater(id: string, error: unknown): Promise<boolean> {
  const upload = await getWaitingUpload(id).catch(() => undefined);

  // Deleted in the meantime, by signing out.
  if (!upload) {
    return false;
  }

  if (!(error instanceof FetchJsonError) || isSignInFailure(error) || isRestarting(error)) {
    return true;
  }

  const tries = (upload.tries ?? 0) + 1;
  const refused = isPermanentFlushFailure(error) || tries >= OUTBOX_MAX_ATTEMPTS;

  await changeWaitingUpload(id, refused ? { tries: 0, refused: error.message } : { tries }).catch(
    () => undefined,
  );

  return !refused;
}

function isSignInFailure(error: unknown): boolean {
  return error instanceof FetchJsonError && (error.status === 401 || error.status === 403);
}

/**
 * What a proxy answers while Memory behind it is down or starting. Not 504: there Memory did get the
 * capture and took too long over it, which can be the capture's fault every time.
 */
function isRestarting(error: FetchJsonError): boolean {
  return error.status === 502 || error.status === 503;
}

/**
 * Send the captures that still wait on this device, oldest first, and resolve with what Memory
 * accepted. `WaitingUploadSender` calls it when the app starts, when Memory can be reached again,
 * after a sign-in and when the app comes back into view.
 */
export function rehydrateMemoryUploadQueue(authToken?: string | null): Promise<FileData[][]> {
  const job = tail.then(() => inOneTab(() => sendWaiting(authToken)));

  tail = job.catch(() => undefined);

  return job;
}

/**
 * Two open tabs that sent the same capture at the same moment would give Memory two copies. A tab
 * that finds another one sending leaves it to that tab. Waiting for it would hold up a new capture
 * of this tab for as long as the other one's upload takes.
 */
async function inOneTab(work: () => Promise<FileData[][]>): Promise<FileData[][]> {
  return navigator.locks
    ? navigator.locks.request('ci-waiting-uploads', { ifAvailable: true }, (lock) => (lock ? work() : []))
    : work();
}

async function sendWaiting(authToken?: string | null): Promise<FileData[][]> {
  const sent: FileData[][] = [];

  if (currentOutboxOwner()?.account === null) {
    // Has Memory name the account of this key, which is asked once for each key.
    await adoptEarlierOutboxRows();
    // Refused captures remain on the device after an owner is confirmed.
    await refreshWaitingUploadCounts();
  }

  const owner = currentOwner(authToken);

  if (!owner) {
    return sent;
  }

  const ids = await waitingUploadIds().catch(() => []);
  const beingSent = await inHandAnywhere();

  for (const id of ids) {
    const upload = await getWaitingUpload(id).catch(() => undefined);

    // Asked again for each capture: a dropped connection or a sign-out can come in between.
    if (memorySignInEnded() || applianceWritesBlocked()) {
      break;
    }

    if (
      !upload ||
      upload.refused != null ||
      beingSent.has(id) ||
      !sameOwner(upload.owner, currentOwner(authToken))
    ) {
      continue;
    }

    try {
      sent.push(await uploadFilesToMemory(upload.files, { ...upload.options, authToken }));
    } catch (error) {
      await keepForLater(id, error);

      if (isSignInFailure(error)) {
        break;
      }

      continue;
    }

    await removeWaitingUpload(id).catch(() => undefined);
  }

  return sent;
}

/**
 * Save a capture that an earlier version left in localStorage to the account that is signed in now.
 * Only when the person asks: that version did not write down whose it is. Rejects, and leaves the
 * capture where it is, when it cannot be read or there is no room to keep it until it is sent.
 */
export async function saveEarlierUpload(id: string, authToken?: string | null): Promise<void> {
  const upload = readEarlierUploads().find((earlier) => earlier.id === id);
  const owner = currentOwner(authToken);

  if (!upload || !owner) {
    throw new Error('Nothing to save, or nobody to save it for.');
  }

  const { createdAt, options, files } = upload;

  await addWaitingUpload({ id, createdAt, owner, options, files: files.map(earlierFile) });
  await forgetEarlierUpload(id);
  await rehydrateMemoryUploadQueue(authToken);
}

function earlierFile({ name, type, lastModified, base64 }: EarlierUpload['files'][number]): File {
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));

  return new File([bytes], name, { type, lastModified });
}

async function notifyIfBackgrounded(files: File[]): Promise<void> {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
    return;
  }

  if (!(await hasNotificationPermission())) {
    return;
  }

  const label = files.length === 1 ? files[0].name : `${files.length} files`;

  await scheduleLocalNotification('Saved to Memory', label);
}

/** Test seam: wait for the current chain without exposing `tail`. */
export function flushMemoryUploadQueue(): Promise<void> {
  return tail.then(
    () => undefined,
    () => undefined,
  );
}
