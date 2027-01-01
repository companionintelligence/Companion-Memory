import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { RunPipeline } from './RunPipeline';
import type { ImportRunDetail } from './useImportApi';

/**
 * A finished bar over a mixed result has to explain itself.
 *
 * A real FIRST import of an Amazon archive pushed 5,823 records and deduped
 * 4,985 — not because anything had been imported before, but because content is
 * keyed on the work rather than the occurrence: fifty listens of one audiobook
 * are fifty events and one document. With only the total shown, that read as
 * though half the archive had failed.
 */

function runWith(detail: Record<string, unknown>): ImportRunDetail {
  return {
    id: 'run-1',
    label: 'All Data Categories.zip',
    source: 'wizard',
    dataSources: [],
    status: 'partial',
    percent: 100,
    requestedStages: ['unpack', 'parse', 'push'],
    error: null,
    createdAt: '2026-08-12T00:00:00Z',
    startedAt: '2026-08-12T00:00:00Z',
    finishedAt: '2026-08-12T00:30:00Z',
    stages: [
      {
        id: 'stage-push',
        seq: 2,
        kind: 'push',
        status: 'completed',
        phase: null,
        processed: 10_808,
        total: 10_808,
        weight: 20,
        etaSeconds: null,
        durationMs: null,
        error: null,
        detail,
      },
    ],
  };
}

describe('RunPipeline stage detail', () => {
  it('accounts for skipped records separately from missing media, including files lost on a previous attempt', () => {
    const run = runWith({
      pushed: 216,
      deduped: 4,
      failed: 0,
      summary: { drops: { already_in_destination: 4 } },
    });
    const media = {
      ...run.stages[0],
      id: 'store',
      kind: 'media',
      seq: 1,
      detail: {
        uploaded: 1,
        failed: 0,
        carriedOver: 219,
        summary: {
          units: [
            { unit: 'object_store', produced: 218, dropped: 2 },
            { unit: 'communication_attachments', produced: 3, dropped: 1 },
          ],
        },
      },
    };
    render(
      <RunPipeline
        run={{ ...run, stages: [media, ...run.stages] }}
        onRetryFailedPush={vi.fn()}
        onRetryStage={vi.fn()}
      />,
    );

    expect(screen.getByText('216 records pushed · 4 skipped')).toBeInTheDocument();
    expect(screen.getByText('218 media items have files')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('2 media items are missing files');
    expect(screen.getByRole('alert')).toHaveTextContent('1 attachment could not be saved');
    expect(screen.queryByRole('button', { name: /try/i })).not.toBeInTheDocument();
  });

  it('does not label unsupported or differently routed records as duplicates', () => {
    render(
      <RunPipeline
        run={runWith({
          pushed: 2,
          deduped: 3,
          summary: { drops: { no_destination: 2, represented_elsewhere: 1 } },
        })}
      />,
    );
    expect(screen.getByText('2 had no destination')).toBeInTheDocument();
    expect(screen.getByText('1 represented elsewhere')).toBeInTheDocument();
    expect(screen.queryByText(/already in your memory/i)).toBeNull();
  });

  it('limits retry for an interrupted media upload to its failed stage', () => {
    const run = runWith({ pushed: 216, failed: 0 });
    const media = {
      ...run.stages[0],
      id: 'store',
      kind: 'media',
      status: 'failed',
      seq: 1,
      detail: {},
      error: 'Interrupted',
    };
    const retry = vi.fn();
    const retryPush = vi.fn();
    render(
      <RunPipeline
        run={{ ...run, stages: [media, ...run.stages] }}
        onRetryFailedPush={retryPush}
        onRetryStage={retry}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledWith('store');
    expect(retryPush).not.toHaveBeenCalled();
  });

  it('explains the repeats without claiming a previous import', () => {
    // The common case is repeats WITHIN this run, so copy that says "from an
    // earlier import" would be wrong on most first imports.
    render(<RunPipeline run={runWith({ pushed: 5823, deduped: 4985, failed: 0 })} />);

    expect(screen.getByText(/5\.0k already in your memory/i)).toBeInTheDocument();
    expect(screen.queryByText(/earlier import/i)).not.toBeInTheDocument();
  });

  it('reports genuine failures separately from duplicates', () => {
    render(<RunPipeline run={runWith({ pushed: 10, deduped: 2, failed: 3 })} />);

    expect(screen.getByText(/2 already in your memory/i)).toBeInTheDocument();
    expect(screen.getByText(/3 could not be saved/i)).toBeInTheDocument();
  });

  it('stays quiet when everything simply landed', () => {
    render(<RunPipeline run={runWith({ pushed: 10, deduped: 0, failed: 0 })} />);

    expect(screen.queryByText(/already in your memory/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be saved/i)).not.toBeInTheDocument();
  });

  it('names a service whose parser failed, even though the rest of the run succeeded', () => {
    // The reason this needs a test: ParseStage carries on past a throwing
    // parser, and the per-source counts are filtered to rows > 0 — so the
    // failed service disappears from the badges while `recognized` still lists
    // it. Nothing else in the UI would ever say Gmail was not read.
    render(
      <RunPipeline
        run={runWith({
          recognized: ['gmail', 'google_photos'],
          failures: [{ dataSource: 'gmail', error: 'unexpected end of mbox' }],
        })}
      />,
    );

    expect(screen.getByText(/Could not read your gmail data/i)).toBeInTheDocument();
    expect(screen.getByText(/unexpected end of mbox/i)).toBeInTheDocument();
  });

  it('names the records that could not be identified, and why', () => {
    // The bug this closes: a 4,040-entity Apple import finished `partial`
    // because of ONE contact card with no name and no email, and the excellent
    // reason the push had recorded for it — "no stable name or handle to
    // resolve by" — lived only in ci_import.staged_entities.push_error. The run
    // showed the word `partial` and a count of skipped groups.
    render(
      <RunPipeline
        run={runWith({
          pushed: 4039,
          entities: {
            resolved: 4039,
            skipped: 1,
            unresolved: 1,
            failed: 0,
            unresolvedDetail: {
              reason: 'entity_unresolved',
              message: 'no stable name or handle to resolve by',
              count: 1,
              sources: { vcard: 1 },
              examples: ['vcard: Liam Broza and 4,926 others.vcf'],
            },
          },
        })}
      />,
    );

    expect(screen.getByText(/1 record could not be identified/i)).toBeInTheDocument();
    expect(screen.getByText(/no stable name or handle to resolve by/i)).toBeInTheDocument();
    // The export it came from, because that is what makes it findable.
    expect(screen.getByText(/Liam Broza and 4,926 others\.vcf/)).toBeInTheDocument();
  });

  it('does not count a person the owner asked Memory to forget as a group', () => {
    const entities = { resolved: 3, skipped: 1, unresolved: 0, failed: 0, forgotten: 1 };
    const { rerender } = render(<RunPipeline run={runWith({ entities })} />);

    expect(screen.getByText('People you asked Memory to forget were left out.')).toBeInTheDocument();
    expect(screen.queryByText(/groups skipped/i)).not.toBeInTheDocument();

    rerender(<RunPipeline run={runWith({ entities: { ...entities, skipped: 11 } })} />);

    expect(screen.getByText(/10 groups skipped/i)).toBeInTheDocument();
  });

  it('keeps the by-design skips apart from the ones that are a loss', () => {
    // `entities.skipped` counts both: an `email_thread` per gmail thread (by
    // design) and a record with nothing to key on (a gap). Rolled into one
    // line, ten deliberate exclusions hid the one that mattered.
    render(
      <RunPipeline
        run={runWith({
          entities: {
            resolved: 0,
            skipped: 11,
            unresolved: 1,
            failed: 0,
            unresolvedDetail: {
              reason: 'entity_unresolved',
              message: 'no stable name or handle to resolve by',
              count: 1,
              sources: { vcard: 1 },
              examples: [],
            },
          },
        })}
      />,
    );

    expect(screen.getByText(/10 groups skipped/i)).toBeInTheDocument();
    expect(screen.getByText(/1 record could not be identified/i)).toBeInTheDocument();
  });

  it('says how many Google photos came without their details', () => {
    const { rerender } = render(
      <RunPipeline
        run={runWith({
          sources: [
            { dataSource: 'google_photos', written: 40, keeps: { kept_without_sidecar: 11 } },
            { dataSource: 'google_photos', written: 2, keeps: { kept_without_sidecar: 1 } },
            { dataSource: 'gmail', written: 7, keeps: {} },
          ],
        })}
      />,
    );

    expect(screen.getByText(/^12 photos and videos came without details/)).toBeInTheDocument();

    rerender(<RunPipeline run={runWith({ sources: [{ dataSource: 'google_photos', keeps: {} }] })} />);

    expect(screen.queryByText(/without details/)).not.toBeInTheDocument();
  });

  it('says what a Google Timeline file held', () => {
    render(
      <RunPipeline
        run={runWith({
          sources: [
            {
              dataSource: 'google_timeline',
              written: 12,
              contents: {
                counts: { points: 6, visits: 5, activities: 2, trip_summaries: 1 },
                firstTime: '2024-05-31T23:00:00.000Z',
                lastTime: '2024-06-09T17:00:00.000Z',
              },
            },
          ],
        })}
        sources={[{ name: 'google_timeline', title: 'Google Timeline' }]}
      />,
    );

    expect(
      screen.getByText(
        /^Google Timeline held 5 visits, 2 travel legs, 1 trip summary and 6 route points, from /,
      ),
    ).toBeInTheDocument();
  });

  it('does not call an upload imported while it still waits for Sync', () => {
    const upload = {
      ...runWith({}),
      status: 'completed',
      dataSources: ['spotify'],
      requestedStages: ['unpack', 'parse', 'media'],
      stages: [],
    };

    render(<RunPipeline run={upload} />);

    // Under its name and on its badge.
    expect(screen.getAllByText('Read, not in your memory yet')).toHaveLength(2);
    expect(screen.queryByText(/Imported/)).not.toBeInTheDocument();
  });

  it('calls a partial run a success with gaps', () => {
    render(<RunPipeline run={runWith({ pushed: 1, deduped: 0, failed: 0 })} />);

    expect(screen.getAllByText(/Imported, with some items skipped/i).length).toBeGreaterThan(0);
  });

  it('says what a copied import could not remove from the inbox', () => {
    // Nothing else here: an unpack whose only news is the leftover must still say it.
    render(
      <RunPipeline
        run={runWith({
          leftInInbox: {
            entry: 'takeout/locked/photo.jpg',
            reason: 'the server does not have permission to remove it',
          },
        })}
      />,
    );

    expect(
      screen.getByText(/takeout\/locked\/photo\.jpg is still in your inbox: the server does not have/i),
    ).toBeInTheDocument();
  });

  it('says nothing about the inbox when everything was removed', () => {
    render(<RunPipeline run={runWith({ leftInInbox: null, recognized: ['gmail'] })} />);

    expect(screen.queryByText(/in your inbox/i)).not.toBeInTheDocument();
  });
});

describe('RunPipeline close', () => {
  it('offers a way back out of an opened run', () => {
    // Viewing an earlier import was one-way: it expanded and nothing collapsed
    // it again.
    const onClose = vi.fn();

    render(<RunPipeline run={runWith({ pushed: 1 })} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: /close/i }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not carry the Card default gap on top of its own spacing', () => {
    // The shared Card is `flex flex-col gap-6`. Stacked with this card's own
    // rhythm it left the status area mostly whitespace, so the gap is overridden
    // here rather than in the shared component, which the whole app uses.
    const { container } = render(<RunPipeline run={runWith({ pushed: 1 })} />);
    const card = container.querySelector('[data-slot="card"]');

    expect(card?.className).not.toMatch(/\bgap-6\b/);
  });

  it('shows no close button when there is nothing to collapse back to', () => {
    render(<RunPipeline run={runWith({ pushed: 1 })} />);

    expect(screen.queryByRole('button', { name: /close/i })).not.toBeInTheDocument();
  });

  it('withholds close while the import is still running', () => {
    // Closing a live run hid the only thing reporting on it, and it collapses
    // into a list of EARLIER imports — so there was nowhere for it to go.
    // Cancel is the in-progress action.
    const run = { ...runWith({ pushed: 1 }), status: 'running', finishedAt: null };

    render(<RunPipeline run={run} onClose={vi.fn()} />);

    expect(screen.queryByRole('button', { name: /close/i })).not.toBeInTheDocument();
  });
});

describe('RunPipeline cancel', () => {
  it('cancels a still-running import', () => {
    const onCancel = vi.fn();
    const run = { ...runWith({ pushed: 1 }), status: 'running', finishedAt: null };

    render(<RunPipeline run={run} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('offers no cancel button once the run is finished', () => {
    // Cancel is the in-progress action; a finished run (even a failed one)
    // has nothing left to stop.
    const onCancel = vi.fn();

    render(<RunPipeline run={runWith({ pushed: 1 })} onCancel={onCancel} />);

    expect(screen.queryByRole('button', { name: /cancel/i })).not.toBeInTheDocument();
  });

  it('offers no cancel button when the host does not supply one, even while running', () => {
    const run = { ...runWith({ pushed: 1 }), status: 'running', finishedAt: null };

    render(<RunPipeline run={run} />);

    expect(screen.queryByRole('button', { name: /cancel/i })).not.toBeInTheDocument();
  });
});

describe('RunPipeline stage retry', () => {
  function runWithStage(stage: Partial<ImportRunDetail['stages'][number]>): ImportRunDetail {
    return {
      ...runWith({}),
      stages: [
        {
          id: 'stage-1',
          seq: 1,
          kind: 'unpack',
          status: 'failed',
          phase: null,
          processed: 4,
          total: 10,
          weight: 20,
          etaSeconds: null,
          durationMs: null,
          error: 'disk full',
          detail: {},
          ...stage,
        },
      ],
    };
  }

  it('retries a failed stage by its id', () => {
    const onRetryStage = vi.fn();

    render(<RunPipeline run={runWithStage({ status: 'failed' })} onRetryStage={onRetryStage} />);
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(onRetryStage).toHaveBeenCalledWith('stage-1');
  });

  it('offers retry for a cancelled stage too', () => {
    const onRetryStage = vi.fn();

    render(<RunPipeline run={runWithStage({ status: 'cancelled' })} onRetryStage={onRetryStage} />);
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(onRetryStage).toHaveBeenCalledWith('stage-1');
  });

  it('offers no retry for a stage that is not failed or cancelled', () => {
    const onRetryStage = vi.fn();

    render(<RunPipeline run={runWithStage({ status: 'running' })} onRetryStage={onRetryStage} />);

    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
  });

  it('offers no retry button when the host does not supply a handler', () => {
    render(<RunPipeline run={runWithStage({ status: 'failed' })} />);

    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
  });
});

describe('RunPipeline retry failed push', () => {
  it('re-queues the rows a completed push could not write', () => {
    // Distinct from stage retry: the push STAGE completed, but some of its
    // rows landed in `failed` — this is the only route back for them.
    const onRetryFailedPush = vi.fn();

    render(<RunPipeline run={runWith({ pushed: 10, failed: 3 })} onRetryFailedPush={onRetryFailedPush} />);
    fireEvent.click(screen.getByRole('button', { name: /try these again/i }));

    expect(onRetryFailedPush).toHaveBeenCalledTimes(1);
  });

  it('offers no retry-failed-push button when nothing failed', () => {
    render(<RunPipeline run={runWith({ pushed: 10, failed: 0 })} onRetryFailedPush={vi.fn()} />);

    expect(screen.queryByRole('button', { name: /try these again/i })).not.toBeInTheDocument();
  });

  it('offers no retry-failed-push button when the host does not supply a handler', () => {
    render(<RunPipeline run={runWith({ pushed: 10, failed: 3 })} />);

    expect(screen.queryByRole('button', { name: /try these again/i })).not.toBeInTheDocument();
  });
});

/**
 * The files a finished run kept, because they can be the only copy.
 *
 * A photo that could not be stored used to be reported as missing for good, with
 * no button that could bring it back, and its file was deleted with the rest of
 * the import. The file stays now, so its owner needs the way to store it and the
 * way to get the disk space back.
 */
describe('RunPipeline kept files', () => {
  function runKeeping(keptFiles: ImportRunDetail['keptFiles'], mediaStatus = 'completed'): ImportRunDetail {
    const run = runWith({ pushed: 10, failed: 0 });
    const media = {
      ...run.stages[0],
      id: 'stage-media',
      seq: 1,
      kind: 'media',
      status: mediaStatus,
      detail: {},
    };

    return { ...run, stages: [media, ...run.stages], keptFiles };
  }

  it('stores the files again by running the stage that stores files', () => {
    const onRetryStage = vi.fn();

    render(<RunPipeline run={runKeeping({ items: 3, archives: 0 })} onRetryStage={onRetryStage} />);

    expect(screen.getByText('3 items have files that could not be stored yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try to store them again' }));
    expect(onRetryStage).toHaveBeenCalledWith('stage-media');
  });

  it('leaves the retry to the stage itself when that failed', () => {
    render(<RunPipeline run={runKeeping({ items: 3, archives: 0 }, 'failed')} onRetryStage={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try to store them again' })).not.toBeInTheDocument();
  });

  it('names an archive that did not come out whole, which no retry can help', () => {
    render(
      <RunPipeline
        run={runKeeping({ items: 0, archives: 1 })}
        onRetryStage={vi.fn()}
        onDeleteKeptFiles={vi.fn()}
      />,
    );

    expect(screen.getByText('1 archive could not be unpacked completely')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try to store them again' })).not.toBeInTheDocument();
  });

  it('deletes the files only after a second click that says it is for good', () => {
    const onDeleteKeptFiles = vi.fn();

    render(<RunPipeline run={runKeeping({ items: 1, archives: 0 })} onDeleteKeptFiles={onDeleteKeptFiles} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete these files' }));

    expect(onDeleteKeptFiles).not.toHaveBeenCalled();
    expect(screen.getByText(/for good\. They may be the only copy/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(onDeleteKeptFiles).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete these files' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
    expect(onDeleteKeptFiles).toHaveBeenCalledTimes(1);
  });

  it('says where to do that when the host offers neither', () => {
    render(<RunPipeline run={runKeeping({ items: 2, archives: 0 })} />);

    expect(screen.getByText(/until they are stored or you delete them in History/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /store|delete/i })).not.toBeInTheDocument();
  });

  it('says nothing for a run that kept nothing, or from an older server', () => {
    const { rerender } = render(<RunPipeline run={runKeeping(null)} onDeleteKeptFiles={vi.fn()} />);

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    rerender(<RunPipeline run={runKeeping(undefined)} onDeleteKeptFiles={vi.fn()} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

/**
 * What a finished run says about each stage.
 *
 * The QA run of the 701,447-record Google Takeout showed a green check beside
 * "Read parsing fitbit (56/57)", "Store files uploading" and "Save pushing", and a
 * "Found:" line that printed the 57 recognized files' importer ids as they were
 * stored — `google_my_activity` thirty times over.
 */
describe('RunPipeline stage sub-label', () => {
  function stageOf(overrides: Partial<ImportRunDetail['stages'][number]>): ImportRunDetail['stages'][number] {
    return {
      id: 'stage-parse',
      seq: 1,
      kind: 'parse',
      status: 'completed',
      phase: 'parsing fitbit (56/57)',
      processed: 706_689,
      total: 706_689,
      weight: 35,
      etaSeconds: null,
      durationMs: null,
      error: null,
      detail: {},
      ...overrides,
    };
  }

  function runOf(stage: ImportRunDetail['stages'][number]): ImportRunDetail {
    return { ...runWith({}), stages: [stage] };
  }

  it('does not narrate a finished stage as though it were still working', () => {
    render(<RunPipeline run={runOf(stageOf({ status: 'completed' }))} />);

    expect(screen.getByText('Read')).toBeInTheDocument();
    expect(screen.queryByText('parsing fitbit (56/57)')).not.toBeInTheDocument();
  });

  it('keeps the live sub-label on a stage that is running', () => {
    const run = { ...runOf(stageOf({ status: 'running' })), status: 'running', finishedAt: null };

    render(<RunPipeline run={run} />);

    expect(screen.getByText('parsing fitbit (56/57)')).toBeInTheDocument();
  });

  it('keeps where a stage stopped when it failed, worded as stopped', () => {
    render(<RunPipeline run={runOf(stageOf({ status: 'failed', error: 'unexpected end of mbox' }))} />);

    expect(screen.getByText('failed while parsing fitbit (56/57)')).toBeInTheDocument();
    expect(screen.queryByText('parsing fitbit (56/57)')).not.toBeInTheDocument();
  });

  it('drops the sub-label of the last attempt once Try again puts the stage back in the queue', () => {
    const run = { ...runOf(stageOf({ status: 'queued' })), status: 'queued', finishedAt: null };

    render(<RunPipeline run={run} />);

    expect(screen.queryByText(/parsing fitbit/)).not.toBeInTheDocument();
  });
});

describe('RunPipeline found line', () => {
  // 57 entries, 14 distinct — the shape of the real Takeout's parse detail.
  const RECOGNIZED = [
    'contact_list',
    'calendar',
    'calendar',
    'vcard',
    'google_voice',
    ...Array.from({ length: 30 }, () => 'google_my_activity'),
    'kmlgx',
    'google_my_activity',
    'vcard',
  ];

  it('names each service once, however many files of it were recognized', () => {
    render(<RunPipeline run={runWith({ recognized: RECOGNIZED })} />);

    const found = screen.getByText(/^Found:/);

    expect(found.textContent?.match(/google my activity/gi)).toHaveLength(1);
    expect(found.textContent?.match(/calendar/gi)).toHaveLength(1);
    expect(found.textContent?.match(/vcard/gi)).toHaveLength(1);
  });

  it('uses what the catalogue calls a service rather than its importer id', () => {
    render(
      <RunPipeline
        run={runWith({ recognized: RECOGNIZED })}
        sources={[
          { name: 'google_my_activity', title: 'Google My Activity' },
          { name: 'google_voice', title: 'Google Voice' },
        ]}
      />,
    );

    expect(screen.getByText(/^Found:/).textContent).toBe(
      'Found: contact list, calendar, vcard, Google Voice, Google My Activity, kmlgx',
    );
  });

  it('never prints a raw snake_case importer id', () => {
    render(<RunPipeline run={runWith({ recognized: RECOGNIZED })} />);

    expect(screen.getByText(/^Found:/).textContent).not.toMatch(/_/);
  });
});
