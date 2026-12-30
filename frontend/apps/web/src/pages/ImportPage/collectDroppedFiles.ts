/**
 * Turn a drop into real Files, including a dropped folder.
 *
 * `dataTransfer.files` is the file list. On Chromium, dropping a folder often
 * puts a single 0-byte directory placeholder there — appending that to
 * FormData is what surfaces as "Failed to fetch". The items list has
 * `webkitGetAsEntry()`, which walks the tree and yields the actual files with
 * a relative path the upload can reconstruct.
 */

interface FileSystemFileEntryLike {
  isFile: true;
  isDirectory: false;
  name: string;
  fullPath: string;
  file: (ok: (file: File) => void, err?: (error: DOMException) => void) => void;
}

interface FileSystemDirectoryReaderLike {
  readEntries: (ok: (entries: FileSystemEntryLike[]) => void, err?: (error: DOMException) => void) => void;
}

interface FileSystemDirectoryEntryLike {
  isFile: false;
  isDirectory: true;
  name: string;
  fullPath: string;
  createReader: () => FileSystemDirectoryReaderLike;
}

type FileSystemEntryLike = FileSystemFileEntryLike | FileSystemDirectoryEntryLike;

function withRelativePath(file: File, relativePath: string): File {
  if (file.webkitRelativePath === relativePath) {
    return file;
  }

  try {
    Object.defineProperty(file, 'webkitRelativePath', { value: relativePath, configurable: true });
  } catch {
    // Some browsers freeze the property; the filename still uploads.
  }

  return file;
}

function relativeFromFullPath(fullPath: string): string {
  return fullPath.replace(/^\/+/, '');
}

function readFile(entry: FileSystemFileEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file((file) => resolve(withRelativePath(file, relativeFromFullPath(entry.fullPath))), reject);
  });
}

function readDirectoryEntries(dir: FileSystemDirectoryEntryLike): Promise<FileSystemEntryLike[]> {
  const reader = dir.createReader();
  const all: FileSystemEntryLike[] = [];

  const pump = (): Promise<FileSystemEntryLike[]> =>
    new Promise((resolve, reject) => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(all);

          return;
        }

        all.push(...batch);
        resolve(pump());
      }, reject);
    });

  return pump();
}

/** Reads one entry. What cannot be read goes to `onError`, and the rest of the walk carries on. */
async function collectEntry(
  entry: FileSystemEntryLike,
  into: File[],
  onError: (path: string, error: unknown) => void,
): Promise<void> {
  let children: FileSystemEntryLike[] = [];

  try {
    if (entry.isFile) {
      into.push(await readFile(entry));
    } else {
      children = await readDirectoryEntries(entry);
    }
  } catch (error) {
    onError(relativeFromFullPath(entry.fullPath), error);
  }

  for (const child of children) {
    await collectEntry(child, into, onError);
  }
}

function entryOf(item: DataTransferItem): FileSystemEntryLike | null {
  const getter = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntryLike | null })
    .webkitGetAsEntry;

  if (typeof getter !== 'function') {
    return null;
  }

  return getter.call(item);
}

/**
 * Take everything out of a drop. This must not wait for anything: the browser
 * empties the drop as soon as its event handler yields, and from then on every
 * item answers null and `files` is empty, without an error.
 *
 * Falls back to `files` when the browser has no directory entries.
 */
function takeDropped(dataTransfer: DataTransfer): Array<FileSystemEntryLike | File> {
  const taken = Array.from(dataTransfer.items ?? []).flatMap((item) => {
    const entry = entryOf(item);

    if (entry) {
      return entry;
    }

    // Text and links are not files. Some programs send them along with one.
    if (item.kind !== 'file') {
      return [];
    }

    // An attachment dragged out of a mail program is a File without an entry.
    return item.getAsFile() ?? new File([], 'an item without a name');
  });

  return taken.length > 0 ? taken : Array.from(dataTransfer.files ?? []);
}

/**
 * Walk a drop. Call it from the drop handler itself, before anything is awaited.
 *
 * One item that cannot be read does not cost the others: it is left out and its
 * path goes to `onUnreadable`, so that the person can be told. Rejects only when
 * nothing in the drop could be read.
 */
export async function collectDroppedFiles(
  dataTransfer: DataTransfer | null,
  onUnreadable?: (path: string) => void,
): Promise<File[]> {
  if (!dataTransfer) {
    return [];
  }

  const walked: File[] = [];
  let failure: unknown;

  for (const dropped of takeDropped(dataTransfer)) {
    if ('isFile' in dropped) {
      await collectEntry(dropped, walked, (path, error) => {
        failure ??= error;
        onUnreadable?.(path);
      });
    } else if (dropped.size > 0 || dropped.type !== '') {
      walked.push(dropped);
    } else {
      // Never send a 0-byte directory placeholder — that is the "Failed to fetch"
      // path when someone drops a folder on Chromium.
      onUnreadable?.(dropped.name);
    }
  }

  if (walked.length === 0 && failure != null) {
    throw failure;
  }

  return walked;
}
