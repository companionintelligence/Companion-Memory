import { forecastBuilt } from '@ci/common';
import { cn, Tooltip } from '@ci/shadcn';
import { Link } from 'react-router-dom';

import type { ForecastBucket, ProbabilityEntry } from '@/api/useForecastService';
import { useFeatures } from '@/common/feature';
import { useDateTimeFormat } from '@/hooks/useDateTimeFormat';
import { classColor, normalizeClass } from '@/lib/activityPalette';
import { HOUR_MINUTE, type DateTimeFormatter } from '@/lib/dateTimeFormat';

// ── Constants ─────────────────────────────────────────────────────────────────

/** Match the family names in CalibrationService, including older checkpoint filenames. */
export function forecastFamily(version?: string | null): string | null {
  const name = version?.trim().toLowerCase() ?? '';

  return name.match(/^(hmt|logit|b[012])($|[-_@.])/)?.[1] ?? (/[.](onnx|pt)(@|$)/.test(name) ? 'hmt' : null);
}

export function forecastModelName(family: string): string {
  if (family === 'hmt') {
    return 'HMT';
  }

  return family === 'logit' ? 'Logit' : `${family.toUpperCase()} baseline`;
}

const DEFAULT_N_BUCKETS = 96;
const MINUTES_PER_DAY = 24 * 60;

function bucketLayout(raw: ForecastBucket[]): { n: number; minutes: number } {
  const maxIdx = raw.reduce((m, b) => Math.max(m, b.bucketIndex ?? -1), -1);
  const n = maxIdx >= 0 ? Math.max(maxIdx + 1, 1) : DEFAULT_N_BUCKETS;

  return { n, minutes: MINUTES_PER_DAY / n };
}

// ── Colour mapping ────────────────────────────────────────────────────────────

/**
 * The L0 class colour, as a CSS value for `background-color`.
 *
 * Delegates to the shared activity palette rather than carrying its own map:
 * this strip, the week-ahead grid, and the schedule surface all render the same
 * eight classes, and they now sit on the same page — two vocabularies would have
 * meant WORK being one colour in one panel and another six inches away.
 *
 * (The map this replaced was raw Tailwind 500s: green/teal for EXERCISE/TRANSIT
 * and purple/indigo for LEISURE/SLEEP were near-indistinguishable pairs, and
 * none of it was checked for colourblind separation. The shared palette is.)
 */
export function l0Background(l0Class: string | null | undefined): string {
  return classColor(normalizeClass(l0Class));
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Local minutes-since-midnight for an ISO instant, or null if empty/unparseable. */
function localMinutesOfDay(iso: string): number | null {
  if (!iso) {
    return null;
  }

  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return null;
  }

  return d.getHours() * 60 + d.getMinutes();
}

/**
 * Format minutes-since-local-midnight as a clock label (e.g. 510 → "8:30 AM", or "08:30" in
 * 24-hour). A position on the strip rather than an instant, so only the hour cycle applies.
 */
function formatClock(minutesOfDay: number, fmt: DateTimeFormatter): string {
  const m = ((minutesOfDay % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;

  return fmt.clock(Math.floor(m / 60), m % 60);
}

/** Always returns exactly `n` entries sorted 0…n-1, filling gaps with neutral defaults. */
function normalizeBuckets(raw: ForecastBucket[], n: number): ForecastBucket[] {
  const byIndex = new Map(raw.map((b) => [b.bucketIndex, b]));

  return Array.from(
    { length: n },
    (_, i) =>
      byIndex.get(i) ?? {
        bucketIndex: i,
        startTime: '',
        l0Probs: [],
        l1Probs: [],
        l2Probs: null,
        q10: 0,
        q50: 0,
        q90: 0,
      },
  );
}

/**
 * Order buckets so the strip reads local midnight → last slot, labeling each by its
 * real instant in the viewer's local time.
 *
 * HBPE bins behaviour by UTC time-of-day, so bucket N describes the UTC 15-minute slot N — but
 * each bucket carries its real `startTime` instant. We derive the viewer's UTC→local
 * offset from the first bucket with a valid instant, apply it to every bucket (so gap-
 * filled buckets sort correctly too), then order into a local day. Timezone handling stays
 * purely at display: no server-side re-bucketing, and it tracks the browser clock (incl.
 * DST) automatically. With no valid instants (non-READY placeholder), offset is 0 and the
 * strip falls back to index order (00:00 → last slot).
 */
function orderLocalDay(
  raw: ForecastBucket[],
): { bucket: ForecastBucket; localMin: number; minutes: number }[] {
  const { n, minutes } = bucketLayout(raw);
  const pinned = normalizeBuckets(raw, n);

  let offsetMin = 0;
  for (const bucket of pinned) {
    const lm = localMinutesOfDay(bucket.startTime);
    if (lm != null) {
      offsetMin =
        (((lm - bucket.bucketIndex * minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
      break;
    }
  }

  return pinned
    .map((bucket) => ({
      bucket,
      localMin: (bucket.bucketIndex * minutes + offsetMin) % MINUTES_PER_DAY,
      minutes,
    }))
    .sort((a, b) => a.localMin - b.localMin);
}

function dominantL0(probs: ProbabilityEntry[]): string {
  return probs.reduce(
    (best, { label, probability }) => (probability > best.probability ? { label, probability } : best),
    { label: 'UNKNOWN', probability: -1 },
  ).label;
}

/**
 * The class to paint a bucket.
 *
 * Prefers HBPE's own `predictedL0` over the local argmax. The two differ on
 * purpose: `l0Probs` is a calibrated posterior, and most of a day carries no
 * recorded activity, so its argmax answers UNKNOWN nearly everywhere even when
 * the distribution is exactly right. HBPE picks the label with a prior
 * correction — floored, so it can only promote a class the model still gives
 * real probability to — which is a decision the server is better placed to
 * make than this component, since it is the side that knows the class priors.
 *
 * Falls back to the argmax when the field is absent, so an older HBPE (or a
 * fixture written before it existed) renders exactly as it used to.
 */
function displayL0(bucket: ForecastBucket): string {
  return bucket.predictedL0 ?? dominantL0(bucket.l0Probs);
}

function topL1(probs: ProbabilityEntry[]): { name: string; prob: number } | null {
  if (!probs.length) {
    return null;
  }

  const top = probs.reduce((best, cur) => (cur.probability > best.probability ? cur : best));

  return { name: top.label, prob: top.probability };
}

// ── Tooltip content ───────────────────────────────────────────────────────────

export function SlotTooltip({
  bucket,
  localMin,
  minutes,
}: {
  bucket: ForecastBucket;
  localMin: number;
  minutes: number;
}) {
  const { isFeatureEnabled } = useFeatures();
  const fmt = useDateTimeFormat();
  const sorted = [...bucket.l0Probs].sort((a, b) => b.probability - a.probability);
  const top1 = topL1(bucket.l1Probs);
  // The painted class is prior-corrected, so it is not always the tallest bar.
  // Without marking it, hovering a bin coloured EXERCISE and reading UNKNOWN
  // 84% at the top of the list looks like a bug rather than a decision.
  const shown = displayL0(bucket);

  return (
    <div className="w-52 space-y-2 text-left">
      <p className="text-xs font-semibold">
        {formatClock(localMin, fmt)} – {formatClock(localMin + minutes, fmt)}
      </p>

      <p className="text-[10px] opacity-60">
        Showing <span className="font-semibold opacity-100">{shown}</span>
      </p>

      <div className="space-y-1">
        {sorted.map(({ label, probability }) => (
          <div key={label} className="flex items-center gap-2">
            <span
              className={cn(
                'w-14 shrink-0 text-right text-[10px]',
                label === shown ? 'font-semibold opacity-100' : 'opacity-75',
              )}
            >
              {label}
            </span>
            <div className="flex-1 h-1.5 rounded-full bg-current/20 overflow-hidden">
              <div
                className="h-full rounded-full"
                style={{
                  width: `${Math.round(probability * 100)}%`,
                  backgroundColor: l0Background(label),
                }}
              />
            </div>
            <span
              className={cn(
                'w-7 shrink-0 text-[10px] tabular-nums',
                label === shown ? 'font-semibold opacity-100' : 'opacity-75',
              )}
            >
              {Math.round(probability * 100)}%
            </span>
          </div>
        ))}
      </div>

      {top1 && top1.prob > 0.1 && (
        <p className="pt-1 border-t border-current/20 text-[10px] opacity-60">
          Top context:{' '}
          {isFeatureEnabled('insights.page') ? (
            <Link
              to="/plan/calendar"
              className="underline underline-offset-2 hover:opacity-100 transition-opacity"
            >
              {top1.name.slice(0, 24)}
            </Link>
          ) : (
            <span>{top1.name.slice(0, 24)}</span>
          )}{' '}
          ({Math.round(top1.prob * 100)}%)
        </p>
      )}
    </div>
  );
}

// ── Single occupancy slot ─────────────────────────────────────────────────────

function ForecastSlot({
  bucket,
  localMin,
  minutes,
  isFirst,
  isLast,
  showClasses,
}: {
  bucket: ForecastBucket;
  localMin: number;
  minutes: number;
  isFirst: boolean;
  isLast: boolean;
  showClasses: boolean;
}) {
  const dominant = displayL0(bucket);

  const isEmpty = bucket.l0Probs.length === 0;
  const targetOpacity = isEmpty ? 0.08 : Math.max(0.2, Math.min(1, bucket.q50));

  return (
    <Tooltip>
      <Tooltip.Trigger asChild>
        <div
          className={cn(
            'flex-1 h-8 cursor-default transition-[color,background-color,border-color,box-shadow,opacity,transform] duration-100',
            showClasses && 'hover:scale-y-[1.3] hover:z-10 relative',
            // Until the forecast has been built there is no class to name, so
            // the strip stays on the theme colour rather than painting the
            // starter prior's class into every slot. A run over a built
            // forecast keeps its colours.
            !showClasses && 'bg-primary/60',
            isFirst && 'rounded-l-full',
            isLast && 'rounded-r-full',
          )}
          style={{
            opacity: showClasses ? targetOpacity : undefined,
            backgroundColor: showClasses ? l0Background(dominant) : undefined,
          }}
        />
      </Tooltip.Trigger>
      {showClasses && (
        <Tooltip.Content side="top" sideOffset={6} className="max-w-none p-3">
          <SlotTooltip bucket={bucket} localMin={localMin} minutes={minutes} />
        </Tooltip.Content>
      )}
    </Tooltip>
  );
}

// ── Legend ────────────────────────────────────────────────────────────────────

const LEGEND_CLASSES = ['WORK', 'EXERCISE', 'SOCIAL', 'ERRAND', 'LEISURE', 'TRANSIT', 'SLEEP'] as const;

function Legend() {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1">
      {LEGEND_CLASSES.map((cls) => (
        <div key={cls} className="flex items-center gap-1">
          <div className="w-2 h-2 rounded-sm" style={{ backgroundColor: l0Background(cls) }} />
          <span className="text-[10px] text-muted-foreground">{cls}</span>
        </div>
      ))}
    </div>
  );
}

// ── Public component ──────────────────────────────────────────────────────────

interface ForecastStripProps {
  buckets: ForecastBucket[];
  generatedAt: string;
  systemStatus?: string;
  /** True when polling gave up because the engine stayed non-READY too long. */
  stalled?: boolean;
  stillLearning?: boolean;
  modelVersion?: string | null;
  pipelineEtaSeconds?: number | null;
  pipelineDetail?: string | null;
  className?: string;
}

const STATUS_LABELS: Record<string, string> = {
  COLD_START: 'Waiting to initialize...',
  'BOOTSTRAP:queued': 'Getting ready to initialize...',
  'BOOTSTRAP:label': 'Labeling your events and content...',
  'BOOTSTRAP:label_summaries': 'Labeling your recent activity...',
  'BOOTSTRAP:serialize': 'Preparing training data...',
  'BOOTSTRAP:train': 'Training your prediction model...',
  'BOOTSTRAP:export': 'Optimizing model for your device...',
  'BOOTSTRAP:lora': 'Fine-tuning your personalized adapter...',
  'NIGHTLY:queued': 'Updating your predictions...',
  'NIGHTLY:label': 'Labeling new events...',
  'NIGHTLY:label_summaries': 'Labeling recent activity...',
  'NIGHTLY:l1_sweep': 'Updating behavioral patterns...',
  'NIGHTLY:l2_sweep': 'Updating behavioral patterns...',
  'NIGHTLY:bootstrap_check': 'Checking whether the model needs a retrain...',
  'NIGHTLY:serialize': 'Preparing training data...',
  'NIGHTLY:train': 'Training your prediction model...',
  'NIGHTLY:export': 'Optimizing model for your device...',
  'NIGHTLY:lora': 'Fine-tuning your model...',
  'NIGHTLY:backfill_actuals': 'Inferring labels for past activity...',
  'NIGHTLY:recurrence': 'Updating weekly patterns...',
  'NIGHTLY:drift': 'Checking for behavior changes...',
  'NIGHTLY:cache': 'Refreshing predictions...',
};

/**
 * Words for a forecast `systemStatus`, or null when there is nothing worth
 * saying: READY, or a value this list does not know. A pipeline step it does
 * not name still reads as an update in progress rather than as the raw
 * `STAGE:step` string.
 */
export function forecastStatusLabel(systemStatus: string): string | null {
  if (systemStatus === 'READY') {
    return null;
  }

  // Own keys only: a plain index would hand back Object.prototype's
  // `constructor` or `toString` for a status spelled that way.
  if (Object.hasOwn(STATUS_LABELS, systemStatus)) {
    return STATUS_LABELS[systemStatus];
  }

  return systemStatus.includes(':') ? STATUS_LABELS['NIGHTLY:queued'] : null;
}

export function formatEta(seconds: number): string {
  if (seconds >= 3300) {
    const hours = Math.round(seconds / 3600);

    return hours <= 1 ? 'about an hour' : `about ${hours} hours`;
  }

  if (seconds >= 90) {
    const minutes = Math.max(2, Math.round(seconds / 60));

    return `about ${minutes} minutes`;
  }

  return 'less than a minute';
}

export function ForecastStrip({
  buckets,
  generatedAt,
  systemStatus = 'READY',
  stalled = false,
  stillLearning = false,
  modelVersion = null,
  pipelineEtaSeconds = null,
  pipelineDetail = null,
  className,
}: ForecastStripProps) {
  const fmt = useDateTimeFormat();
  const ordered = orderLocalDay(buckets);

  const isReady = systemStatus === 'READY';
  const pipelineRunning = systemStatus.includes(':');
  const showClasses = forecastBuilt({ systemStatus, modelVersion, stillLearning });
  const family = forecastFamily(modelVersion);
  let statusLabel = isReady
    ? `Generated ${fmt.time(generatedAt, HOUR_MINUTE)}`
    : stalled
      ? 'Prediction model not built yet — open Add ▸ Predict to start'
      : (STATUS_LABELS[systemStatus] ?? 'Processing...');
  if (!isReady && !stalled && pipelineRunning) {
    const bits = [statusLabel];
    if (pipelineDetail) {
      bits.push(pipelineDetail);
    }

    if (pipelineEtaSeconds != null && pipelineEtaSeconds > 0) {
      bits.push(`${formatEta(pipelineEtaSeconds)} remaining`);
    } else if (systemStatus.endsWith(':train') || systemStatus.endsWith(':label')) {
      bits.push('this can take about an hour');
    }

    statusLabel = bits.join(' · ');
  }

  if (isReady) {
    statusLabel = [stillLearning && 'Still learning', family && forecastModelName(family), statusLabel]
      .filter(Boolean)
      .join(' · ');
  }

  return (
    <div className={cn('space-y-2', className)}>
      {/* Strip — one slot per occupancy bucket, 00:00 left → last slot right */}
      <div className="flex items-stretch gap-px" role="img" aria-label="24-hour behavioral forecast strip">
        {ordered.map(({ bucket, localMin, minutes }, idx) => (
          <ForecastSlot
            key={bucket.bucketIndex}
            bucket={bucket}
            localMin={localMin}
            minutes={minutes}
            isFirst={idx === 0}
            isLast={idx === ordered.length - 1}
            showClasses={showClasses}
          />
        ))}
      </div>

      {/* Time labels — local midnight to last slot */}
      <div className="flex justify-between text-[10px] text-muted-foreground px-0.5">
        <span>{formatClock(ordered[0]?.localMin ?? 0, fmt)}</span>
        <span
          className={
            pipelineRunning && !stalled
              ? 'animate-pulse text-primary'
              : !isReady
                ? 'text-muted-foreground'
                : ''
          }
        >
          {statusLabel}
        </span>
        <span>
          {formatClock(
            ordered[ordered.length - 1]?.localMin ?? MINUTES_PER_DAY - (ordered[0]?.minutes ?? 15),
            fmt,
          )}
        </span>
      </div>

      {showClasses && <Legend />}
    </div>
  );
}
