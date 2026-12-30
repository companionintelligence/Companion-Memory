import { describe, expect, it, vi } from 'vitest';

import { browserDrop, unreadableFileEntry } from './browserDrop.fixture';
import { collectDroppedFiles } from './collectDroppedFiles';

/**
 * A `FileSystemFileEntry` stand-in — what `webkitGetAsEntry()` hands back for a
 * dropped file, whether loose or inside a walked directory.
 */
function fileEntry(name: string, fullPath: string, content: string) {
  return {
    isFile: true as const,
    isDirectory: false as const,
    name,
    fullPath,
    file: (ok: (file: File) => void) => ok(new File([content], name)),
  };
}

/**
 * A `FileSystemDirectoryEntry` stand-in whose reader answers in PAGES — the
 * real Chromium API never hands back a directory's children in one call, and
 * `readDirectoryEntries` has to keep calling `readEntries` until it gets an
 * empty batch. `pages` is consumed one array per call; running past the end
 * (or an explicit trailing `[]`) is what ends the walk.
 */
function dirEntry(name: string, fullPath: string, pages: unknown[][]) {
  let call = 0;

  return {
    isFile: false as const,
    isDirectory: true as const,
    name,
    fullPath,
    createReader: () => ({
      readEntries: (ok: (entries: unknown[]) => void) => {
        const batch = pages[call] ?? [];

        call += 1;
        ok(batch);
      },
    }),
  };
}

function dataTransferOf(entries: unknown[], files: File[] = []): DataTransfer {
  return {
    items: entries.map((entry) => ({ webkitGetAsEntry: () => entry })),
    files,
  } as unknown as DataTransfer;
}

describe('collectDroppedFiles', () => {
  it('drops a 0-byte directory placeholder that would break FormData', async () => {
    const folder = new File([], 'chatgpt-export');
    const dataTransfer = {
      items: [],
      files: [folder],
    } as unknown as DataTransfer;

    await expect(collectDroppedFiles(dataTransfer)).resolves.toEqual([]);
  });

  it('keeps a real empty file that has a type', async () => {
    const empty = new File([], 'notes.txt', { type: 'text/plain' });
    const dataTransfer = {
      items: [],
      files: [empty],
    } as unknown as DataTransfer;

    await expect(collectDroppedFiles(dataTransfer)).resolves.toEqual([empty]);
  });

  describe('walking a dropped folder', () => {
    it('recurses into subdirectories, giving every file its full relative path', async () => {
      // Three pages for the root reader (two batches of real children, then the
      // empty batch that ends the walk) proves readDirectoryEntries' pump loop
      // does not stop after the first page.
      const conversations = fileEntry('conversations.json', '/chatgpt-export/conversations.json', '{}');
      const avatar = fileEntry('avatar.png', '/chatgpt-export/media/avatar.png', 'binary');
      const mediaDir = dirEntry('media', '/chatgpt-export/media', [[avatar], []]);
      const rootDir = dirEntry('chatgpt-export', '/chatgpt-export', [[conversations], [mediaDir], []]);

      const files = await collectDroppedFiles(dataTransferOf([rootDir]));

      expect(files.map((file) => file.name)).toEqual(['conversations.json', 'avatar.png']);
      expect(files.map((file) => file.webkitRelativePath)).toEqual([
        'chatgpt-export/conversations.json',
        'chatgpt-export/media/avatar.png',
      ]);
      expect(files[0].size).toBe(2); // '{}'
    });

    it('strips only the leading slash from a top-level file, not a directory prefix that is not there', async () => {
      const lone = fileEntry('export.zip', '/export.zip', 'zip-bytes');

      const files = await collectDroppedFiles(dataTransferOf([lone]));

      expect(files).toHaveLength(1);
      expect(files[0].webkitRelativePath).toBe('export.zip');
    });

    it('walks every top-level item dropped together, files and directories alike', async () => {
      const readme = fileEntry('README.txt', '/README.txt', 'read me');
      const nested = fileEntry('data.json', '/export/data.json', '{}');
      const exportDir = dirEntry('export', '/export', [[nested], []]);

      const files = await collectDroppedFiles(dataTransferOf([readme, exportDir]));

      expect(files.map((file) => file.webkitRelativePath)).toEqual(['README.txt', 'export/data.json']);
    });

    it('skips an item with no filesystem entry rather than falling back to a 0-byte placeholder', async () => {
      // Chromium hands back `null` from webkitGetAsEntry for some drag sources
      // (e.g. plain text). One real file entry alongside it must still walk —
      // and because SOMETHING was walked, the 0-byte-placeholder fallback in
      // `files` must not run over it.
      const real = fileEntry('export.zip', '/export.zip', 'zip-bytes');
      const dataTransfer = {
        items: [{ webkitGetAsEntry: () => null }, { webkitGetAsEntry: () => real }],
        files: [new File([], 'unrelated-placeholder')],
      } as unknown as DataTransfer;

      const files = await collectDroppedFiles(dataTransfer);

      expect(files.map((file) => file.name)).toEqual(['export.zip']);
    });
  });

  describe('a drop the browser empties as soon as the handler yields', () => {
    /** Reads a drop as the page does: the browser closes it before the first wait is over. */
    async function readDrop(dropped: Parameters<typeof browserDrop>[0]) {
      const { dataTransfer, close } = browserDrop(dropped);
      const unreadable = vi.fn<(path: string) => void>();
      const reading = collectDroppedFiles(dataTransfer, unreadable);

      close();

      return {
        paths: (await reading).map((file) => file.webkitRelativePath || file.name),
        unreadable: unreadable.mock.calls.map(([path]) => path),
      };
    }

    /** What a folder's reader answers in Chromium: at most 100 entries per call, then an empty batch. */
    function pagesOf(entries: unknown[]): unknown[][] {
      const pages: unknown[][] = [];

      for (let at = 0; at < entries.length; at += 100) {
        pages.push(entries.slice(at, at + 100));
      }

      return [...pages, []];
    }

    it('takes every file, not only the first', async () => {
      const names = ['takeout-001.zip', 'takeout-002.zip', 'takeout-003.zip'];

      const { paths, unreadable } = await readDrop(
        names.map((name) => ({ entry: fileEntry(name, `/${name}`, 'zip-bytes') })),
      );

      expect(paths).toEqual(names);
      expect(unreadable).toEqual([]);
    });

    it('takes files and folders dropped together, and all of a folder with more than 100 entries', async () => {
      const photoNames = Array.from({ length: 250 }, (_, index) => `photo-${index}.jpg`);
      const photos = photoNames.map((name) => fileEntry(name, `/photos/${name}`, 'jpg-bytes'));
      const chat = fileEntry('chat.txt', '/whatsapp/chat.txt', 'hello');

      const { paths, unreadable } = await readDrop([
        { entry: fileEntry('first.zip', '/first.zip', 'zip-bytes') },
        { entry: dirEntry('photos', '/photos', pagesOf(photos)) },
        { entry: dirEntry('whatsapp', '/whatsapp', pagesOf([chat])) },
        { entry: fileEntry('last.zip', '/last.zip', 'zip-bytes') },
      ]);

      expect(paths).toHaveLength(253);
      expect(paths).toEqual([
        'first.zip',
        ...photoNames.map((name) => `photos/${name}`),
        'whatsapp/chat.txt',
        'last.zip',
      ]);
      expect(unreadable).toEqual([]);
    });

    it('takes a file that is not on disk along with one that is', async () => {
      // An attachment dragged out of a mail program has no entry, only a File.
      const attachment = new File(['pdf-bytes'], 'ticket.pdf', { type: 'application/pdf' });

      const { paths, unreadable } = await readDrop([
        { entry: fileEntry('export.zip', '/export.zip', 'zip-bytes') },
        { file: attachment },
      ]);

      expect(paths).toEqual(['export.zip', 'ticket.pdf']);
      expect(unreadable).toEqual([]);
    });

    it('keeps the rest and names what it could not read', async () => {
      const locked = dirEntry('locked', '/export/locked', []);

      locked.createReader = () => ({
        readEntries: (_ok: unknown, err?: (error: DOMException) => void) =>
          err?.(new DOMException('A directory could not be read', 'NotReadableError')),
      });

      const { paths, unreadable } = await readDrop([
        { entry: fileEntry('good.zip', '/good.zip', 'zip-bytes') },
        { entry: unreadableFileEntry('moved.zip', '/moved.zip') },
        {
          entry: dirEntry('export', '/export', [
            [
              unreadableFileEntry('secret.db', '/export/secret.db'),
              locked,
              fileEntry('notes.json', '/export/notes.json', '{}'),
            ],
            [],
          ]),
        },
        { entry: fileEntry('also-good.zip', '/also-good.zip', 'zip-bytes') },
      ]);

      expect(paths).toEqual(['good.zip', 'export/notes.json', 'also-good.zip']);
      expect(unreadable).toEqual(['moved.zip', 'export/secret.db', 'export/locked']);
    });

    it('names a file the browser lists but does not hand over', async () => {
      const { paths, unreadable } = await readDrop([
        { entry: fileEntry('good.zip', '/good.zip', 'zip-bytes') },
        { file: new File([], 'gone.mbox') },
        {},
      ]);

      expect(paths).toEqual(['good.zip']);
      expect(unreadable).toEqual(['gone.mbox', 'an item without a name']);
    });

    it('does not count dragged text that came along with a file', async () => {
      const { paths, unreadable } = await readDrop([
        { kind: 'string' },
        { entry: fileEntry('export.zip', '/export.zip', 'zip-bytes') },
        { kind: 'string' },
      ]);

      expect(paths).toEqual(['export.zip']);
      expect(unreadable).toEqual([]);
    });
  });

  it('names a folder it has to leave out when the browser only lists files', async () => {
    const zip = new File(['zip-bytes'], 'export.zip');
    const folder = new File([], 'chatgpt-export');
    const unreadable = vi.fn();

    const files = await collectDroppedFiles({ files: [folder, zip] } as unknown as DataTransfer, unreadable);

    expect(files).toEqual([zip]);
    expect(unreadable.mock.calls).toEqual([['chatgpt-export']]);
  });

  it('fails when nothing in the drop could be read', async () => {
    const { dataTransfer } = browserDrop([
      { entry: unreadableFileEntry('a.zip', '/a.zip') },
      { entry: unreadableFileEntry('b.zip', '/b.zip') },
    ]);

    await expect(collectDroppedFiles(dataTransfer)).rejects.toThrow('could not be read');
  });
});
