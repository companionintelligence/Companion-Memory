import { useState } from 'react';

import { useQuery } from '@apollo/client/react';
import { useDeviceLayout } from '@ci/common';
import { Button, IconButton, useToast } from '@ci/shadcn';
import { AlertCircle, Check, Circle, Loader2, Sparkles, X } from '@ci/shadcn/icons';
import { Link, type Location, useLocation } from 'react-router-dom';

import { useFeatures } from '@/common/feature';
import { gql } from '@/graphql';
import { useCurrentUser, useModel } from '@/hooks';
import { settingsSectionTarget } from '@/layouts/Main/SecondaryNavigation/selfSections';
import { readAnswerChecks } from '@/lib/answerChecks';
import { dismissGettingStarted, isGettingStartedActive } from '@/lib/gettingStarted';
import { CHAT_BASE } from '@/pages/ChatPage/chatPaths';
import { useActiveImports, useImportApi } from '@/pages/ImportPage/useImportApi';

import { FirstQuestion, firstQuestionFor } from './FirstQuestion';
import { deriveChecklist, type ChecklistStep, type StepStatus } from './firstSync';
import { RecommendedModelHint } from './RecommendedModelHint';
import { useFirstSyncStatus } from './useFirstSyncStatus';

/**
 * The checklist reads ONE number off the connections list. It used to poll
 * `GET_CONNECTIONS` — every edge, its provider and every endpoint description —
 * twice a minute on every page for the whole getting-started window, to read
 * `totalCount`. This asks for the count alone.
 */
export const GET_CONNECTION_COUNT = gql(`
  query GetConnectionCount {
    connections {
      totalCount
    }
  }
`);

const STATUS_ICON: Record<StepStatus, { Icon: typeof Check; className: string; spin?: boolean }> = {
  done: { Icon: Check, className: 'text-primary' },
  working: { Icon: Loader2, className: 'text-muted-foreground', spin: true },
  attention: { Icon: AlertCircle, className: 'text-amber-600 dark:text-amber-400' },
  todo: { Icon: Circle, className: 'text-muted-foreground' },
  unknown: { Icon: Circle, className: 'text-muted-foreground/40' },
};

/**
 * The strip that answers "did the wizard do anything?" after onboarding.
 *
 * A nine-step setup used to end on an empty Tasks page, with the first sync
 * fired off and forgotten. This sits over whatever page the user lands on and
 * says, in live numbers, what has reached their memory, what is still being
 * read or indexed, and what only they can do next: choose a chat model, add a
 * source, save an import that parsed but was never pushed.
 *
 * It is owed only to someone who has just finished onboarding (see
 * lib/gettingStarted), and the outer component costs nothing for everyone else:
 * the polling lives in the body, which is not mounted unless the banner is.
 */
export function GettingStartedBanner() {
  const { user } = useCurrentUser();
  const userId = user?.id ?? null;
  // The shell stays mounted. Recheck local progress when returning from Chat.
  const location = useLocation();
  // Local override so closing takes effect at once instead of on the next
  // render that happens to re-read storage.
  const [closedFor, setClosedFor] = useState<string | null>(null);

  if (
    !userId ||
    closedFor === userId ||
    !isGettingStartedActive(userId) ||
    readAnswerChecks(userId)?.firstUsefulAt != null
  ) {
    return null;
  }

  return (
    <GettingStartedBannerBody
      key={userId}
      userId={userId}
      location={location}
      onDismiss={() => {
        dismissGettingStarted(userId);
        setClosedFor(userId);
      }}
    />
  );
}

function GettingStartedBannerBody({
  userId,
  location,
  onDismiss,
}: {
  userId: string;
  location: Location;
  onDismiss: () => void;
}) {
  const { toast } = useToast();
  const { isMobile } = useDeviceLayout();
  const { isFeatureEnabled } = useFeatures();
  const importsEnabled = isFeatureEnabled('import.page');

  const [{ activeModels, loading: modelsLoading }] = useModel();
  const { data: connectionData } = useQuery(GET_CONNECTION_COUNT, { pollInterval: 30_000 });
  const { snapshot, refresh: refreshImports } = useActiveImports(2_000, 30_000, importsEnabled);
  const status = useFirstSyncStatus(true, importsEnabled);
  const { startPush } = useImportApi();

  // Open on desktop, folded to one line on a phone where every row of height is
  // taken from the page underneath. `null` until the user chooses.
  const [expandedChoice, setExpandedChoice] = useState<boolean | null>(null);
  const expanded = expandedChoice ?? isMobile === false;
  const [saving, setSaving] = useState(false);

  const checklist = deriveChecklist({
    hasModel: activeModels.length > 0,
    modelsLoading,
    connectionCount: connectionData ? connectionData.connections.totalCount : null,
    unpushedRuns: status.unpushedRuns,
    runningImports: importsEnabled ? (snapshot ? snapshot.batch.running + snapshot.batch.queued : null) : 0,
    runningRecords: snapshot?.batch.records ?? 0,
    // A failed refresh keeps the last counts on screen (the alert says they are the last good ones), but
    // search readiness is not known from them: an index status that did not answer is not an empty queue.
    totals: status.totals,
    indexingItems: status.error ? null : status.indexingItems,
    failedIndexingItems: status.failedIndexingItems,
  });

  const modelTarget = settingsSectionTarget('model', isMobile, location) ?? { to: '/settings/model' };
  const statusTarget = settingsSectionTarget('status', isMobile, location) ?? { to: '/settings/status' };
  const failedIndexing = status.failedIndexingItems ?? 0;
  const failedIndexingLine =
    failedIndexing === 1
      ? '1 indexing job has failed.'
      : `${failedIndexing.toLocaleString('en-US')} indexing jobs have failed.`;

  const saveToMemory = async () => {
    setSaving(true);

    try {
      const { runs } = await startPush();
      toast.success(`Saving ${runs.length} import${runs.length === 1 ? '' : 's'} to your memory.`);
      status.refresh();
      refreshImports();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'The save could not be started.');
    } finally {
      setSaving(false);
    }
  };

  const ready = checklist.allDone && !status.error && status.failedIndexingItems === 0;
  const question = ready && isFeatureEnabled('chat.page') ? firstQuestionFor(status.totals) : null;
  // Give the conversation the full viewport while the person checks a source.
  if (ready && (location.pathname === CHAT_BASE || location.pathname.startsWith(CHAT_BASE + '/'))) {
    return null;
  }

  const nextStep = checklist.steps.find((step) => step.status !== 'done' && step.status !== 'unknown');
  const headline = status.error
    ? 'Sync status needs attention'
    : question
      ? 'Check your first answer'
      : failedIndexing > 0
        ? 'Some records need attention'
        : checklist.allDone
          ? 'You’re all set'
          : `Getting started · ${checklist.doneCount} of 3`;
  // Folded, the summary names the next thing to do; open, the rows below already
  // say it, and repeating the same sentence twice in a strip is just noise.
  const summary = checklist.countsLine
    ? `In your memory now: ${checklist.countsLine}`
    : expanded
      ? 'Here’s what’s left.'
      : (nextStep?.title ?? 'Checking on your setup…');

  const action = (step: ChecklistStep) => {
    if (step.id === 'model' && step.status === 'todo') {
      return (
        <Button asChild size="sm" variant="outline">
          <Link to={modelTarget.to} state={modelTarget.state}>
            Set up a model
          </Link>
        </Button>
      );
    }

    if (step.id === 'data' && step.status === 'todo') {
      return (
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm" variant="outline">
            <Link to="/sources/connect">Connect a source</Link>
          </Button>
          {importsEnabled ? (
            <Button asChild size="sm" variant="outline">
              <Link to="/sources/import">Import data</Link>
            </Button>
          ) : null}
        </div>
      );
    }

    if (step.id === 'memory' && step.status === 'done') {
      return (
        <Button asChild size="sm" variant="outline">
          <Link to="/memory">Find a record</Link>
        </Button>
      );
    }

    if (step.id === 'memory' && step.status === 'attention' && status.unpushedRuns) {
      return (
        <Button size="sm" onClick={() => void saveToMemory()} disabled={saving}>
          {saving ? 'Saving…' : 'Save to memory'}
        </Button>
      );
    }

    if (step.id === 'memory' && step.status === 'working' && importsEnabled) {
      return (
        <Button asChild size="sm" variant="ghost">
          <Link to="/sources/import">See progress</Link>
        </Button>
      );
    }

    return null;
  };

  return (
    <section
      aria-label="Getting started"
      data-testid="getting-started"
      className="shrink-0 border-b border-border bg-card/90 px-4 py-2 text-sm"
    >
      <div className="flex items-center gap-3">
        <Sparkles className="h-4 w-4 shrink-0 text-primary" strokeWidth={1.5} aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{headline}</p>
          <p role="status" className="truncate text-xs text-muted-foreground">
            {summary}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpandedChoice(!expanded)}
        >
          {expanded ? 'Hide' : question ? 'Try it' : 'Details'}
        </Button>
        <IconButton
          variant="ghost"
          label="Dismiss getting started"
          tooltip="Dismiss"
          onClick={onDismiss}
          className="shrink-0"
        >
          <X className="h-4 w-4" />
        </IconButton>
      </div>

      {status.error || failedIndexing > 0 ? (
        <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive">
          <div className="min-w-0 flex-1 space-y-1">
            {status.error ? <p>{status.error}</p> : null}
            {failedIndexing > 0 ? <p>{failedIndexingLine} Open System status for recovery.</p> : null}
          </div>
          <Button size="sm" variant="outline" onClick={status.refresh}>
            Check again
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link to={statusTarget.to} state={statusTarget.state}>
              System status
            </Link>
          </Button>
        </div>
      ) : null}
      {expanded && question ? (
        <FirstQuestion userId={userId} key={question.label} suggestion={question} />
      ) : expanded ? (
        <ol className="mt-2 space-y-2 pb-1">
          {checklist.steps.map((step) => {
            const { Icon, className, spin } = STATUS_ICON[step.status];
            const stepAction = action(step);

            return (
              <li
                key={step.id}
                data-step={step.id}
                data-status={step.status}
                className="flex items-start gap-3"
              >
                <Icon
                  className={`mt-0.5 h-4 w-4 shrink-0 ${className}${spin ? ' animate-spin' : ''}`}
                  strokeWidth={1.5}
                  aria-hidden
                />
                <div className="min-w-0 flex-1">
                  <p className={step.status === 'done' ? 'text-muted-foreground' : 'font-medium'}>
                    {step.title}
                  </p>
                  {step.detail ? <p className="text-xs text-muted-foreground">{step.detail}</p> : null}
                  {/* Any model that answers ticks this step. Memory Desktop may still recommend another. */}
                  {step.id === 'model' && step.status === 'done' ? (
                    <RecommendedModelHint target={modelTarget} recheck={activeModels} />
                  ) : null}
                </div>
                {stepAction ? <div className="shrink-0">{stepAction}</div> : null}
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
