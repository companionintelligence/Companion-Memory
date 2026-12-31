import { useCallback, useEffect, useState } from 'react';

/**
 * Runs fetched per page. One Google Takeout session produced ~150 runs
 * (oversized media exports as loose files, one run each), so history pages by
 * keyset cursor instead of hoping one fetch covers a lifetime of imports.
 */
const RUNS_PAGE = 100;

import { Alert, Button, Card, cn } from '@ci/shadcn';
import { AlertTriangle } from '@ci/shadcn/icons';
import { useSearchParams } from 'react-router-dom';

import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';

import { runStatusLabel, serviceLabels } from './runFormat';
import { RunPipeline } from './RunPipeline';
import { ServiceBadges } from './ServiceBadges';
import { useImportApi, useRunProgress, type ImportRun, type ImportSource } from './useImportApi';

/**
 * Every import this appliance has run, newest first.
 *
 * A run started anywhere — a wizard card, the Sync step, the API — lands here,
 * and a reload mid-import reattaches to whatever is still going so a 40GB
 * Takeout does not look abandoned. Opening a run shows its live pipeline with
 * cancel and per-stage retry; closing it collapses it back into the grid.
 */
export function HistoryTab() {
  const api = useImportApi();
  const fmt = useDateTimeFormat();
  const [sources, setSources] = useState<readonly ImportSource[]>([]);
  const [runs, setRuns] = useState<readonly ImportRun[]>([]);
  const [params, setParams] = useSearchParams();
  const selected = params.get('run');
  // Never interpolate an arbitrary URL segment into a run request or a retry.
  const selectedId =
    selected && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(selected)
      ? selected.toLowerCase()
      : null;
  // Only a fresh visit without an explicit selection should auto-open a live
  // run. A delayed list response must not reopen one the user just closed.
  const [followLive, setFollowLive] = useState(selectedId == null);
  const activeRunId =
    selectedId ?? (followLive ? runs.find((entry) => entry.finishedAt == null)?.id : null) ?? null;
  const [listState, setListState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { run, refresh, error: detailError } = useRunProgress(activeRunId);

  function setActiveRunId(id: string | null) {
    const search = new URLSearchParams(params);
    if (id) {
      search.set('run', id);
    } else {
      search.delete('run');
    }

    setFollowLive(false);
    setError(null);
    setParams(search);
  }

  useEffect(() => {
    if (!api.ready) {
      return;
    }

    let current = true;
    setListState('loading');
    void api
      .listSources()
      .then(setSources)
      .catch(() => setSources([]));
    void api
      .listRuns(RUNS_PAGE)
      .then((loaded) => {
        if (!current) {
          return;
        }

        setListState('loaded');
        setRuns(loaded);
        setExhausted(loaded.length < RUNS_PAGE);
      })
      .catch(() => {
        if (current) {
          setListState('failed');
        }
      });

    return () => {
      current = false;
    };
  }, [api, attempt]);

  const handleCancel = useCallback(async () => {
    if (activeRunId == null) {
      return;
    }

    try {
      await api.cancelRun(activeRunId);
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [activeRunId, api, refresh]);

  const handleRetryStage = useCallback(
    async (stageId: string) => {
      if (activeRunId == null) {
        return;
      }

      try {
        await api.retryStage(activeRunId, stageId);
        await refresh();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeRunId, api, refresh],
  );

  /**
   * Re-queue the rows a completed push could not write.
   *
   * A separate handler from `handleRetryStage` because it is a separate kind of
   * failure: that one re-runs a stage that failed, this one revives individual
   * rows a stage that SUCCEEDED left behind.
   */
  const handleRetryFailedPush = useCallback(async () => {
    if (activeRunId == null) {
      return;
    }

    try {
      await api.retryFailedPush(activeRunId);
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [activeRunId, api, refresh]);

  const handleDeleteKeptFiles = useCallback(async () => {
    if (activeRunId == null) {
      return;
    }

    try {
      await api.deleteKeptFiles(activeRunId);
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [activeRunId, api, refresh]);

  return (
    <div className="space-y-6">
      {error ? (
        <Alert variant="destructive" className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </Alert>
      ) : null}

      {activeRunId && !run ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {detailError ? (
            <>
              <span role="alert">Could not open this import.</span>
              <Button variant="outline" size="sm" onClick={() => void refresh()}>
                Try again
              </Button>
            </>
          ) : (
            <span role="status">Loading import…</span>
          )}
          <Button variant="ghost" size="sm" onClick={() => setActiveRunId(null)}>
            Close
          </Button>
        </div>
      ) : null}

      {run ? (
        <RunPipeline
          run={run}
          onCancel={() => void handleCancel()}
          onRetryStage={(stageId) => void handleRetryStage(stageId)}
          onRetryFailedPush={() => void handleRetryFailedPush()}
          onDeleteKeptFiles={() => void handleDeleteKeptFiles()}
          onClose={() => setActiveRunId(null)}
          services={serviceLabels(run.dataSources, sources)}
          sources={sources}
        />
      ) : null}

      {listState === 'loading' ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading history…
        </p>
      ) : listState === 'failed' ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span role="alert">Could not load import history.</span>
          <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </Button>
        </div>
      ) : runs.length > 0 ? (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Earlier imports</h2>
          {/* A grid rather than full-width rows: one import's label and date
              need a column, not a screen. The server returns newest first and
              the grid flows by row, so the most recent sits top-left and the
              oldest bottom-right without any sorting here. The one column of
              a phone is named, because without it a long file name made every
              card wider than the screen and pushed View off it. */}
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {runs
              .filter((entry) => entry.id !== activeRunId)
              .slice(0, showAllRuns ? undefined : 10)
              .map((entry) => (
                <li key={entry.id}>
                  <Card className="flex h-full flex-row items-center justify-between gap-2 p-3">
                    <div className="min-w-0 space-y-1">
                      <p className="truncate font-medium">{entry.label ?? 'Import'}</p>
                      <p className="truncate text-sm text-muted-foreground">
                        {fmt.dateTime(entry.createdAt)}
                      </p>
                      {entry.records != null && (entry.records > 0 || entry.skippedRecords != null) && (
                        <p className="text-sm tabular-nums">
                          {entry.records.toLocaleString()} {entry.records === 1 ? 'record' : 'records'} pushed
                          {entry.skippedRecords
                            ? ` · ${entry.skippedRecords.toLocaleString()} skipped`
                            : null}
                        </p>
                      )}
                      {entry.fileIssues ? (
                        <p className="text-sm font-medium text-destructive">
                          {entry.fileIssues.toLocaleString()}{' '}
                          {entry.fileIssues === 1 ? 'file issue' : 'file issues'}
                        </p>
                      ) : null}
                      {/* What to do about it is said where the run opens. */}
                      {entry.photosWithoutDetails ? (
                        <p className="text-sm text-muted-foreground">
                          {entry.photosWithoutDetails.toLocaleString()}{' '}
                          {entry.photosWithoutDetails === 1 ? 'photo or video' : 'photos and videos'} without
                          details
                        </p>
                      ) : null}
                      {/* Whether it worked. The card carried a label, a date
                          and its services, so a run that FAILED looked exactly
                          like one that imported — on a surface whose whole job
                          is telling you what happened to your archives. The
                          status was on every entry the API returns and simply
                          was not rendered. Only non-success is coloured: a list
                          where every row shouts is a list you stop reading.
                          It wraps rather than being cut short: the end of "Read,
                          not in your memory yet" is the part that matters. */}
                      <p
                        className={cn(
                          'text-balance text-sm',
                          entry.status === 'failed' || entry.status === 'cancelled'
                            ? 'text-destructive'
                            : 'text-muted-foreground',
                        )}
                      >
                        {runStatusLabel(entry)}
                      </p>
                      <ServiceBadges services={serviceLabels(entry.dataSources, sources)} />
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => setActiveRunId(entry.id)}>
                      View
                    </Button>
                  </Card>
                </li>
              ))}
          </ul>

          <div className="flex gap-2">
            {!showAllRuns && runs.filter((entry) => entry.id !== activeRunId).length > 10 && (
              <Button variant="outline" size="sm" onClick={() => setShowAllRuns(true)}>
                Show all {runs.filter((entry) => entry.id !== activeRunId).length} loaded imports
              </Button>
            )}
            {showAllRuns && !exhausted && (
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore}
                onClick={() => {
                  const last = runs[runs.length - 1];

                  if (last == null) {
                    return;
                  }

                  setLoadingMore(true);
                  void api
                    .listRuns(RUNS_PAGE, { createdAt: last.createdAt, id: last.id })
                    .then((page) => {
                      setRuns((current) => [...current, ...page]);
                      setExhausted(page.length < RUNS_PAGE);
                    })
                    .catch(() => {
                      // Leave exhausted false so the button stays for a retry.
                    })
                    .finally(() => setLoadingMore(false));
                }}
              >
                {loadingMore ? 'Loading…' : `Load ${RUNS_PAGE} more`}
              </Button>
            )}
          </div>
        </section>
      ) : !activeRunId ? (
        <p className="text-sm text-muted-foreground">
          Nothing imported yet. Choose Wizard to start your first import.
        </p>
      ) : null}
    </div>
  );
}
