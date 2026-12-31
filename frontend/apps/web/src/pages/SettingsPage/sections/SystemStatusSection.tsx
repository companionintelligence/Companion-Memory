import { useCallback, useEffect, useState } from 'react';

import { fetchJson, formatBytes, IEC_UNITS, isTauriPlatform } from '@ci/common';
import { Button } from '@ci/shadcn';
import { AlertCircle, Check } from '@ci/shadcn/icons';
import { Link, useLocation } from 'react-router-dom';

import { useFeatures } from '@/common/feature';
import { useSessionAuth } from '@/hooks/useSessionAuth';
import { formatDuration } from '@/pages/ImportPage/runFormat';

interface Operations {
  at: string;
  ok: boolean;
  syncEnabled: boolean;
  dependencies: Array<{ name: string; ok: boolean; detail?: string }>;
  connections: {
    connected: number;
    needsSignIn: number;
    syncing: number;
    lastSyncedAt: string | null;
  } | null;
  /** Present for administrators only. */
  backup?: { state: string; lastSuccessAt?: string; bytes?: number; coverage?: string } | null;
  downloadStorage?: { freeBytes: number | null; reserveBytes: number } | null;
  processing: {
    detail?: string;
    oldestDueAt?: string | null;
    completedLastHour?: number;
    waiting?: number;
    active?: number;
    failed?: number;
    delayed?: number;
    lastCompletedAt?: string | null;
  };
}

const LABELS: Record<string, string> = {
  postgres: 'Your database',
  llm: 'Chat model',
  files: 'Photos and attachments',
  summaries: 'Summaries',
  documents: 'Document reading',
  predictions: 'Behavior predictions',
  connections: 'Connected sources',
};

const REFRESH_EVERY_MS = 30_000;

/** A check that never answers must end as a failed refresh, not leave the page on "Checking…". */
const REFRESH_TIMEOUT_MS = 10_000;

function readableDetail(detail: string): string {
  if (detail.startsWith('probe failed')) {
    return 'This service could not be reached. Check that it is running.';
  }

  if (detail.startsWith('timed out')) {
    return 'This service took too long to answer. Try checking again.';
  }

  return detail;
}

function AccountProgress({ status }: { status: Operations }) {
  const { isFeatureEnabled } = useFeatures();
  const { processing, downloadStorage } = status;
  const { waiting, active, failed, oldestDueAt, completedLastHour, lastCompletedAt, delayed } = processing;
  // Measure against the server's snapshot time. A stale check should not look live.
  const age = oldestDueAt ? formatDuration((Date.parse(status.at) - Date.parse(oldestDueAt)) / 1000) : null;
  const storageOptions = { units: IEC_UNITS, trimZeros: true };

  return (
    <section aria-labelledby="account-progress" className="space-y-2 text-sm">
      <h3 id="account-progress" className="text-base font-semibold">
        Your background work
      </h3>
      {waiting == null ? (
        <p role="alert">
          {processing.detail ? readableDetail(processing.detail) : 'Could not check processing progress.'}
        </p>
      ) : (
        <>
          <p className="tabular-nums">
            {waiting.toLocaleString()} waiting · {active?.toLocaleString() ?? 'Unknown'} processing ·{' '}
            {failed?.toLocaleString() ?? 'Unknown'} failed jobs
          </p>
          <dl className="grid gap-2 sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Longest wait past due</dt>
              <dd>{age ?? (oldestDueAt === null ? 'None due' : 'Unknown')}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Completed in the last hour</dt>
              <dd>{completedLastHour?.toLocaleString() ?? 'Unknown'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Last job completed</dt>
              <dd>
                {lastCompletedAt ? new Date(lastCompletedAt).toLocaleString() : 'No completion reported'}
              </dd>
            </div>
          </dl>
          {delayed ? (
            <p role="alert" className="rounded-md border border-amber-500/50 p-2">
              {delayed.toLocaleString()} {delayed === 1 ? 'job has' : 'jobs have'} waited over 15 minutes past
              the scheduled start or run for over two hours.
            </p>
          ) : null}
          {waiting > 0 || active ? (
            <p className="text-muted-foreground">
              A shrinking queue and recent completions indicate progress. If the oldest wait keeps growing
              without new completions, check the worker.
            </p>
          ) : null}
          {isFeatureEnabled('jobs.page') && (waiting > 0 || active || failed) ? (
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2">
              <span className="text-muted-foreground">Across the appliance</span>
              {waiting > 0 && (
                <Link className="underline underline-offset-2" to="/jobs?state=created">
                  Waiting jobs
                </Link>
              )}
              {active ? (
                <Link className="underline underline-offset-2" to="/jobs?state=active">
                  Running jobs
                </Link>
              ) : null}
              {failed ? (
                <Link className="underline underline-offset-2" to="/jobs?state=failed">
                  Failed jobs
                </Link>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      <p className="text-muted-foreground">
        {status.connections?.lastSyncedAt
          ? `Last source sync: ${new Date(status.connections.lastSyncedAt).toLocaleString()}`
          : 'No completed source sync recorded yet.'}
      </p>
      {downloadStorage && (
        <div className="space-y-1 border-t border-border pt-3">
          <h3 className="font-medium">Appliance storage for cloud downloads</h3>
          <p>
            {downloadStorage.freeBytes == null
              ? 'Free space unknown'
              : `${formatBytes(downloadStorage.freeBytes, storageOptions)} free`}{' '}
            · {formatBytes(downloadStorage.reserveBytes, storageOptions)} reserved
          </p>
          {downloadStorage.freeBytes != null && downloadStorage.freeBytes <= downloadStorage.reserveBytes && (
            <p role="alert">
              The appliance has reached its storage reserve. Free space before starting another download.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

export function SystemStatusSection() {
  const { ready, headers } = useSessionAuth();
  const { isFeatureEnabled } = useFeatures();
  const location = useLocation();
  const [status, setStatus] = useState<Operations | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!ready) {
      return;
    }

    setBusy(true);

    try {
      const value = await fetchJson<Operations>('/api/health/operations', {
        headers,
        timeout: REFRESH_TIMEOUT_MS,
      });

      if (!value) {
        throw new Error('No status returned');
      }

      // Only a good answer replaces the last one: a failed refresh leaves it on screen, marked stale.
      setStatus(value);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      setBusy(false);
    }
  }, [ready, headers]);

  useEffect(() => {
    void refresh();

    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void refresh();
      }
    }, REFRESH_EVERY_MS);

    return () => window.clearInterval(timer);
  }, [refresh]);

  const syncNow = async () => {
    setSyncing(true);
    setNotice(null);

    try {
      const result = await fetchJson<{ disabledReason?: string; enqueued: number; skipped: number }>(
        '/api/connections/sync-now',
        { method: 'POST', headers },
      );

      if (!result) {
        throw new Error('No response');
      }

      setNotice(
        result.disabledReason
          ? 'Automatic syncing is paused on this Memory. Ask its administrator to enable scheduled connection sync.'
          : result.enqueued > 0
            ? 'Sync started. Progress will appear here as records arrive.'
            : result.skipped > 0
              ? 'A sync is already in progress.'
              : 'No sources are ready to sync. Connect a source or sign in again.',
      );
      await refresh();
    } catch {
      setNotice('Sync could not start. Check your connection and retry.');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">System status</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            See what is ready, what is still processing, and what needs your attention.
          </p>
        </div>
        <Button variant="outline" className="min-h-11" onClick={() => void refresh()} disabled={busy}>
          {busy ? 'Checking…' : 'Check again'}
        </Button>
      </div>
      {refreshFailed && (
        <p role="alert" className="text-sm text-destructive">
          Could not reach your Memory. Check your connection, then try again.
          {status ? ' The results below are from the last successful check and may be out of date.' : ''}
        </p>
      )}
      {status && (
        <>
          <p role="status" className="text-sm text-muted-foreground">
            {refreshFailed ? 'Last successful check' : 'Checked'} {new Date(status.at).toLocaleString()}
          </p>
          <AccountProgress status={status} />
          <section aria-labelledby="service-readiness" className="border-t border-border pt-4">
            <h3 id="service-readiness" className="text-base font-semibold">
              Service readiness
            </h3>
            <p className="text-sm text-muted-foreground">
              Ready means a service answered this check. Imports and indexing can still be in progress.
            </p>
            <ul className="divide-y divide-border">
              {status.dependencies
                .filter((part) => part.name !== 'processing')
                .map((part) => (
                  <li key={part.name} className="flex items-start gap-3 py-3">
                    {part.ok ? (
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
                    ) : (
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        {LABELS[part.name] ?? part.name} · {part.ok ? 'Ready' : 'Needs attention'}
                      </p>
                      {part.detail && (
                        <p className="mt-1 text-sm text-muted-foreground">{readableDetail(part.detail)}</p>
                      )}
                    </div>
                  </li>
                ))}
            </ul>
          </section>
          {status.backup && (
            <div className="space-y-2 border-t border-border pt-4 text-sm">
              <p className="font-medium">
                Appliance backup ·{' '}
                {status.backup.state === 'complete'
                  ? 'Up to date'
                  : status.backup.state === 'not_configured'
                    ? 'Not configured'
                    : 'Needs attention'}
              </p>
              <p className="text-muted-foreground">
                {status.backup.lastSuccessAt
                  ? `Last complete backup: ${new Date(status.backup.lastSuccessAt).toLocaleString()}`
                  : 'No verified complete backup reported.'}
              </p>
              {status.backup.bytes != null && (
                <p className="text-muted-foreground">
                  {(status.backup.bytes / (1024 * 1024)).toFixed(1)} MB in the last snapshot
                </p>
              )}
              <p className="text-muted-foreground">
                {status.backup.coverage ??
                  (isTauriPlatform()
                    ? 'Memory Desktop doesn’t make backups. You can export your data in Settings > Your data, but that file can only be imported into this same account, not into a new installation.'
                    : 'Configure the complete appliance backup schedule and mount its status file to monitor recovery readiness.')}
              </p>
            </div>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button className="min-h-11" onClick={() => void syncNow()} disabled={syncing}>
          {syncing ? 'Starting…' : 'Sync now'}
        </Button>
        <Button asChild variant="outline" className="min-h-11">
          <Link to="/sources/connect">Manage sources</Link>
        </Button>
        {/* Carries the page this dialog opened over, so closing Settings still returns there. */}
        <Button asChild variant="outline" className="min-h-11">
          <Link to="/settings/model" state={location.state}>
            Check model
          </Link>
        </Button>
        {isFeatureEnabled('import.page') && (
          <Button asChild variant="outline" className="min-h-11">
            <Link to="/sources/import?view=history">Import history</Link>
          </Button>
        )}
        {/* The Jobs routes exist only while `jobs.page` is on; without it this would be a 404. */}
        {isFeatureEnabled('jobs.page') && (
          <Button asChild variant="outline" className="min-h-11">
            <Link to="/jobs">View jobs</Link>
          </Button>
        )}
      </div>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
    </div>
  );
}
