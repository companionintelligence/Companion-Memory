import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ImportRun } from '../useImportApi';

import { LiveRunList } from './LiveRunList';

/**
 * The render-weight contract born from a real incident: ~140 Takeout runs ×
 * one full polling card each pegged the tab's renderer process. Finished runs
 * must collapse to a line; only unfinished ones may carry the full card.
 */

const runsPage = vi.hoisted(() => ({ value: [] as Partial<ImportRun>[] }));

vi.mock('../useImportApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../useImportApi')>();

  return {
    ...actual,
    // The shared poll is stubbed with a controlled answer: `useRunsProgress`
    // internally calls the real `useImportApi` (a module-local binding a mock
    // cannot intercept), which needs the whole auth provider tree. What THIS
    // spec owns is the render-weight split, not the polling.
    useRunsProgress: () => new Map(runsPage.value.map((run) => [run.id as string, run as ImportRun])),
  };
});

vi.mock('./LiveRun', () => ({
  LiveRun: ({ runId }: { runId: string }) => <div>full card for {runId}</div>,
}));

function run(overrides: Partial<ImportRun> & { id: string }): Partial<ImportRun> {
  return {
    label: overrides.id,
    dataSources: [],
    status: 'completed',
    requestedStages: ['unpack', 'parse', 'media', 'push'],
    ...overrides,
  };
}

describe('LiveRunList', () => {
  it('collapses finished runs to a line and keeps the full card for unfinished ones', async () => {
    runsPage.value = [
      run({ id: 'r-done', label: 'part-1.zip', status: 'completed', records: 1200 }),
      run({ id: 'r-going', label: 'part-2.zip', status: 'running' }),
    ];

    render(<LiveRunList runIds={['r-done', 'r-going']} />);

    // Finished: one-line row with its yield, NOT a full card.
    expect(await screen.findByText('part-1.zip')).toBeInTheDocument();
    expect(screen.getByText('1200 records')).toBeInTheDocument();
    expect(screen.queryByText('full card for r-done')).not.toBeInTheDocument();

    // Unfinished: the full card, exactly as before.
    expect(screen.getByText('full card for r-going')).toBeInTheDocument();
  });

  it('says that an upload waiting for Sync is not in memory yet, not that it holds 0 records', async () => {
    // The list counts SAVED records, so an upload that was only read has 0 of
    // them. Beside a check mark that read as "nothing was found in it".
    const upload = { requestedStages: ['unpack', 'parse', 'media'], records: 0, dataSources: ['spotify'] };

    runsPage.value = [
      run({ id: 'r-read', ...upload }),
      run({ id: 'r-gaps', status: 'partial', ...upload }),
      run({ id: 'r-empty', ...upload, dataSources: [] }),
    ];

    render(<LiveRunList runIds={['r-read', 'r-gaps', 'r-empty']} />);

    const state = await screen.findByText('Read, not in your memory yet');

    expect(screen.getByText('Not in your memory yet, some items skipped')).toBeInTheDocument();
    expect(screen.getByText('Read, nothing found to save')).toBeInTheDocument();
    expect(screen.queryByText(/records/)).not.toBeInTheDocument();
    // On the name's own line it squeezed the name to a few letters on a phone.
    expect(screen.getByText('r-read').closest('div')).not.toContainElement(state);
  });

  it('says under a finished import how many photos came without details', async () => {
    runsPage.value = [
      run({ id: 'r-part', records: 40, photosWithoutDetails: 12 }),
      run({ id: 'r-whole', records: 40, photosWithoutDetails: null }),
    ];

    render(<LiveRunList runIds={['r-part', 'r-whole']} />);

    const note = await screen.findByText(/^12 photos and videos came without details/);

    expect(screen.getByText('r-part').closest('li')).toContainElement(note);
    expect(screen.getAllByText(/without details/)).toHaveLength(1);
  });

  it('renders a failed run loudly, with its error on the line', async () => {
    runsPage.value = [run({ id: 'r-bad', label: 'part-3.zip', status: 'failed', error: 'unpack exploded' })];

    render(<LiveRunList runIds={['r-bad']} />);

    expect(await screen.findByText('part-3.zip')).toBeInTheDocument();
    expect(screen.getByText(/unpack exploded/)).toBeInTheDocument();
  });

  /**
   * A stage error carries its phase and file, and it used to share the name's
   * line as unbreakable text: it squeezed the name to nothing and ran off the
   * page, so with several uploads nobody could tell which one failed.
   */
  it('keeps a failed run’s name on its line and gives the error a wrapping line of its own', async () => {
    const error =
      'unpack [phase=extracting file=cut.zip] cannot unpack cut.zip: the file is truncated. Upload it again.';

    runsPage.value = [run({ id: 'r-cut', label: 'cut.zip', status: 'failed', error })];

    render(<LiveRunList runIds={['r-cut']} />);

    const name = await screen.findByText('cut.zip');
    const message = screen.getByText(error);

    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(name).not.toContainElement(message);
    expect(message).not.toContainElement(name);
    expect(message).not.toHaveClass('whitespace-nowrap');
    expect(message).toHaveClass('break-words');
    // On the name's own line only the short verdict sits beside it.
    expect(name.closest('div')).not.toContainElement(message);
  });

  it('names a run with no label by what it found, or by its id', async () => {
    runsPage.value = [
      run({ id: 'r-found', label: null, dataSources: ['spotify'], status: 'completed', records: 3 }),
      run({ id: 'r-bare', label: null, dataSources: [], status: 'failed', error: 'boom' }),
    ];

    render(<LiveRunList runIds={['r-found', 'r-bare']} />);

    expect(await screen.findByText('spotify')).toBeInTheDocument();
    expect(screen.getByText('r-bare')).toBeInTheDocument();
  });

  it('gives a run the list has not answered for the full card, optimistically', () => {
    runsPage.value = [];

    render(<LiveRunList runIds={['r-unknown']} />);

    expect(screen.getByText('full card for r-unknown')).toBeInTheDocument();
  });

  it('renders nothing for an empty id list', () => {
    const { container } = render(<LiveRunList runIds={[]} />);

    expect(container).toBeEmptyDOMElement();
  });
});
