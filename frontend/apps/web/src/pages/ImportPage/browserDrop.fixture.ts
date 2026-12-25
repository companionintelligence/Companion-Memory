/** One dropped thing, and what the browser hands over for it while the drop is open. */
interface DroppedItem {
  /** From `webkitGetAsEntry()`. Left out for something that is not a file on disk, such as a mail attachment. */
  entry?: unknown;
  /** From `getAsFile()`. */
  file?: File;
  /** `string` is dragged text or a link, which some programs send along with a file. */
  kind?: 'file' | 'string';
}

/**
 * A drop as a browser holds it: open while the event handler runs, and empty
 * from the moment the handler yields. After `close()` both lists are empty and
 * every item answers null, without an error.
 *
 * A plain object keeps answering, so it cannot tell code that takes the whole
 * drop in time from code that takes only the first item.
 */
export function browserDrop(dropped: readonly DroppedItem[]): {
  dataTransfer: DataTransfer;
  close: () => void;
} {
  let open = true;

  const items = dropped.map(({ entry, file, kind = 'file' }) => ({
    kind,
    webkitGetAsEntry: () => (open ? (entry ?? null) : null),
    getAsFile: () => (open ? (file ?? null) : null),
  }));

  const dataTransfer = {
    types: ['Files'],
    get items() {
      return open ? items : [];
    },
    get files() {
      return open ? dropped.flatMap(({ file }) => file ?? []) : [];
    },
  };

  return {
    dataTransfer: dataTransfer as unknown as DataTransfer,
    close: () => {
      open = false;
    },
  };
}

/** What `webkitGetAsEntry()` hands back for a file that was moved, or that this person may not open. */
export function unreadableFileEntry(name: string, fullPath: string) {
  return {
    isFile: true as const,
    isDirectory: false as const,
    name,
    fullPath,
    file: (_ok: unknown, err: (error: DOMException) => void) =>
      err(new DOMException('A requested file could not be read', 'NotReadableError')),
  };
}
