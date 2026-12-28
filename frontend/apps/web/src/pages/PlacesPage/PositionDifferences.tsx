import type { Alignment, AlignedPoint } from './visitAlignment';

export function formatGap(metres: number) {
  if (metres >= 1) {
    return Number(metres.toFixed(3)) + ' m';
  }

  if (metres > 0 && metres < 0.001) {
    return 'under 0.1 cm';
  }

  return Number((metres * 100).toFixed(1)) + ' cm';
}

export function describeGap(item: AlignedPoint) {
  if (item.distanceM === null) {
    return 'There is no reliable alignment for these points.';
  }

  const gap = 'The recorded points are ' + formatGap(item.distanceM) + ' apart.';
  if (item.status === 'estimated') {
    return (
      gap +
      ' This is a possible change after automatic alignment. Check against fixed landmarks before concluding it moved.'
    );
  }

  if (item.status === 'moved') {
    return gap + ' The difference exceeds the combined error and meets the movement threshold.';
  }

  if (item.status === 'within_error') {
    return gap + ' The difference does not clear the movement threshold and error checks.';
  }

  return (
    gap +
    ' ' +
    (item.uncertaintyM === null ? 'Measurement accuracy is unknown. ' : 'The alignment is estimated. ') +
    'I can’t confirm movement or say it stayed still.'
  );
}

export function gapSummary(analysis: Alignment) {
  const points = analysis.points.filter((p) => p.distanceM !== null);
  const movers = points.filter((p) => p.status === 'moved' || p.status === 'estimated');
  const largest = points
    .slice()
    .sort((l, r) => r.distanceM! - l.distanceM!)
    .slice(0, 3);
  if (movers.length) {
    return (
      movers
        .slice(0, 5)
        .map((p) => p.label + ' · ' + describeGap(p))
        .join(' ') + (movers.length > 5 ? ' See the other differences below.' : '')
    );
  }

  return (
    'I can’t confirm any movement between these two records.' +
    (largest.length
      ? ' Recorded gaps · ' +
        largest.map((p) => p.label + ' ' + formatGap(p.distanceM!)).join(', ') +
        '.' +
        (largest.some((p) => p.uncertaintyM === null) ? ' Measurement accuracy is unknown.' : '') +
        (analysis.mode === 'automatic' ? ' Alignment is estimated.' : '')
      : '')
  );
}

const labels = {
  moved: 'Measured change',
  estimated: 'Check this change',
  within_error: 'Below evidence threshold',
  unverified: 'Unverified',
};

type Props = { analysis: Alignment; selected: string; onSelect: (id: string) => void };
export function PositionDifferences({ analysis, selected, onSelect }: Props) {
  const { mode, points, matched, inliers, rmsM } = analysis;
  if (!matched) {
    return <p>No confirmed points match across these records.</p>;
  }

  if (mode === 'insufficient' || mode === 'ambiguous') {
    return (
      <p role="status">
        {mode === 'insufficient'
          ? 'Too few independent landmarks to align the visits.'
          : 'The landmarks do not support a reliable alignment.'}{' '}
        Review at least four well-spaced, fixed points matched across both visits. Include points away from a
        single line.
      </p>
    );
  }

  const max = Math.max(0.15, ...points.map((p) => p.distanceM ?? 0));
  const automatic = mode === 'automatic';

  return (
    <section aria-label="Position differences" className="flex min-w-0 flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h4 className="font-semibold">Position differences</h4>
        <span className="text-xs text-muted-foreground">
          {automatic ? 'Automatic alignment' : 'Shared room frame'}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        {automatic
          ? inliers +
            ' of ' +
            matched +
            ' points agree. RMS fit error ' +
            formatGap(rmsM!) +
            '. This fit estimates relative positions. Verify changes against independent fixed points.'
          : 'The recorded room frame is preserved. Select a point to compare its two positions.'}
      </p>
      <div className="flex max-h-72 flex-col gap-1 overflow-y-auto p-0.5">
        {points
          .slice()
          .sort((l, r) => r.distanceM! - l.distanceM!)
          .map((p) => {
            const active = selected === p.objectId;

            return (
              <button
                type="button"
                key={p.objectId}
                aria-pressed={active}
                onClick={() => onSelect(p.objectId)}
                className={
                  'w-full min-w-0 rounded-md border px-2 py-2 text-left focus-visible:outline-2 ' +
                  (active ? 'border-primary bg-muted' : 'border-transparent hover:bg-muted')
                }
              >
                <span className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 break-words text-sm font-medium">{p.label}</span>
                  <span className="shrink-0 font-semibold tabular-nums">{formatGap(p.distanceM!)}</span>
                </span>
                <span
                  className="relative my-1.5 block h-1.5 rounded-full bg-muted-foreground/20"
                  aria-hidden="true"
                >
                  <span
                    className={
                      'block h-full rounded-full ' +
                      (p.status === 'moved'
                        ? 'bg-teal-600'
                        : p.status === 'estimated'
                          ? 'bg-amber-500'
                          : 'bg-slate-500')
                    }
                    style={{ width: (100 * p.distanceM!) / max + '%' }}
                  />
                  <span
                    className="absolute -top-0.5 h-2.5 border-l border-foreground"
                    style={{ right: 100 * (1 - 0.15 / max) + '%' }}
                  />
                </span>
                <span className="text-xs text-muted-foreground">
                  {labels[p.status]}
                  {p.uncertaintyM === null ? ' · accuracy unknown' : ''}
                </span>
              </button>
            );
          })}
      </div>
      <p className="text-xs text-muted-foreground">
        The tick marks 15 cm. Measured movement also requires a shared frame and a gap larger than both error
        bounds combined.
      </p>
    </section>
  );
}
