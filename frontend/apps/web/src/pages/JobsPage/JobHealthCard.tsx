import { useState } from 'react';

import { Button, Card, Skeleton, cn } from '@ci/shadcn';
import {
  AlertTriangle,
  CheckCircle2,
  CircleX,
  Clock,
  Info,
  Play,
  RefreshCcw,
  RotateCcw,
  Trash2,
  type LucideIcon,
} from '@ci/shadcn/icons';
import { Link } from 'react-router-dom';

import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';

import { cardPad, JobCardTitle, usePhone } from './Fold';
import { categoryChartColor, categoryLabel } from './jobCategories';
import { JOB_ICONS } from './jobsSections';
import { jobVerdicts, type JobVerdict, type VerdictTone } from './jobVerdicts';
import type { JobFilters } from './useJobsList';

type Props = {
  stateCounts: Readonly<Record<string, number>>;
  categoryCounts: Readonly<Record<string, number>>;
  crons: ReadonlyArray<{
    name: string;
    overdue?: boolean;
    lastRunAt?: string | null;
    lastSuccessAt?: string | null;
  }>;
  loading: boolean;
  onSelect: (filter: Partial<JobFilters>) => void;
  onOpenSchedules: () => void;
  /**
   * Clear terminal jobs for a Health verdict. Resolves with the server's tally
   * once it has deleted them, so the card can refresh AND say what happened.
   * Null/absent when the caller cannot clear (e.g. preview without the route).
   */
  onClearTerminal?: (scope: 'dead-letter' | 'failed') => Promise<TerminalClearResult | undefined>;
  /** Live queue counts — the same six the page used to print in its own card. */
  summary: JobsSummary | undefined;
  refreshing: boolean;
  error: string | null;
  staleSince: Date | null;
  updatedAt: Date | null;
  onRefresh: () => void;
  onSelectState: (state: string) => void;
};

/**
 * What `POST /jobs/clear` did, as it reports it.
 *
 * `retained` is the honest half and the reason this is a shape rather than a
 * count: the dead-letter scope deletes only letters the reaper has already
 * copied into `ci.pipeline_dead_letters`, so during a backlog it leaves the rest
 * behind on purpose. Without that number on screen the tile simply does not
 * reach zero, which reads as a broken button and invites a second click.
 */
export type TerminalClearResult = {
  readonly scope: 'dead-letter' | 'failed';
  readonly deleted: number;
  readonly retained: number;
};

/**
 * One sentence for what a Clear actually did.
 *
 * Reports `retained` rather than hiding it, because that number is the whole
 * reason the count above may not have moved to zero — and an operator who is not
 * told will read a working, deliberately conservative delete as a broken one.
 */
function describeClear({ deleted, retained }: TerminalClearResult): string {
  const removed = `Cleared ${deleted.toLocaleString()}.`;

  return retained > 0
    ? `${removed} ${retained.toLocaleString()} kept until the reaper has copied ${
        retained === 1 ? 'it' : 'them'
      } into Dead letters.`
    : removed;
}

/** The six states, as `GET /jobs/dashboard` reports them. */
export type JobsSummary = {
  readonly pending: number;
  readonly active: number;
  readonly retry: number;
  readonly completed: number;
  readonly failed: number;
  readonly deadLettered: number;
};

/**
 * The six queue states, in the order work moves through them. `key` reads the
 * dashboard summary; `state` is what the jobs table filters on.
 */
const STATE_TILES: ReadonlyArray<{ label: string; key: keyof JobsSummary; state: string; icon: LucideIcon }> =
  [
    { label: 'Pending', key: 'pending', state: 'created', icon: Clock },
    { label: 'Running', key: 'active', state: 'active', icon: Play },
    { label: 'Retrying', key: 'retry', state: 'retry', icon: RotateCcw },
    { label: 'Completed', key: 'completed', state: 'completed', icon: CheckCircle2 },
    { label: 'Failed', key: 'failed', state: 'failed', icon: CircleX },
    { label: 'Dead-lettered', key: 'deadLettered', state: 'dead-letter', icon: JOB_ICONS['Dead letters'] },
  ];

/** Explain the appliance-wide counts first, then offer filters and the category breakdown. */
export function JobHealthCard({
  stateCounts,
  categoryCounts,
  crons,
  loading,
  onSelect,
  onOpenSchedules,
  onClearTerminal,
  summary,
  refreshing,
  error,
  staleSince,
  updatedAt,
  onRefresh,
  onSelectState,
}: Props) {
  const phone = usePhone();
  const fmt = useDateTimeFormat();
  const verdicts = jobVerdicts({ stateCounts, categoryCounts, crons });

  const total = Object.values(stateCounts).reduce((sum, n) => sum + n, 0);

  // The bar's denominator is the CATEGORY total, not the state total.
  //
  // They are different sets. `stateCounts` honours the category and type
  // filters; `categoryCounts` deliberately ignores them so each chip can show
  // what picking it would yield. Dividing an unfiltered slice by a filtered
  // total made the segments overflow their track the moment any category was
  // selected — on `/jobs?category=llm` the total was 262 while the ingest slice
  // alone was 5,977, i.e. a segment 22x the width of the bar.
  const categoryTotal = Object.values(categoryCounts).reduce((sum, n) => sum + n, 0);
  const slices = Object.entries(categoryCounts)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  const shown = slices.slice(0, 5);
  const rest = slices.slice(5).reduce((sum, [, count]) => sum + count, 0);
  const emptyCategories = Object.values(categoryCounts).filter((count) => count === 0).length;

  return (
    <Card className="gap-4">
      <Card.Header className={cn('flex flex-col items-stretch gap-1', cardPad(phone))}>
        <div className="flex items-center justify-between gap-2">
          <JobCardTitle section="Health" />
          <Button
            variant="outline"
            size={phone ? 'icon' : 'sm'}
            onClick={onRefresh}
            aria-busy={refreshing || undefined}
            title={phone ? (refreshing ? 'Refreshing' : 'Refresh') : undefined}
          >
            <RefreshCcw aria-hidden className={cn(refreshing && 'motion-safe:animate-spin')} />
            <span className={phone ? 'sr-only' : undefined}>{refreshing ? 'Refreshing' : 'Refresh'}</span>
          </Button>
        </div>
        <Card.Description>
          {updatedAt
            ? `What the job system is doing, and whether any of it needs you — as of ${fmt.time(updatedAt, {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}`
            : 'What the job system is doing, and whether any of it needs you.'}
        </Card.Description>
        <p className="text-xs text-muted-foreground">
          These counts cover the whole appliance.{' '}
          <Link className="font-medium text-primary underline underline-offset-2" to="/settings/status">
            Check your account’s progress
          </Link>
        </p>
      </Card.Header>
      <Card.Content className={cn('space-y-4', cardPad(phone))}>
        {staleSince ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg border border-ci-warning-border bg-ci-warning-bg p-3 text-sm text-ci-warning"
          >
            <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">
              Showing data from {fmt.time(staleSince)} — refreshes have been failing since then
              {error ? ` (${error})` : ''}.
            </span>
          </div>
        ) : error ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
          >
            <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        ) : null}

        {loading && total === 0 ? (
          <Skeleton className="h-24 w-full" />
        ) : verdicts.length === 0 ? (
          // Deliberately not "all healthy": nothing has been read yet, and a
          // page that reassures before it knows has lied once.
          <p className="text-sm text-muted-foreground">
            No job history yet on this appliance — nothing has been queued.
          </p>
        ) : (
          <ul className="divide-y divide-hairline rounded-md border border-hairline">
            {verdicts.map((verdict) => (
              <VerdictRow
                key={verdict.id}
                verdict={verdict}
                onSelect={onSelect}
                onOpenSchedules={onOpenSchedules}
                onClearTerminal={onClearTerminal}
              />
            ))}
          </ul>
        )}

        {/* The six live counts, under the verdicts rather than in a card of
            their own. They were six equal boxes above this one, which put
            "Dead-lettered 8,535" at exactly the weight of "Retrying 0" and
            repeated, in tiles, the two figures the sentences above had already
            called out. Kept because they are the working set an operator
            filters by, and each is still a shortcut into the table — a number
            you cannot click is one you have to go hunting for. */}
        {loading && !summary ? (
          <Skeleton className="h-10 w-full" />
        ) : (
          <div
            role="group"
            aria-label="Filter by job state"
            className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6"
          >
            {STATE_TILES.map((tile) => {
              const value = summary?.[tile.key] ?? 0;
              const Icon = tile.icon;

              return (
                <button
                  key={tile.state}
                  type="button"
                  onClick={() => onSelectState(tile.state)}
                  className={cn(
                    'min-w-0 rounded-md border border-hairline bg-primary/5 px-3 py-2 text-left transition-colors hover:border-primary focus-visible:outline-2 focus-visible:outline-ring',
                    // Zero is not worth the ink of a live count: it stays
                    // readable and clickable, it just stops competing.
                    value === 0 && 'text-muted-foreground',
                  )}
                >
                  <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <Icon aria-hidden className="size-4 shrink-0 text-primary" />
                    {tile.label}
                  </span>{' '}
                  <span className="mt-1 block text-lg font-semibold tabular-nums wrap-anywhere">
                    {value.toLocaleString()}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {slices.length > 0 && categoryTotal > 0 ? (
          <div>
            <div className="flex h-2 overflow-hidden rounded-full bg-muted" role="presentation">
              {shown.map(([category, count]) => (
                <span
                  key={category}
                  className="h-full"
                  style={{
                    width: `${(count / categoryTotal) * 100}%`,
                    background: categoryChartColor(category),
                  }}
                />
              ))}
              {rest > 0 ? (
                <span
                  className="h-full bg-muted-foreground/50"
                  style={{ width: `${(rest / categoryTotal) * 100}%` }}
                />
              ) : null}
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {shown.map(([category, count]) => (
                <button
                  key={category}
                  type="button"
                  onClick={() => onSelect({ category, type: '', offset: 0 })}
                  className="inline-flex min-h-7 items-center gap-1.5 rounded hover:text-primary hover:underline"
                >
                  <span
                    aria-hidden
                    className="h-2 w-2 shrink-0 rounded-sm"
                    style={{ background: categoryChartColor(category) }}
                  />
                  {categoryLabel(category)}
                  <span className="tabular-nums">{count.toLocaleString()}</span>
                </button>
              ))}
              {rest > 0 ? <span className="tabular-nums">Other {rest.toLocaleString()}</span> : null}
              {emptyCategories > 0 ? (
                <span className="text-muted-foreground">
                  · {emptyCategories} {emptyCategories === 1 ? 'category' : 'categories'} empty
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </Card.Content>
    </Card>
  );
}

const TONE: Record<VerdictTone, { wrap: string; icon: LucideIcon; iconClass: string }> = {
  critical: { wrap: 'bg-ci-danger-bg', icon: AlertTriangle, iconClass: 'text-destructive' },
  warning: { wrap: '', icon: Info, iconClass: 'text-warning' },
  ok: { wrap: 'bg-ci-success-bg', icon: CheckCircle2, iconClass: 'text-success' },
};

/**
 * One verdict.
 *
 * Show sits at the end of the copy as a text action — it runs the filter the
 * sentence was computed from, so a wrong number is visible the moment you open
 * the table. Clear (when offered) is a real button on the right: it deletes the
 * terminal rows the sentence named, after a confirm.
 */
function VerdictRow({
  verdict,
  onSelect,
  onOpenSchedules,
  onClearTerminal,
}: {
  verdict: JobVerdict;
  onSelect: (filter: Partial<JobFilters>) => void;
  onOpenSchedules: () => void;
  onClearTerminal?: (scope: 'dead-letter' | 'failed') => Promise<TerminalClearResult | undefined>;
}) {
  const tone = TONE[verdict.tone];
  const Icon =
    verdict.action === 'View schedules'
      ? JOB_ICONS.Schedules
      : (STATE_TILES.find((tile) => tile.state === verdict.filter?.state)?.icon ?? tone.icon);
  const canShow = verdict.filter != null || verdict.action === 'View schedules';
  const canClear = verdict.clearScope != null && onClearTerminal != null;
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState<TerminalClearResult | null>(null);
  /**
   * Why the last Clear did nothing.
   *
   * Previously the promise simply escaped (`onClick={() => void onClear()}`),
   * so a rejected POST left the button looking like it had worked and the count
   * looking like it had not — indistinguishable from the conservative
   * dead-letter delete deliberately keeping rows. The routine rejection now is a
   * 403: `POST /jobs/clear` is appliance-wide and admin-gated wherever an admin
   * exists, so a non-admin pressing this must be told which of the two happened.
   */
  const [clearError, setClearError] = useState<string | null>(null);

  const onShow = () => {
    if (verdict.filter) {
      onSelect(verdict.filter);

      return;
    }

    onOpenSchedules();
  };

  const onClear = async () => {
    if (!verdict.clearScope || !onClearTerminal || clearing) {
      return;
    }

    // Says what will actually happen, which for dead letters is NOT "every one
    // of them". The server deletes only the copies already harvested into the
    // Dead letters table on this same page; anything the reaper has not reached
    // is kept, because its payload is frequently the only surviving copy of the
    // record. A prompt promising more than that is how an operator consents to a
    // loss they were not offered.
    const label =
      verdict.clearScope === 'dead-letter'
        ? 'Permanently delete the dead-lettered jobs already copied into Dead letters? ' +
          'Any not copied yet are kept until they have been.'
        : 'Permanently delete every failed job on this appliance?';

    if (!window.confirm(label)) {
      return;
    }

    setClearing(true);
    setClearError(null);

    try {
      // `?? null` rather than a zeroed placeholder: a response with no body
      // means we do not know what happened, and "Cleared 0" is a claim about
      // the appliance, not an absence of one.
      setCleared((await onClearTerminal(verdict.clearScope)) ?? null);
    } catch (err: unknown) {
      setCleared(null);
      setClearError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  return (
    <li
      className={cn(
        'flex items-start gap-2 px-3 py-2.5 first:rounded-t-md last:rounded-b-md sm:gap-3 sm:px-4',
        tone.wrap,
      )}
    >
      <Icon aria-hidden className={cn('mt-0.5 size-4 shrink-0', tone.iconClass)} />
      <div className="min-w-0 flex-1 wrap-anywhere">
        <p className="text-sm font-semibold leading-snug">{verdict.headline}</p>
        <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
          {clearError ? (
            <span role="alert" className="text-destructive">
              Nothing was cleared: {clearError}{' '}
            </span>
          ) : null}
          {cleared ? <span>{describeClear(cleared)} </span> : null}
          {verdict.detail ? <span>{verdict.detail} </span> : null}
          {canShow ? (
            <button
              type="button"
              onClick={onShow}
              className="font-semibold text-primary underline underline-offset-2 hover:no-underline"
            >
              {verdict.action ?? 'Show'}
            </button>
          ) : null}
        </p>
      </div>
      {canClear ? (
        <Button
          size="sm"
          variant="outline"
          className="shrink-0 self-center text-xs max-device:min-h-11"
          disabled={clearing}
          aria-busy={clearing || undefined}
          onClick={() => void onClear()}
        >
          <Trash2 aria-hidden className="hidden text-destructive device:block" />
          {clearing ? 'Clearing…' : 'Clear'}
        </Button>
      ) : null}
    </li>
  );
}
