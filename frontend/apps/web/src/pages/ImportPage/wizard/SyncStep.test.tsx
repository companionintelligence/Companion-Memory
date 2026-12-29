import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncStep } from './SyncStep';

/**
 * The Sync card's promises: it shows exactly what is waiting (including runs
 * from an earlier abandoned session — that is the point of server-side
 * eligibility), one button pushes it all, and "nothing waiting" is a rendered
 * state rather than an error.
 */

const UNPUSHED = [
  {
    id: 'run-1',
    label: 'spotify.zip',
    status: 'completed',
    pendingItems: 1200,
    pendingEntities: 40,
  },
  {
    id: 'run-2',
    label: 'Takeout.zip',
    status: 'partial',
    pendingItems: 9800,
    pendingEntities: 0,
  },
];

const listUnpushed = vi.fn(async () => UNPUSHED);
const startPush = vi.fn(async () => ({ runs: [{ id: 'run-1' }, { id: 'run-2' }] }));
const DISCARDED = {
  runId: 'run-1',
  label: 'spotify.zip',
  stagedRowsDeleted: 1_240,
  sourceRowsDeleted: 0,
  uploadsRestaged: 1,
  mediaFilesKept: 0,
  attachmentContentsKept: 0,
};

const discardRun = vi.fn(async () => DISCARDED);

/** `GET /import/runs/active` with nothing in flight. */
const IDLE = { active: false, runs: [] };
const getActiveImports = vi.fn(async (): Promise<{ active: boolean; runs: unknown[] }> => IDLE);

/** A wizard upload whose parse is still going: no push asked for, so it lands on the card. */
const READING = {
  id: 'run-3',
  label: 'chatgpt-export.zip',
  status: 'running',
  requestedStages: ['unpack', 'parse', 'media'],
};

const API = {
  ready: true,
  listUnpushed,
  startPush,
  discardRun,
  getActiveImports,
};

vi.mock('../useImportApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../useImportApi')>()),
  useImportApi: () => API,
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

describe('SyncStep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listUnpushed.mockResolvedValue(UNPUSHED);
    discardRun.mockResolvedValue(DISCARDED);
    getActiveImports.mockResolvedValue(IDLE);
  });

  it('totals what is staged across every unpushed run', async () => {
    render(<SyncStep onBackToExport={vi.fn()} />);

    await screen.findByText(/11,000/);

    // The sentence is split across <strong> nodes; assert the assembled text.
    const summary = screen.getByText(
      (_, element) => element?.tagName === 'P' && /staged across 2 imports/.test(element.textContent ?? ''),
    );

    expect(summary).toBeInTheDocument();
    expect(screen.getByText('spotify.zip')).toBeInTheDocument();
    expect(screen.getByText('Takeout.zip')).toBeInTheDocument();
  });

  it('one click pushes everything and shows each run’s pipeline', async () => {
    render(<SyncStep onBackToExport={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: /sync to my memory/i }));

    await waitFor(() => expect(startPush).toHaveBeenCalledTimes(1));
    // No runIds filter: Sync means everything.
    expect(startPush).toHaveBeenCalledWith();

    expect(await screen.findByText('pipeline for run-1')).toBeInTheDocument();
    expect(screen.getByText('pipeline for run-2')).toBeInTheDocument();
  });

  /**
   * The destructive half of the card. A run listed here is the one kind the
   * appliance never deletes on its own, so this button is the only way out —
   * which is exactly why one click must not fire it.
   */
  describe('discarding a parse', () => {
    it('asks before it deletes, and does nothing if the answer is Keep', async () => {
      render(<SyncStep onBackToExport={vi.fn()} />);

      fireEvent.click((await screen.findAllByRole('button', { name: 'Discard' }))[0]);

      expect(screen.getByText(/no undo/i)).toBeInTheDocument();
      // The prompt describes EVERY discard, so it must not assert the archive
      // is already gone — the endpoint hands it back whenever the appliance
      // still holds it, and the success line then says the opposite.
      expect(screen.getByText(/goes back to your uploads/i)).toBeInTheDocument();
      expect(discardRun).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: /keep/i }));

      expect(discardRun).not.toHaveBeenCalled();
      expect(screen.getByText('spotify.zip')).toBeInTheDocument();
    });

    it('discards the confirmed run, drops it from the list and says what went', async () => {
      render(<SyncStep onBackToExport={vi.fn()} />);

      fireEvent.click((await screen.findAllByRole('button', { name: 'Discard' }))[0]);
      fireEvent.click(screen.getByRole('button', { name: /delete permanently/i }));

      await waitFor(() => expect(discardRun).toHaveBeenCalledWith('run-1'));

      // The count and the fate of the archive, both — "discarded" alone would
      // leave the user unsure whether their upload went with it.
      expect(await screen.findByText(/1,240 staged rows deleted/)).toBeInTheDocument();
      expect(screen.getByText(/back in your uploads/i)).toBeInTheDocument();
      expect(screen.queryByText('spotify.zip')).not.toBeInTheDocument();
      expect(screen.getByText('Takeout.zip')).toBeInTheDocument();
    });

    /**
     * The survival the user is least likely to guess at. Every wizard run does
     * `unpack, parse, media`, so a run reaching this card has already stored its
     * photos in `ci.files`; the discard takes the parse and leaves those, and a
     * message that only counted the deletion would read as "all of it went".
     */
    it('says what the discard kept, not only what it deleted', async () => {
      discardRun.mockResolvedValue({
        ...DISCARDED,
        uploadsRestaged: 0,
        mediaFilesKept: 412,
        attachmentContentsKept: 12,
      });

      render(<SyncStep onBackToExport={vi.fn()} />);

      fireEvent.click((await screen.findAllByRole('button', { name: 'Discard' }))[0]);
      fireEvent.click(screen.getByRole('button', { name: /delete permanently/i }));

      expect(
        await screen.findByText(/412 files this import had already saved stay in your memory/i),
      ).toBeInTheDocument();
      // And it does not claim an archive came back when none did.
      expect(screen.queryByText(/back in your uploads/i)).not.toBeInTheDocument();
    });
  });

  it('puts an error in the alert description, where it has the full width', async () => {
    discardRun.mockRejectedValue(
      new Error('Import run run-1: Staged media rows still name bytes that nothing has stored.'),
    );

    render(<SyncStep onBackToExport={vi.fn()} />);

    fireEvent.click((await screen.findAllByRole('button', { name: 'Discard' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: /delete permanently/i }));

    const message = await screen.findByText(/Staged media rows still name bytes/);

    // The alert's first grid column belongs to an icon and is 0 wide without
    // one. Only the description is placed in the second, so text anywhere else
    // was squeezed to a word per line.
    expect(message.closest('[data-slot="alert-description"]')).not.toBeNull();
    expect(screen.getByRole('alert')).toContainElement(message);
  });

  it('says so when nothing is waiting', async () => {
    listUnpushed.mockResolvedValue([]);

    render(<SyncStep onBackToExport={vi.fn()} />);

    expect(await screen.findByText(/nothing is waiting to sync/i)).toBeInTheDocument();
  });

  /**
   * Finish then Sync a few seconds after "uploaded ✓" lands here while the
   * upload is still being parsed. The card read the staged list once, so it
   * said nothing was waiting (and the host's primary read Done) for good, even
   * though the parse finished seconds later.
   */
  describe('an upload still being read', () => {
    it('waits for it and offers the sync once it is staged', async () => {
      const onNavState = vi.fn();

      listUnpushed.mockResolvedValueOnce([]).mockResolvedValue([UNPUSHED[0]]);
      getActiveImports.mockResolvedValueOnce({ active: true, runs: [READING] }).mockResolvedValue(IDLE);

      // Slow enough that the reading state is still up when it is asserted.
      render(<SyncStep onBackToExport={vi.fn()} onNavState={onNavState} pollIntervalMs={300} />);

      expect(await screen.findByText(/reading chatgpt-export\.zip/i)).toBeInTheDocument();
      expect(screen.queryByText(/nothing is waiting to sync/i)).not.toBeInTheDocument();

      expect(await screen.findByRole('button', { name: /sync to my memory/i })).toBeInTheDocument();
      expect(screen.getByText('spotify.zip')).toBeInTheDocument();
      expect(screen.queryByText(/reading chatgpt-export\.zip/i)).not.toBeInTheDocument();
      // The host footer's primary follows: Sync, not Done. The step reports it from an
      // effect, which can run after the button is already on screen.
      await waitFor(() =>
        expect(onNavState).toHaveBeenLastCalledWith(expect.objectContaining({ canSync: true })),
      );
    });

    it('stops looking once nothing is being read', async () => {
      listUnpushed.mockResolvedValue([]);
      getActiveImports.mockResolvedValueOnce({ active: true, runs: [READING] }).mockResolvedValue(IDLE);

      render(<SyncStep onBackToExport={vi.fn()} pollIntervalMs={5} />);

      expect(await screen.findByText(/nothing is waiting to sync/i)).toBeInTheDocument();

      const calls = listUnpushed.mock.calls.length;

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(listUnpushed.mock.calls.length).toBe(calls);
    });

    it('does not wait for a run that asked for its own push', async () => {
      listUnpushed.mockResolvedValue([]);
      getActiveImports.mockResolvedValue({
        active: true,
        runs: [{ ...READING, label: 'inbox-folder', requestedStages: ['unpack', 'parse', 'media', 'push'] }],
      });

      render(<SyncStep onBackToExport={vi.fn()} pollIntervalMs={5} />);

      expect(await screen.findByText(/nothing is waiting to sync/i)).toBeInTheDocument();
      expect(screen.queryByText(/reading/i)).not.toBeInTheDocument();
    });

    it('says what is still coming beside what is ready', async () => {
      listUnpushed.mockResolvedValue([UNPUSHED[0]]);
      getActiveImports.mockResolvedValue({ active: true, runs: [READING] });

      render(<SyncStep onBackToExport={vi.fn()} pollIntervalMs={60_000} />);

      expect(await screen.findByText(/still reading chatgpt-export\.zip/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /sync to my memory/i })).toBeInTheDocument();
    });
  });
});
