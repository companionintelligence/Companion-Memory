import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogSource } from '../useImportApi';
import { zipFilesStore } from '../zipStore';

import { ExportStep } from './ExportStep';
import type { ExportEntry } from './sources';

/**
 * The export card's contract with the backend: an upload becomes one
 * unpack+parse run PER DROP — parse now, push at Sync — labeled so History can
 * say what it was.
 */

const uploadFile = vi.fn(
  async (
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    into?: { folder: string; dropId?: string },
  ) => {
    // A mid-flight progress event, so the live row has something to render.
    onProgress?.(Math.max(1, Math.floor(file.size / 2)), Math.max(file.size, 1));

    return into == null
      ? { dropId: `drop-${file.name}`, originalFilename: file.name }
      : { dropId: into.dropId ?? `drop-${into.folder}`, originalFilename: into.folder };
  },
);
const startRun = vi.fn(async (dropId: string) => ({ id: `run-${dropId}`, stages: [] }));
const listUploads = vi.fn(
  async (): Promise<{ dropId: string; originalFilename: string; expiresAt: string | null }[]> => [],
);

const scanInbox = vi.fn(
  async (): Promise<{
    available: boolean;
    reason?: string;
    inboxDir: string;
    displayDir: string;
    units: never[];
    skippedSymlinks: number;
    truncated: boolean;
  }> => ({
    available: true,
    inboxDir: '/var/lib/ci-import/inbox',
    displayDir: '/var/lib/ci-import/inbox',
    units: [],
    skippedSymlinks: 0,
    truncated: false,
  }),
);

const API = {
  ready: true,
  uploadFile,
  listUploads,
  startRun,
  scanInbox,
};

/** What "drop these" drops. */
let toDrop: File[] = [];

vi.mock('../useImportApi', () => ({
  useImportApi: () => API,
}));

vi.mock('../zipStore', () => ({
  zipFilesStore: vi.fn(async (files: File[], onProgress?: (done: number, total: number) => void) => {
    onProgress?.(files.length, files.length);

    return new File(['zip'], 'chatgpt-export.zip');
  }),
}));

vi.mock('./LiveRunList', () => ({
  LiveRunList: ({ runIds }: { runIds: readonly string[] }) => (
    <>
      {runIds.map((id) => (
        <div key={id}>pipeline for {id}</div>
      ))}
    </>
  ),
}));

vi.mock('../DropZone', () => ({
  DropZone: ({ onFiles, label }: { onFiles: (files: File[]) => void; label?: string }) => (
    <>
      <button
        type="button"
        onClick={() => onFiles([new File(['x'], 'spotify.zip'), new File(['y'], 'spotify-extended.zip')])}
      >
        {label ?? 'drop'}
      </button>
      <button
        type="button"
        onClick={() => onFiles(Array.from({ length: 60 }, (_, i) => new File(['x'], `part-${i}.mp4`)))}
      >
        drop many
      </button>
      <button
        type="button"
        onClick={() =>
          onFiles([
            new File(['a'], 'PXL_001.jpg'),
            new File(['b'], 'spotify.zip'),
            new File(['c'], 'PXL_002.jpg'),
            new File(['d'], 'VID_003.mp4'),
          ])
        }
      >
        drop photos
      </button>
      <button type="button" onClick={() => onFiles(toDrop)}>
        drop these
      </button>
      <button
        type="button"
        onClick={() => {
          const conversations = new File(['{}'], 'conversations.json');

          Object.defineProperty(conversations, 'webkitRelativePath', {
            value: 'chatgpt-export/conversations.json',
          });
          onFiles([conversations]);
        }}
      >
        drop folder
      </button>
    </>
  ),
}));

function catalogSource(overrides: Partial<CatalogSource> & { id: string }): CatalogSource {
  return {
    title: overrides.id,
    blurb: 'blurb',
    ecosystem: 'music',
    category: 'audio',
    acquisition: 'web-export',
    wait: 'days',
    steps: ['Ask for the export.', 'Upload it here.'],
    importer: overrides.id,
    importerReady: true,
    ...overrides,
  };
}

const SPOTIFY = {
  kind: 'service',
  key: 'spotify',
  source: catalogSource({ id: 'spotify', title: 'Spotify' }),
  importers: ['spotify'],
} satisfies ExportEntry;

const NOT_READY = {
  kind: 'service',
  key: 'deezer',
  source: catalogSource({ id: 'deezer', title: 'Deezer', importerReady: false }),
  importers: ['deezer'],
} satisfies ExportEntry;

function renderStep(overrides: Partial<Parameters<typeof ExportStep>[0]> = {}) {
  const onIndex = vi.fn();
  const onRunsStarted = vi.fn();
  const onFinish = vi.fn();

  render(
    <ExportStep
      entries={[SPOTIFY, NOT_READY]}
      index={0}
      runsByEntry={new Map()}
      onRunsStarted={onRunsStarted}
      onIndex={onIndex}
      onBackToPick={vi.fn()}
      onFinish={onFinish}
      {...overrides}
    />,
  );

  return { onIndex, onRunsStarted, onFinish };
}

describe('ExportStep', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows where in the walk this card sits', () => {
    renderStep();

    expect(screen.getByText(/Service 1 of 2/)).toBeInTheDocument();
  });

  it('badges how the export is obtained beside how long it takes', () => {
    renderStep();

    // The fixture is a days-wait web-export: both chips, human words.
    expect(screen.getByText('Takes a day or more')).toBeInTheDocument();
    expect(screen.getByText('Web export')).toBeInTheDocument();
  });

  it('leads the card with the service’s logo when one exists', () => {
    renderStep();

    // spotify has a mapped logo; the img is decorative (empty alt), so it is
    // found by src rather than by role.
    expect(document.querySelector('img[src="/import-logos/spotify.svg"]')).not.toBeNull();
  });

  it('renders the expected format and the notes, which most guides carry', () => {
    renderStep({
      entries: [
        {
          ...SPOTIFY,
          source: {
            ...SPOTIFY.source,
            expectedFormat: 'A zip containing StreamingHistory*.json files.',
            notes: ['The extended history arrives separately, weeks later.'],
          },
        },
      ],
    });

    expect(screen.getByRole('heading', { name: /expected format/i })).toBeInTheDocument();
    expect(screen.getByText(/StreamingHistory\*\.json/)).toBeInTheDocument();
    expect(screen.getByText(/extended history arrives separately/i)).toBeInTheDocument();
  });

  it('names the service in the export-page button, below the instructions', () => {
    renderStep({
      entries: [
        {
          ...SPOTIFY,
          source: { ...SPOTIFY.source, url: 'https://www.spotify.com/account/privacy/' },
        },
      ],
    });

    const cta = screen.getByRole('link', { name: /open the spotify export page/i });

    expect(cta).toHaveAttribute('href', 'https://www.spotify.com/account/privacy/');

    // Below the steps, as upstream places it: the instructions are read first,
    // the doorway is the last thing on the way out.
    const lastStep = screen.getByText('Upload it here.');

    expect(lastStep.compareDocumentPosition(cta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('starts one parse-and-store run per uploaded file, labeled by its filename', async () => {
    const { onRunsStarted } = renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop your spotify export here/i }));

    await waitFor(() => expect(startRun).toHaveBeenCalledTimes(2));

    // Parse now, push at Sync — the whole reason the wizard has a step 3.
    // `media` goes with parse, NOT with the deferred push: it reads bytes out of
    // the run's scratch tree, which is reclaimed when the run's last stage
    // finishes. Deferring it is what made every wizard import parse its photos
    // and then delete them.
    expect(startRun).toHaveBeenCalledWith('drop-spotify.zip', {
      label: 'spotify.zip',
      stages: ['unpack', 'parse', 'media'],
      // The card's importer travels with the run — what lets the picker credit
      // "imported ✓" to intent instead of stray recognition.
      declaredSources: ['spotify'],
    });
    expect(startRun).toHaveBeenCalledWith('drop-spotify-extended.zip', {
      label: 'spotify-extended.zip',
      stages: ['unpack', 'parse', 'media'],
      declaredSources: ['spotify'],
    });
    // Reported after EVERY finished file — the first part's pipeline renders
    // while the second is still on the wire — and each report carries ONLY
    // that file's run: the host appends, so a cumulative list here re-added
    // every earlier run once per later file (the "duplicated dozens of
    // times" progress list).
    expect(onRunsStarted).toHaveBeenCalledWith('spotify', ['run-drop-spotify.zip']);
    expect(onRunsStarted).toHaveBeenLastCalledWith('spotify', ['run-drop-spotify-extended.zip']);
  });

  it('packs a dropped folder into ONE zip, uploads it with progress, and starts one run', async () => {
    const { onRunsStarted } = renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop folder/i }));

    await waitFor(() => expect(uploadFile).toHaveBeenCalledTimes(1));

    // The unit that went up is the packed archive, not the tree's files.
    const sent = (uploadFile.mock.calls[0] as unknown as [File])[0];

    expect(sent.name).toBe('chatgpt-export.zip');
    expect(startRun).toHaveBeenCalledWith('drop-chatgpt-export.zip', {
      label: 'chatgpt-export.zip',
      stages: ['unpack', 'parse', 'media'],
      declaredSources: ['spotify'],
    });
    await waitFor(() =>
      expect(onRunsStarted).toHaveBeenCalledWith('spotify', ['run-drop-chatgpt-export.zip']),
    );
    // One row, named for the archive it became.
    expect(screen.getByText('chatgpt-export.zip')).toBeInTheDocument();
  });

  it('uploads a folder without the file it could not read, and says which one is missing', async () => {
    vi.mocked(zipFilesStore).mockImplementationOnce(async (_files, _onProgress, options) => {
      options?.onUnreadable?.('chatgpt-export/locked.db');

      return new File(['zip'], 'chatgpt-export.zip');
    });

    renderStep();

    fireEvent.click(screen.getByText('drop folder'));

    expect(
      await screen.findByText(
        'Could not read chatgpt-export/locked.db, so it was left out. ' +
          'Check that you can open it, then add it with Choose files or Choose folder.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(startRun).toHaveBeenCalledTimes(1));
    expect(uploadFile.mock.calls[0][0].name).toBe('chatgpt-export.zip');
    expect(await screen.findByText('File uploaded')).toBeInTheDocument();
  });

  it('still names the missing file after a failed upload and its retry, until the next drop', async () => {
    // The retry sends the same zip, and the file is still not in it. "Nothing was
    // uploaded" took the message away, and the retry ended in "File uploaded".
    vi.mocked(zipFilesStore).mockImplementationOnce(async (_files, _onProgress, options) => {
      options?.onUnreadable?.('chatgpt-export/locked.db');

      return new File(['zip'], 'chatgpt-export.zip');
    });
    uploadFile.mockRejectedValueOnce(new Error('Upload failed: network error'));

    renderStep();

    fireEvent.click(screen.getByText('drop folder'));

    expect(await screen.findByText('Nothing was uploaded')).toBeInTheDocument();
    expect(screen.getByText(/Could not read chatgpt-export\/locked\.db/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /retry 1 failed upload/i }));

    expect(await screen.findByText('File uploaded')).toBeInTheDocument();
    expect(screen.getByText(/Could not read chatgpt-export\/locked\.db/)).toBeInTheDocument();

    fireEvent.click(screen.getByText('drop folder'));

    await waitFor(() => expect(screen.queryByText(/Could not read/)).not.toBeInTheDocument());
  });

  it('packs loose files that are not archives into ONE zip and starts one run, archives still one each', async () => {
    const { onRunsStarted } = renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop photos/i }));

    await waitFor(() => expect(startRun).toHaveBeenCalledTimes(2));

    // Three photos and a video were picked together: one archive, named for
    // the card and the count rather than after whichever file came first.
    const sent = uploadFile.mock.calls.map((call) => (call as unknown as [File])[0].name);

    expect(sent).toEqual(['Spotify (3 files).zip', 'spotify.zip']);
    // The zip holds the photos and the video, not the archive beside them.
    expect(vi.mocked(zipFilesStore).mock.calls[0][0].map((file) => file.name)).toEqual([
      'PXL_001.jpg',
      'PXL_002.jpg',
      'VID_003.mp4',
    ]);
    expect(startRun).toHaveBeenCalledWith('drop-Spotify (3 files).zip', {
      label: 'Spotify (3 files).zip',
      stages: ['unpack', 'parse', 'media'],
      declaredSources: ['spotify'],
    });
    await waitFor(() => expect(onRunsStarted).toHaveBeenLastCalledWith('spotify', ['run-drop-spotify.zip']));
    expect(screen.getByText('Spotify (3 files).zip')).toBeInTheDocument();
  });

  it('counts only the files that are in the packed zip', async () => {
    // The name stays in History, long after the message about the missing file is gone.
    vi.mocked(zipFilesStore).mockImplementationOnce(async (files, _onProgress, options) => {
      options?.onUnreadable?.('PXL_002.jpg');

      return new File(['zip'], `${files[0].name}.zip`);
    });

    renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop photos/i }));

    await waitFor(() => expect(startRun).toHaveBeenCalledTimes(2));

    expect(uploadFile.mock.calls.map(([file]) => file.name)).toEqual([
      'Spotify (2 files).zip',
      'spotify.zip',
    ]);
    expect(screen.getByText('Spotify (2 files).zip')).toBeInTheDocument();
  });

  it('keeps a slash in the card title out of the packed zip name', async () => {
    renderStep({
      entries: [
        {
          kind: 'service',
          key: 'twitter',
          source: catalogSource({ id: 'twitter', title: 'Twitter / X' }),
          importers: ['twitter'],
        },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: /drop photos/i }));

    await waitFor(() => expect(startRun).toHaveBeenCalledTimes(2));

    // The server's upload parser keeps only what follows the last slash.
    expect((uploadFile.mock.calls[0] as unknown as [File])[0].name).toBe('Twitter - X (3 files).zip');
  });

  it('lists every dropped file with its upload state, ending fully uploaded', async () => {
    renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop your spotify export here/i }));

    // Both filenames appear as rows, and the batch settles as fully uploaded.
    await screen.findByText('All 2 files uploaded');

    expect(screen.getByText('spotify.zip')).toBeInTheDocument();
    expect(screen.getByText('spotify-extended.zip')).toBeInTheDocument();
    expect(screen.getAllByText('uploaded ✓')).toHaveLength(2);
  });

  it('warns against closing the tab while files are on the wire, and stops once they land', async () => {
    let release!: (drop: { dropId: string; originalFilename: string }) => void;

    uploadFile.mockImplementationOnce(
      () => new Promise<{ dropId: string; originalFilename: string }>((resolve) => (release = resolve)),
    );

    renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop your spotify export here/i }));

    await screen.findByText(/keep this tab open/i);

    release({ dropId: 'drop-spotify.zip', originalFilename: 'spotify.zip' });

    await screen.findByText('All 2 files uploaded');
    expect(screen.queryByText(/keep this tab open/i)).not.toBeInTheDocument();
  });

  it('parks a huge drop behind an inbox suggestion instead of uploading it', async () => {
    renderStep();

    fireEvent.click(screen.getByRole('button', { name: 'drop many' }));

    // Nothing uploads until the person decides — and the suggestion names the
    // appliance's ACTUAL inbox folder, fetched from the server, not hardcoded.
    expect(await screen.findByText(/import inbox handles big folders better/i)).toBeInTheDocument();
    expect(await screen.findByText('/var/lib/ci-import/inbox')).toBeInTheDocument();
    expect(uploadFile).not.toHaveBeenCalled();

    // Cancel clears the parked batch entirely.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/import inbox handles big folders better/i)).not.toBeInTheDocument();
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('says so when the inbox is not reachable, instead of naming a folder that is not there', async () => {
    scanInbox.mockResolvedValueOnce({
      available: false,
      reason: 'The inbox directory is not readable: ENOENT',
      inboxDir: '/var/lib/ci-import/inbox',
      displayDir: '/var/lib/ci-import/inbox',
      units: [],
      skippedSymlinks: 0,
      truncated: false,
    });

    renderStep();

    fireEvent.click(screen.getByRole('button', { name: 'drop many' }));

    expect(await screen.findByText(/isn.t reachable on this appliance/i)).toBeInTheDocument();
  });

  it('uploads a parked drop after explicit confirmation', async () => {
    renderStep();

    fireEvent.click(screen.getByRole('button', { name: 'drop many' }));
    fireEvent.click(await screen.findByRole('button', { name: /upload 60 files anyway/i }));

    // Sixty small videos fit in one packed archive, so they make one run.
    await screen.findByText('File uploaded');
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('a failed file is named and does not stop the files behind it', async () => {
    uploadFile.mockRejectedValueOnce(new Error('disk full'));

    const { onRunsStarted } = renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop your spotify export here/i }));

    // File 1 failed loudly; file 2 still uploaded and its run still started.
    await screen.findByText(/failed — disk full/);
    await waitFor(() =>
      expect(onRunsStarted).toHaveBeenLastCalledWith('spotify', ['run-drop-spotify-extended.zip']),
    );
    expect(screen.getByText(/Uploaded 1 of 2 files \(1 failed\)/)).toBeInTheDocument();
  });

  it('failed rows can be retried without re-dropping — the token-rotation recovery path', async () => {
    // The real incident: a session-token rotation mid-batch turned every
    // remaining upload into "failed — Unauthorized". After the fix the header
    // is read at send time, but stranded rows still need a second chance.
    uploadFile.mockRejectedValueOnce(new Error('Unauthorized'));

    renderStep();

    fireEvent.click(screen.getByRole('button', { name: /drop your spotify export here/i }));

    await screen.findByText(/failed — Unauthorized/);

    fireEvent.click(await screen.findByRole('button', { name: /retry 1 failed upload/i }));

    // Only the failed file re-uploads (1 initial failure + 1 success for file
    // 2 + 1 retry = 3 calls), and the retried batch settles clean.
    await screen.findByText('File uploaded');
    expect(uploadFile).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/failed — Unauthorized/)).not.toBeInTheDocument();
  });

  describe('the parts of one Google Takeout export', () => {
    const EXPORT = 'takeout-20260406T202814Z';
    const zip = (name: string) => new File(['zip'], name);

    function drop(...names: string[]) {
      toDrop = names.map(zip);
      fireEvent.click(screen.getByRole('button', { name: 'drop these' }));
    }

    /** What went up, and into which upload. */
    const sent = () => uploadFile.mock.calls.map(([file, , into]) => [file.name, into]);

    it('go into one upload, which one run imports after the last part', async () => {
      const { onRunsStarted } = renderStep();
      let lastPart!: () => void;

      uploadFile.mockResolvedValueOnce({ dropId: 'drop-1', originalFilename: EXPORT }).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            lastPart = () => resolve({ dropId: 'drop-1', originalFilename: EXPORT });
          }),
      );

      // Google counts the archives of an export in the middle number, so it is not the same in every part.
      drop(`${EXPORT}-9-001.zip`, `${EXPORT}-11-001.zip`);

      expect(
        await screen.findByText(/parts of a Google export are imported together, after the last one/i),
      ).toBeInTheDocument();
      expect(await screen.findByText('uploaded ✓')).toBeInTheDocument();
      expect(startRun).not.toHaveBeenCalled();

      lastPart();

      await screen.findByText('All 2 files uploaded');
      expect(sent()).toEqual([
        [`${EXPORT}-9-001.zip`, { folder: EXPORT, dropId: undefined }],
        [`${EXPORT}-11-001.zip`, { folder: EXPORT, dropId: 'drop-1' }],
      ]);
      expect(startRun).toHaveBeenCalledTimes(1);
      expect(startRun).toHaveBeenCalledWith('drop-1', {
        label: EXPORT,
        stages: ['unpack', 'parse', 'media'],
        declaredSources: ['spotify'],
      });
      expect(onRunsStarted.mock.calls).toEqual([['spotify', ['run-drop-1']]]);
      expect(screen.queryByText(/imported together/i)).not.toBeInTheDocument();
    });

    it('stay apart from another export and from other files in the same drop', async () => {
      const other = 'takeout-20260406T202815Z';

      renderStep();
      drop(
        `${EXPORT}-1-001.zip`,
        `${other}-1-001.zip`,
        'spotify.zip',
        `${EXPORT}-1-002 (1).zip`,
        `${other}-1-002.zip`,
      );

      await screen.findByText('All 5 files uploaded');
      expect(startRun.mock.calls.map(([dropId]) => dropId)).toEqual([
        'drop-spotify.zip',
        `drop-${EXPORT}`,
        `drop-${other}`,
      ]);
      expect(sent()[2]).toEqual(['spotify.zip', undefined]);
    });

    it('are not imported without a part that failed, until it is there', async () => {
      const waits = { dropId: `drop-${EXPORT}`, originalFilename: EXPORT, expiresAt: null };

      renderStep();
      uploadFile.mockRejectedValueOnce(new Error('Upload failed: network error'));
      listUploads.mockResolvedValueOnce([]).mockResolvedValue([waits]);
      drop(`${EXPORT}-1-001.zip`, `${EXPORT}-1-002.zip`);

      expect(await screen.findByText(/Parts of your Google export .* are uploaded, but/)).toBeInTheDocument();
      expect(screen.getByText(/Uploaded 1 of 2 files \(1 failed\)/)).toBeInTheDocument();
      expect(screen.queryByText('Nothing was uploaded')).not.toBeInTheDocument();
      expect(startRun).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: /retry 1 failed upload/i }));

      await waitFor(() => expect(startRun).toHaveBeenCalledTimes(1));
      expect(startRun.mock.calls[0][0]).toBe(waits.dropId);
      expect(sent().at(-1)).toEqual([`${EXPORT}-1-001.zip`, { folder: EXPORT, dropId: waits.dropId }]);

      listUploads.mockReset().mockResolvedValue([]);
    });

    it('that were left on the appliance are offered again, and can be imported as they are', async () => {
      listUploads.mockResolvedValueOnce([
        { dropId: 'drop-left', originalFilename: EXPORT, expiresAt: '2026-04-07T20:28:14Z' },
        { dropId: 'drop-else', originalFilename: 'chatgpt-export', expiresAt: null },
      ]);

      const { onRunsStarted } = renderStep();

      expect(await screen.findByText(/They are kept until .*2026/)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Import what is there' }));

      await waitFor(() => expect(onRunsStarted).toHaveBeenCalledWith('spotify', ['run-drop-left']));
      expect(startRun).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByText(/Parts of your Google export/)).not.toBeInTheDocument());
    });

    it.each([
      {
        card: 'a card of Google',
        ecosystem: 'google',
        importers: ['google_photos'],
        declared: ['google_photos'],
      },
      { card: 'another card', ecosystem: 'music', importers: ['spotify'], declared: undefined },
    ])('that were left there count as from Google when $card imports them', async (service) => {
      const { ecosystem, importers, declared } = service;
      const source = catalogSource({ id: 'picked', ecosystem });

      listUploads.mockResolvedValueOnce([{ dropId: 'drop-left', originalFilename: EXPORT, expiresAt: null }]);
      renderStep({ entries: [{ kind: 'service', key: 'picked', source, importers }] });

      fireEvent.click(await screen.findByRole('button', { name: 'Import what is there' }));

      await waitFor(() => expect(startRun).toHaveBeenCalledTimes(1));
      expect(startRun).toHaveBeenCalledWith(
        'drop-left',
        expect.objectContaining({ declaredSources: declared }),
      );
    });

    it('each get a run from a server that does not know how to join them', async () => {
      renderStep();
      uploadFile
        .mockResolvedValueOnce({ dropId: 'drop-a', originalFilename: EXPORT })
        .mockResolvedValueOnce({ dropId: 'drop-b', originalFilename: EXPORT });
      drop(`${EXPORT}-1-001.zip`, `${EXPORT}-1-002.zip`);

      await screen.findByText('All 2 files uploaded');
      expect(startRun.mock.calls.map(([dropId]) => dropId)).toEqual(['drop-a', 'drop-b']);
    });

    it('are a normal upload when there is only one of them', async () => {
      renderStep();
      drop(`${EXPORT}-1-001.zip`);

      await screen.findByText('File uploaded');
      expect(sent()).toEqual([[`${EXPORT}-1-001.zip`, undefined]]);
      expect(startRun).toHaveBeenCalledWith(
        `drop-${EXPORT}-1-001.zip`,
        expect.objectContaining({ label: `${EXPORT}-1-001.zip` }),
      );
    });
  });

  it('renders the live pipeline for runs already started from this card', () => {
    renderStep({ runsByEntry: new Map([['spotify', ['run-a']]]) });

    expect(screen.getByText('pipeline for run-a')).toBeInTheDocument();
  });

  it('walks forward, and the last card hands off to Sync', () => {
    const { onIndex } = renderStep();

    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(onIndex).toHaveBeenCalledWith(1);

    const { onFinish } = renderStep({ index: 1 });

    fireEvent.click(screen.getByRole('button', { name: /finish/i }));
    expect(onFinish).toHaveBeenCalled();
  });

  it('offers no upload for a coming-soon importer, but keeps the instructions', () => {
    renderStep({ index: 1 });

    expect(screen.queryByRole('button', { name: /drop your deezer export/i })).not.toBeInTheDocument();
    expect(screen.getByText(/not finished yet/i)).toBeInTheDocument();
    // The steps still render: exporting now and uploading later is legitimate.
    expect(screen.getByText('Ask for the export.')).toBeInTheDocument();
  });
});
