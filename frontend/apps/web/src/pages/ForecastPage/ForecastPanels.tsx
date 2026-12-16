import { useMemo } from 'react';

import { Card, cn } from '@ci/shadcn';

import type { ForecastBucket } from '@/api/useForecastService';
import { forecastModelName, l0Background } from '@/components/ForecastStrip/ForecastStrip';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';
import { normalizeClass } from '@/lib/activityPalette';
import { HOUR_MINUTE, type DateTimeFormatter } from '@/lib/dateTimeFormat';
import { placeVisible } from '@/lib/forecastDisplay';

import { COMMIT_MASS, branchPick, formatSlotClock, pickOpenSlot, rankSaccades } from './forageModel';
import {
  FIRST_ISSUE_METHOD,
  HEATMAP_COLUMNS,
  MINUTES_PER_SLOT,
  buildHeatmapRows,
  formatClock,
  formatRowLabel,
  tallyDivergence,
  type HeatmapCell,
} from './heatmapModel';

type MetricForecast = {
  metric: string;
  status: string;
  points: Array<{ date: string; q10: number; q50: number; q90: number }>;
};

type HistoryDay = {
  date: string;
  buckets: Array<{
    bucketIndex: number;
    predictedL0: Array<{ label: string; probability: number }>;
    actualL0?: string | null;
    issuedL0?: string | null;
    decisionPolicy?: string | null;
  }>;
};

type PlaceItem = {
  lat: number;
  lng: number;
  visits: number;
  share: number;
  label?: string | null;
  probability?: number;
  backoffLevel?: string | null;
};

type CalibrationScore = {
  nBuckets?: number | null;
  l0Top1Acc?: number | null;
  ece?: number | null;
  driftFlag: boolean;
  scoringMethod?: string | null;
  issuedDecisionCount?: number | null;
  issuedDecisionAgreement?: number | null;
};

function topLabel(
  entries: Array<{ label: string; probability: number }>,
): { label: string; probability: number } | null {
  const top = [...entries].sort((a, b) => b.probability - a.probability)[0];

  return top ?? null;
}

function baselineProbability(historyDays: HistoryDay[], bucketIndex: number, label: string): number | null {
  const samples = historyDays.flatMap((day) => {
    const bucket = day.buckets.find((item) => item.bucketIndex === bucketIndex);
    if (!bucket) {
      return [];
    }

    return [bucket.predictedL0.find((entry) => entry.label === label)?.probability ?? 0];
  });

  if (samples.length < 2) {
    return null;
  }

  return samples.reduce((sum, value) => sum + value, 0) / samples.length;
}

export function OccupancyHonestyPanel() {
  return (
    <Card data-testid="occupancy-honesty">
      <Card.Header>
        <Card.Title>One winner per quarter-hour</Card.Title>
        <Card.Description>
          Each 15-minute bucket keeps one L0 + one L1. Anchor events beat ambient media; duration only breaks
          ties inside a tier.
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-3 text-sm">
        <p className="text-muted-foreground">
          A 30-second dentist visit outranks fourteen minutes of Spotify. Losers stay in the L0 occupancy mix
          on the winning token so evening Listening can still colour the strip.
        </p>
        <dl className="grid gap-2 sm:grid-cols-2">
          <div>
            <dt className="text-[10px] text-muted-foreground">Counted</dt>
            <dd>The salient L0 + L1 in each 15-minute bucket</dd>
          </div>
          <div>
            <dt className="text-[10px] text-muted-foreground">Not counted</dt>
            <dd>Ambient names on the week forecast; song titles as life labels</dd>
          </div>
          <div>
            <dt className="text-[10px] text-muted-foreground">Day kernel</dt>
            <dd>Recency × weekday × month × coverage — weights days, not labels</dd>
          </div>
          <div>
            <dt className="text-[10px] text-muted-foreground">Summary fill</dt>
            <dd>Gap tokens at 0.7, only where no event already sits</dd>
          </div>
        </dl>
      </Card.Content>
    </Card>
  );
}

export function BranchTexturePanel({ buckets, nowMs }: { buckets: ForecastBucket[]; nowMs?: number }) {
  const fmt = useDateTimeFormat();
  const slot = useMemo(() => pickOpenSlot(buckets, nowMs ?? Date.now()), [buckets, nowMs]);
  if (!slot) {
    return null;
  }

  const pick = branchPick(slot);
  const clock = formatSlotClock(slot.startTime, fmt);

  return (
    <Card data-testid="branch-texture">
      <Card.Header>
        <Card.Title>Branches for {clock}</Card.Title>
        <Card.Description>
          The most unsettled upcoming half-hour. Slider 1 is L0 (the branch). Slider 2 is L1 under that slot
          (the permutation) — Forager&apos;s who-you-meet factor, on the labels we actually have. A pick
          commits at mass {Math.round(COMMIT_MASS * 100)}%.
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-4">
        <div>
          <div className="mb-2 text-[10px] text-muted-foreground">
            Branch · L0
            {pick.ready ? ` · committed ${pick.branch}` : ' · not ready'}
          </div>
          <div className="flex flex-col gap-1.5">
            {pick.branches.slice(0, 5).map((row) => (
              <div key={row.label} className="flex items-center gap-2 text-sm">
                <span className="w-24 shrink-0 truncate font-medium">{row.label}</span>
                <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-sm bg-muted">
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.round(row.mass * 100)}%`,
                      backgroundColor: l0Background(normalizeClass(row.label)),
                    }}
                  />
                </div>
                <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground">
                  {Math.round(row.mass * 100)}%
                </span>
              </div>
            ))}
          </div>
        </div>
        {pick.permutations.length > 0 && (
          <div>
            <div className="mb-2 text-[10px] text-muted-foreground">
              Permutations · L1
              {pick.texture ? ` · ${pick.texture}` : ' · still mixed'}
            </div>
            <div className="flex flex-col gap-1.5">
              {pick.permutations.slice(0, 5).map((row) => (
                <div key={row.label} className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                  <span className="tabular-nums text-muted-foreground">{Math.round(row.mass * 100)}%</span>
                </div>
              ))}
            </div>
          </div>
        )}
        <p className="text-sm text-muted-foreground">
          {pick.ready
            ? `Branch is committed. Texture ${pick.texture ? `is ${pick.texture}` : 'has not crossed the same bar'} — more facts under this L0 would fill that slider.`
            : `Entropy is still high. Forager would keep sampling the lake instead of calling ${clock}.`}
        </p>
      </Card.Content>
    </Card>
  );
}

export function SaccadePanel({
  buckets,
  historyDays = [],
  nowMs,
}: {
  buckets: ForecastBucket[];
  historyDays?: HistoryDay[];
  nowMs?: number;
}) {
  const fmt = useDateTimeFormat();
  const slot = useMemo(() => pickOpenSlot(buckets, nowMs ?? Date.now()), [buckets, nowMs]);
  const ranked = useMemo(
    () => (slot ? rankSaccades(historyDays, slot.bucketIndex, slot.l0Probs) : []),
    [historyDays, slot],
  );
  if (!slot || ranked.length === 0) {
    return null;
  }

  const clock = formatSlotClock(slot.startTime, fmt);

  return (
    <Card className="lg:col-span-2" data-testid="saccade-panel">
      <Card.Header>
        <Card.Title>What would collapse {clock}</Card.Title>
        <Card.Description>
          Discrete saccades over history days, not pixels. Ranked by how much that day&apos;s same
          quarter-hour disagrees with tomorrow (KL). High disagreement is high epistemic value — reading that
          slice would move the call. Matrices that never fill: duration, source type, L2.
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-3">
        <div className="flex flex-col gap-2">
          {ranked.map((row, index) => (
            <div key={row.date} className="flex items-baseline justify-between gap-3 text-sm">
              <span className="w-6 shrink-0 tabular-nums text-muted-foreground">{index + 1}</span>
              <span className="w-28 shrink-0 font-medium">{formatRowLabel(row.date)}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {row.observed
                  ? `inferred ${row.observed}`
                  : row.predicted
                    ? `predicted ${row.predicted}`
                    : 'no label'}
              </span>
              <span className="tabular-nums text-muted-foreground">KL {row.kl.toFixed(2)}</span>
            </div>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">
          This ranking is a reading of the histogram we already serve. It does not yet drive which events get
          labeled, how long they count, or what the summary gap-fill writes.
        </p>
      </Card.Content>
    </Card>
  );
}

export function NextUpPanel({
  buckets,
  historyDays = [],
}: {
  buckets: ForecastBucket[];
  historyDays?: HistoryDay[];
}) {
  const fmt = useDateTimeFormat();
  const now = Date.now();
  const upcoming = buckets
    .filter((bucket) => new Date(bucket.startTime).getTime() >= now)
    .slice(0, 8)
    .map((bucket) => {
      const top = topLabel(bucket.l0Probs);
      const l1 = topLabel(bucket.l1Probs);
      const baseline = top ? baselineProbability(historyDays, bucket.bucketIndex, top.label) : null;
      const deltaPp = top && baseline != null ? Math.round((top.probability - baseline) * 100) : null;

      return { bucket, top, l1, deltaPp };
    })
    .filter((row) => row.top);

  if (upcoming.length === 0) {
    return null;
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>Next up</Card.Title>
        <Card.Description>
          Coming slots vs your usual baseline. Deltas hide until history exists.
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-2">
        {upcoming.map(({ bucket, top, l1, deltaPp }) => (
          <div key={bucket.bucketIndex} className="flex items-baseline justify-between gap-3 text-sm">
            <span className="w-16 shrink-0 text-muted-foreground">
              {fmt.time(bucket.startTime, HOUR_MINUTE)}
            </span>
            <span className="min-w-0 flex-1 truncate font-medium">
              {top?.label}
              {l1 && l1.probability > 0.1 ? (
                <span className="text-muted-foreground"> · {l1.label.slice(0, 28)}</span>
              ) : null}
            </span>
            <span className="tabular-nums text-muted-foreground">
              {Math.round((top?.probability ?? 0) * 100)}%
            </span>
            {deltaPp != null && (
              <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground">
                {deltaPp > 0 ? '+' : ''}
                {deltaPp} pp
              </span>
            )}
          </div>
        ))}
      </Card.Content>
    </Card>
  );
}

const METRIC_LABELS: Record<string, string> = {
  avg_sentiment: 'Sentiment',
  screen_minutes: 'Screen time',
  n_conversations: 'Conversations',
  km_traveled: 'Distance',
};

export function MetricBandsPanel({ metrics }: { metrics: MetricForecast[] }) {
  const visible = metrics.filter((metric) => metric.status === 'OK' && metric.points.length > 0);
  if (visible.length === 0) {
    return null;
  }

  return (
    <Card>
      <Card.Header>
        <Card.Title>Metric forecast</Card.Title>
        <Card.Description>Next-day outlook (q10–q90 band, q50 point) from the daily store.</Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-2 text-sm">
        {visible.map((metric) => {
          const next = metric.points[0];

          return (
            <div key={metric.metric} className="flex items-baseline justify-between">
              <span className="text-muted-foreground">
                {METRIC_LABELS[metric.metric] ?? metric.metric.replace(/_/g, ' ')}
              </span>
              <span className="font-medium">
                {next.q10.toFixed(1)} – {next.q90.toFixed(1)}
                <span className="text-muted-foreground"> (≈ {next.q50.toFixed(1)} next)</span>
              </span>
            </div>
          );
        })}
      </Card.Content>
    </Card>
  );
}

export function NextPlacesPanel({ places }: { places: PlaceItem[] }) {
  const visible = places.filter(placeVisible);
  if (visible.length === 0) {
    return null;
  }

  const backoff = visible[0]?.backoffLevel;

  return (
    <Card>
      <Card.Header>
        <Card.Title>Next places</Card.Title>
        <Card.Description>
          Likely next stay from your recent place transitions, given where you are and the time of day
          {backoff ? ` (${backoff.replace(/_/g, ' ').toLowerCase()})` : ''}.
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-2 text-sm">
        {visible.map((place) => {
          const probability = place.probability ?? place.share;

          return (
            <div key={`${place.lat},${place.lng}`} className="flex items-baseline justify-between">
              <span className="min-w-0 flex-1 truncate font-medium">
                {place.label?.trim() || `${place.lat.toFixed(3)}, ${place.lng.toFixed(3)}`}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {Math.round(probability * 100)}%{place.visits > 0 ? ` · ${place.visits} stays` : ''}
              </span>
            </div>
          );
        })}
      </Card.Content>
    </Card>
  );
}

export function CalibrationPanel({ family, score }: { family: string; score: CalibrationScore | null }) {
  const model = forecastModelName(family);
  if (score?.scoringMethod != null && score.scoringMethod !== FIRST_ISSUE_METHOD) {
    return (
      <Card>
        <Card.Header>
          <Card.Title>Forecast agreement</Card.Title>
          <Card.Description>
            This version of Memory cannot interpret the latest {model} score.
          </Card.Description>
        </Card.Header>
      </Card>
    );
  }

  const replay = /^b[012]$/.test(family);
  const count = score?.issuedDecisionCount;
  const agreement = score?.issuedDecisionAgreement;
  const hasChoices =
    score?.scoringMethod === FIRST_ISSUE_METHOD &&
    count != null &&
    Number.isSafeInteger(count) &&
    count > 0 &&
    agreement != null &&
    agreement >= 0 &&
    agreement <= 1;

  return (
    <Card>
      <Card.Header>
        <Card.Title>Forecast agreement</Card.Title>
        <Card.Description>
          {score
            ? 'Memory compares forecasts with a label inferred later from your data. Both can be wrong. An issued choice can differ from the activity with the highest probability.'
            : `No score is available for ${model} yet. Memory needs past forecasts and later activity labels to compare.`}
        </Card.Description>
      </Card.Header>
      {score && (
        <Card.Content className="flex flex-col gap-1 text-sm">
          <div>
            {replay
              ? `This score replays the ${model} on earlier days.`
              : `Your most recently logged forecast used ${model}.`}
          </div>
          {!replay && (
            <div>
              {hasChoices
                ? `Issued activity match · ${Math.round(agreement * 100)}% across ${count} ${count === 1 ? 'slot' : 'slots'}`
                : score.scoringMethod == null
                  ? 'Earlier score. Only probability data is available.'
                  : 'No recorded choices are available for this score.'}
            </div>
          )}
          <div>
            Highest probability match ·{' '}
            {score.l0Top1Acc == null ? '—' : `${Math.round(score.l0Top1Acc * 100)}%`}
            {score.nBuckets != null &&
              score.nBuckets > 0 &&
              ` across ${score.nBuckets} ${score.nBuckets === 1 ? 'slot' : 'slots'}`}
          </div>
          <div>Calibration error (ECE) · {score.ece == null ? '—' : score.ece.toFixed(3)}</div>
          {score.driftFlag && (
            <div className="text-destructive">Agreement has dropped compared with the previous period.</div>
          )}
        </Card.Content>
      )}
    </Card>
  );
}

// ── Divergence heatmap ────────────────────────────────────────────────────────

/** One label per three hours; 96 tick labels collide at any card width. */
const COLUMN_LABEL_EVERY = 12;

/**
 * Cell hue comes from the shared activity palette, exactly as the strip above
 * does, so WORK is one colour across the whole page.
 */
function cellColor(label: string): string {
  return l0Background(normalizeClass(label));
}

function cellTitle(cell: HeatmapCell, rowLabel: string, fmt: DateTimeFormatter): string {
  const window = `${rowLabel} ${formatClock(cell.localMin, fmt)}–${formatClock(cell.localMin + MINUTES_PER_SLOT, fmt)}`;
  const describe = (label: string) => {
    const probability = cell.predictedProbs.find((entry) => entry.label === label)?.probability;

    return probability == null ? label : `${label} (${Math.round(probability * 100)}%)`;
  };

  const parts = [cell.issuedL0 ? `predicted ${describe(cell.issuedL0)}` : 'choice unavailable'];

  if (cell.predictedDominant && cell.predictedDominant !== cell.issuedL0) {
    parts.push(`highest probability ${describe(cell.predictedDominant)}`);
  }

  if (cell.actualL0) {
    parts.push(`inferred ${cell.actualL0}`);
  }

  return `${window} · ${parts.join(', ')}`;
}

function HeatmapCellView({ cell, rowLabel }: { cell: HeatmapCell | null; rowLabel: string }) {
  const fmt = useDateTimeFormat();

  if (!cell) {
    return <div className="h-5 bg-muted-foreground/10" />;
  }

  return (
    <div
      // A native title rather than 300-odd Radix tooltip roots: this grid is an
      // order of magnitude denser than the strip above, and its accessible
      // reading is carried by the summary line and the grid's aria-label.
      title={cellTitle(cell, rowLabel, fmt)}
      className={cn('h-5 cursor-default', cell.divergent && 'ring-2 ring-inset ring-foreground')}
      style={{ backgroundColor: cellColor(cell.colorLabel), opacity: cell.opacity }}
      data-testid={cell.divergent ? 'heatmap-cell-divergent' : 'heatmap-cell'}
    />
  );
}

/**
 * A ring compares the first eligible choice to the later inferred label.
 * Older probability-only slots stay visible and out of the comparison.
 *
 * Rows are the model's forecast days (HBPE logs and bins by UTC); columns are
 * the viewer's local clock — the same display-only reordering the strip above
 * applies. See heatmapModel.ts.
 */
export function DivergenceHeatmapPanel({
  family,
  historyDays = [],
  buckets = [],
  className,
}: {
  family?: string | null;
  historyDays?: HistoryDay[];
  buckets?: ForecastBucket[];
  className?: string;
}) {
  const fmt = useDateTimeFormat();
  const rows = useMemo(
    () =>
      buildHeatmapRows(
        historyDays.map((day) => ({
          date: day.date,
          buckets: day.buckets.map((slot) => ({
            ...slot,
            actualL0: slot.actualL0 ?? null,
          })),
        })),
        buckets,
      ),
    [historyDays, buckets],
  );

  const { scored, missed } = useMemo(() => tallyDivergence(rows), [rows]);
  const past = rows.filter((row) => row.kind === 'past').flatMap((row) => row.cells);
  const missing = past.filter((cell) => cell && !cell.issuedL0).length;
  const pending = past.filter((cell) => cell?.issuedL0 && !cell.actualL0).length;
  const firstAhead = rows.findIndex((row) => row.kind === 'ahead');

  if (rows.length === 0) {
    return null;
  }

  const summary =
    scored === 0
      ? 'No comparisons yet. Each slot needs a recorded choice and an inferred label.'
      : `Forecasts and inferred labels differed in ${missed} of ${scored} ${scored === 1 ? 'slot' : 'slots'} (${Math.round((missed / scored) * 100)}%).`;

  return (
    <Card className={className}>
      <Card.Header>
        <Card.Title>Where forecasts and labels differ</Card.Title>
        <Card.Description>
          {family ? `${forecastModelName(family)} · ` : ''}Rows show UTC days in 15-minute slots on your local
          clock. A ring marks a difference between the first choice issued the day before and the later
          inferred label.
        </Card.Description>
      </Card.Header>
      <Card.Content className="flex flex-col gap-3">
        <div
          role="img"
          aria-label={`Prediction divergence heatmap across ${rows.length} days. ${summary}`}
          className="grid items-center gap-x-2 gap-y-1"
          style={{ gridTemplateColumns: 'auto minmax(0, 1fr)' }}
        >
          <div />
          <div
            className="grid text-[9px] text-muted-foreground"
            style={{ gridTemplateColumns: `repeat(${HEATMAP_COLUMNS}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: HEATMAP_COLUMNS }, (_, column) => (
              <span key={column} className="whitespace-nowrap">
                {column % COLUMN_LABEL_EVERY === 0 ? formatClock(column * MINUTES_PER_SLOT, fmt) : ''}
              </span>
            ))}
          </div>

          {rows.map((row, index) => (
            <div key={row.key} className="contents">
              {index === firstAhead && index > 0 && (
                <>
                  <div />
                  <div className="flex items-center gap-2 py-0.5" role="separator">
                    <span className="text-[9px] text-muted-foreground">past</span>
                    <div className="flex-1 border-t border-dashed border-border" />
                    <span className="text-[9px] text-muted-foreground">forecast</span>
                  </div>
                </>
              )}

              <div className="whitespace-nowrap pr-1 text-right text-[10px] text-muted-foreground">
                {row.label}
              </div>
              <div
                className="grid gap-px overflow-hidden rounded-sm"
                style={{ gridTemplateColumns: `repeat(${HEATMAP_COLUMNS}, minmax(0, 1fr))` }}
              >
                {row.cells.map((cell, column) => (
                  <HeatmapCellView key={column} cell={cell} rowLabel={row.label} />
                ))}
              </div>
            </div>
          ))}
        </div>

        <p className="text-sm text-muted-foreground">{summary}</p>
        {(missing > 0 || pending > 0) && (
          <p className="text-xs text-muted-foreground">
            {missing > 0 &&
              `${missing} past ${missing === 1 ? 'slot has' : 'slots have'} no verified choice. `}
            {pending > 0 &&
              `${pending} ${pending === 1 ? 'choice has' : 'choices have'} no usable inferred label. `}
            {missing + pending === 1 ? 'This slot is excluded.' : 'These slots are excluded.'}
          </p>
        )}
        <p className="text-[10px] text-muted-foreground">
          Solid cells show inferred labels. Faded cells show the issued choice when available, otherwise the
          activity with the highest probability.
        </p>
      </Card.Content>
    </Card>
  );
}
