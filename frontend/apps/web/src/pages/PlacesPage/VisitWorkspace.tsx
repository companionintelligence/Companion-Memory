import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@ci/shadcn';

import { compareEvidence, type Comparison } from './comparisonEvidence';
import { localPair, openVisitReview, type Viewer, type VisitRequest } from './visitHandoff';
import { isUploadTime, visitDate } from './visitImport';

const VisitScene = lazy(() => import('./VisitScene'));
const apps = { oscar: 'Oscar', compass: 'Compass', atlas: 'Atlas' } as const;
const views: Viewer[] = ['oscar', 'compass', 'atlas'];

type Props = { comparison: Comparison; load: VisitRequest };

function ReviewPermission({
  comparison,
  load,
  objectId,
  record,
}: { objectId: string; record: 'a' | 'b' } & Props) {
  const stop = useRef<(() => void) | null>(null);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [phase, setPhase] = useState<'opening' | 'active' | 'ended' | 'unavailable'>('ended');
  const pending = phase === 'opening' || phase === 'active';
  useEffect(() => () => stop.current?.(), []);

  return (
    <section aria-label="Visit permissions" className="flex flex-col gap-2 rounded-lg border p-3">
      <h4 className="font-semibold">Open a private review</h4>
      <p>
        Allow one app to read just these two revisions for up to 10 minutes. It gets room names, dates, IDs
        and confirmed local points. No photos, GPS, history or account access. Keep Memory open.
      </p>
      <div className="flex flex-wrap gap-2">
        {views.map((v) => (
          <Button
            type="button"
            variant="outline"
            key={v}
            disabled={pending}
            onClick={() => {
              setViewer(v);
              stop.current = openVisitReview(v, comparison, load, setPhase, { objectId, record });
            }}
          >
            Allow {apps[v]}
          </Button>
        ))}
      </div>
      {pending && viewer && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status">
            {phase === 'opening' ? 'Connecting to ' : 'Review open in '}
            {apps[viewer]}…
          </p>
          <Button type="button" onClick={() => stop.current?.()}>
            End access
          </Button>
        </div>
      )}
      {phase === 'unavailable' && (
        <p role="alert">
          Could not verify this review. Check pop-ups and your connection, then compare the visits again. You
          can still explore here.
        </p>
      )}
      {phase === 'ended' && viewer && <p role="status">Review access ended.</p>}
    </section>
  );
}

function details(change: Comparison['changes'][number]) {
  switch (change.status) {
    case 'moved':
      return 'The positions differ by ' + change.distanceM!.toFixed(2) + ' m. I cannot date the movement.';
    case 'within_error':
      return 'The difference is within the measurement threshold.';
    case 'unverified':
      return 'I can’t confirm movement or say it stayed still.';
    case 'only_before':
      return 'Only record A includes it. It may have been missed in B.';
    case 'only_after':
      return 'Only record B includes it. It may have been missed in A.';
  }
}

export function VisitWorkspace({ comparison, load }: Props) {
  const [open, setOpen] = useState(false);
  const [selected, pick] = useState('');
  const [record, show] = useState<'a' | 'b'>('a');
  const [mode, display] = useState<'plan' | 'scene'>('plan');
  const [question, ask] = useState('');
  const [feedback, reply] = useState('');
  const [a, b] = useMemo(() => localPair(comparison).visits, [comparison]);
  const { changes } = compareEvidence(a, b);
  const change = changes.find((c) => c.objectId === selected) ?? changes[0];
  if (!change) {
    return <p>No confirmed sightings are available for this review.</p>;
  }

  const ordered = !isUploadTime(a) && !isUploadTime(b);
  const current = record === 'a' ? a : b;
  const sameFrame = a.aligned && b.aligned && a.frameId !== null && a.frameId === b.frameId;
  const positions = (sameFrame ? [a, b] : [current]).flatMap((v) =>
    v.objects.flatMap((o) => (o.positionM ? [o.positionM] : [])),
  );
  const xs = positions.map((p) => p[0]),
    zs = positions.map((p) => p[2]);
  const left = Math.min(...xs),
    top = Math.min(...zs);
  const width = Math.max(...xs) - left,
    height = Math.max(...zs) - top;
  const scale = 160 / Math.max(width, height, 1);
  const choose = (id: string) => {
    pick(id);
    reply('');
  };

  const object = current.objects.find((o) => o.objectId === change.objectId);
  const changed = changes.filter((c) => c.status === 'moved');
  const summary = changed.length
    ? changed.map((c) => c.label + ' · ' + details(c)).join(' ')
    : 'I can’t confirm any movement between these two records.';
  function answer() {
    const words = question
      .trim()
      .toLowerCase()
      .replace(/\bfridge\b/g, 'refrigerator')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
      .split(' ');
    ask('');
    if (/^(what (has )?(changed|moved)|compare( the)? (visits|scans))$/.test(words.join(' '))) {
      reply(summary);

      return;
    }

    const matches = changes.filter((c) =>
      c.label
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .some((w) => w.length > 1 && words.includes(w)),
    );
    if (matches.length !== 1) {
      reply('Choose one landmark below or ask “What moved?”');

      return;
    }

    const found = matches[0]!;
    pick(found.objectId);
    const seen = [a, b].filter((v) => v.objects.some((o) => o.objectId === found.objectId)).map(visitDate);
    reply(
      found.label +
        ' · ' +
        details(found) +
        ' ' +
        seen.join(' · ') +
        (ordered ? '' : ' · The capture order is unknown.'),
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm">
      <Button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Close workspace' : 'Open visit workspace'}
      </Button>
      {open && (
        <>
          <div className="flex flex-col gap-3 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-semibold">Oscar · on this device</h4>
              <Button type="button" variant="outline" onClick={() => reply(summary)}>
                What moved?
              </Button>
            </div>
            <p aria-live="polite" className="break-words rounded-md bg-muted p-3">
              {feedback || change.label + ' · ' + details(change)}
            </p>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                answer();
              }}
            >
              <input
                autoComplete="off"
                spellCheck={false}
                maxLength={220}
                aria-label="Ask Oscar about these visits"
                placeholder="Ask about a landmark"
                className="min-w-0 flex-1 rounded-md border bg-background px-2 text-base"
                value={question}
                onChange={(e) => ask(e.target.value)}
              />
              <Button type="submit" disabled={!question.trim()}>
                Ask Oscar
              </Button>
            </form>
            <label>
              Landmark
              <select
                value={change.objectId}
                onChange={(e) => choose(e.target.value)}
                className="min-h-11 w-full min-w-0 rounded-md border bg-background p-2"
              >
                {changes.map((c) => (
                  <option key={c.objectId} value={c.objectId}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              {([a, b] as const).map((v, i) => (
                <Button
                  type="button"
                  variant={current === v ? 'default' : 'outline'}
                  key={v.visitId}
                  className="h-auto min-h-12 flex-col whitespace-normal"
                  aria-pressed={current === v}
                  onClick={() => show(i ? 'b' : 'a')}
                >
                  Visit {i ? 'B' : 'A'}
                  <span className="text-xs">{visitDate(v)}</span>
                </Button>
              ))}
            </div>
            {!sameFrame && <p>These records use separate room frames.</p>}
            {sameFrame && positions.length > 0 && (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  aria-pressed={mode === 'plan'}
                  onClick={() => display('plan')}
                >
                  Room plan
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  aria-pressed={mode === 'scene'}
                  onClick={() => display('scene')}
                >
                  3D and XR
                </Button>
              </div>
            )}
            {sameFrame && positions.length > 0 && mode === 'scene' ? (
              <Suspense fallback={<p>Loading local 3D view…</p>}>
                <VisitScene before={a} after={b} selected={change.objectId} record={record} onRecord={show} />
              </Suspense>
            ) : (
              positions.length > 0 && (
                <figure>
                  <svg
                    viewBox="0 0 260 204"
                    className="mx-auto w-full max-w-sm rounded-md bg-muted"
                    aria-label="Recorded positions in the selected visit"
                  >
                    {Array.from({ length: 9 }, (_, i) => (
                      <path
                        key={i}
                        stroke="currentColor"
                        opacity=".12"
                        d={'M50 ' + (22 + i * 20) + 'h160 M' + (50 + i * 20) + ' 22v160'}
                      />
                    ))}
                    {current.objects.map(
                      (o, i) =>
                        o.positionM && (
                          <g
                            key={o.objectId}
                            transform={
                              'translate(' +
                              (130 + (o.positionM[0] - left - width / 2) * scale) +
                              ' ' +
                              (102 + (o.positionM[2] - top - height / 2) * scale) +
                              ')'
                            }
                            onClick={() => choose(o.objectId)}
                            className="cursor-pointer"
                          >
                            <title>{o.label}</title>
                            <circle
                              r={o.objectId === change.objectId ? 13 : 10}
                              fill="currentColor"
                              opacity={o.objectId === change.objectId ? 1 : 0.55}
                            />
                            <text textAnchor="middle" y="4" className="fill-background text-xs">
                              {i + 1}
                            </text>
                          </g>
                        ),
                    )}
                  </svg>
                  <figcaption>Local X/Z plan · grid {Number((20 / scale).toPrecision(3))} m</figcaption>
                </figure>
              )
            )}
            <p className="break-words">
              {change.label} ·{' '}
              {object?.positionM
                ? 'X / Y / Z ' +
                  object.positionM.map((x) => Number(x.toFixed(3)) + ' m').join(' / ') +
                  (object.accuracyM === null ? ' · accuracy unknown' : ' · ±' + object.accuracyM + ' m')
                : 'No recorded position here.'}
            </p>
            <p>
              Only confirmed local sightings are shown.{' '}
              {ordered ? '' : 'Upload dates do not establish capture order. '}No geographic placement is sent
              to viewers.
            </p>
          </div>
          <ReviewPermission comparison={comparison} load={load} objectId={change.objectId} record={record} />
        </>
      )}
    </div>
  );
}
