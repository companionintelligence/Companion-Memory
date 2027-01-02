import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@ci/shadcn';

import { compareEvidence, type Comparison } from './comparisonEvidence';
import { describeGap, gapSummary, PositionDifferences } from './PositionDifferences';
import { analyzeAlignment } from './visitAlignment';
import { localPair, openVisitReview, type Guide, type Viewer, type VisitRequest } from './visitHandoff';
import { isUploadTime, visitDate } from './visitImport';

const VisitScene = lazy(() => import('./VisitScene'));
const apps = { scan: 'Scan editor', compass: 'Compass', atlas: 'Atlas' } as const;
const guides = { oscar: 'Oscar', june: 'June', iris: 'Iris' } as const;
const views: Viewer[] = ['scan', 'compass', 'atlas'];

type Props = { comparison: Comparison; load: VisitRequest; canDialogue?: boolean };

function ReviewPermission({
  comparison,
  load,
  objectId,
  record,
  canDialogue,
}: { objectId: string; record: 'a' | 'b' } & Props) {
  const stop = useRef<(() => void) | null>(null);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [share, setShare] = useState(false);
  const [room, setRoom] = useState(false);
  const [preview, setPreview] = useState(false);
  const [design, setDesign] = useState(false);
  const [guide, setGuide] = useState<Guide>('oscar');
  const dialogue = canDialogue && share ? guide : undefined;
  const viewerName = (v: Viewer) =>
    v === 'scan' && dialogue ? 'Scan editor with ' + guides[dialogue] : apps[v];
  const [phase, setPhase] = useState<'opening' | 'active' | 'ended' | 'unavailable'>('ended');
  const pending = phase === 'opening' || phase === 'active';
  useEffect(() => () => stop.current?.(), []);

  return (
    <section aria-label="Visit permissions" className="flex flex-col gap-2 rounded-lg border p-3">
      <h4 className="font-semibold">Open a private review</h4>
      <p>
        Keep Memory open. For up to 10 minutes, the app you choose can read the room names, dates, IDs and
        confirmed local points from these two visits. Photos, GPS and account credentials stay private.
      </p>
      {canDialogue && (
        <div className="flex flex-col gap-2 rounded-md bg-muted p-3">
          <label className="flex min-h-11 items-center gap-2 font-medium">
            <input
              type="checkbox"
              disabled={pending}
              checked={share}
              onChange={(e) => {
                setShare(e.target.checked);
                setRoom(false);
                setDesign(false);
              }}
            />
            Save conversations with my guides in Memory
          </label>
          <p>
            If enabled, Oscar, June and Iris can use the Scan editor to read and update the last 24 exchanges
            and any floor plans you attach to these visits. Ending access keeps both. Sign in to the same
            Memory on another device and choose these visits to resume. Conversations stay private to the
            guides.
          </p>
          {dialogue && (
            <>
              <label className="flex min-h-11 items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  disabled={pending}
                  checked={room}
                  onChange={(e) => setRoom(e.target.checked)}
                />
                Save 3D rooms and guide placement in Memory
              </label>
              <p>
                Allow Scan to open and update the room surfaces, three floor marks and guide position for each
                visit. The guides share a spot. Headset anchor handles stay on that device. On a new device,
                match the floor marks again. Nothing here shares your photos or live camera.
              </p>
              <label className="flex min-h-11 items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  disabled={pending}
                  checked={design}
                  onChange={(e) => setDesign(e.target.checked)}
                />
                Save What if layouts in Memory
              </label>
              <p>
                Allow Scan and your guides to read and change proposed layouts, appliance dimensions, notes
                and decisions for each attached floor plan. Proposals stay separate from observations. Ending
                access keeps the designs and up to 12 save summaries per visit. Clear a design in Scan to
                remove its history. If the plans change, reopen the review.
              </p>
              {design && (
                <p>
                  {room
                    ? 'In What if, Scan can also save three floor marks and a guide spot for each plan. Match those marks in the room to see the layout. Your headset keeps its own anchors.'
                    : 'To place furniture in your room or clear an anchored design, also enable 3D rooms and guide placement. You can edit layouts without sharing the saved floor marks.'}
                </p>
              )}
              <label>
                Start with
                <select
                  className="min-h-11 w-full rounded-md border border-input bg-background p-2"
                  disabled={pending}
                  value={guide}
                  onChange={(e) => setGuide(e.target.value as Guide)}
                >
                  {Object.entries(guides).map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
        </div>
      )}
      {canDialogue && (
        <div className="rounded-md border p-3">
          <label className="flex min-h-11 items-center gap-2 font-medium">
            <input
              type="checkbox"
              checked={preview}
              disabled={pending}
              onChange={(e) => setPreview(e.target.checked)}
            />
            Show this visit’s What if layout in Compass
          </label>
          <p>
            Share the floor plan, door settings and selected furniture layout for this review only. Choose a
            visit whose plan and saved layout share its verified room frame. Changes end the preview. Notes,
            floor marks and other layouts stay private.
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {views.map((v) => (
          <Button
            type="button"
            variant="outline"
            key={v}
            disabled={pending}
            onClick={() => {
              setViewer(v);
              stop.current = openVisitReview(
                v,
                comparison,
                load,
                (next) => {
                  setPhase(next);
                  if (next === 'ended' || next === 'unavailable') {
                    setShare(false);
                    setPreview(false);
                    setRoom(false);
                    setDesign(false);
                  }
                },
                { objectId, record },
                v === 'scan' ? dialogue : undefined,
                v === 'scan' && !!dialogue && room,
                v === 'scan' && !!dialogue && design,
                v === 'compass' && !!canDialogue && preview,
              );
            }}
          >
            {v === 'scan' ? 'Open ' : 'Allow '}
            {viewerName(v)}
          </Button>
        ))}
      </div>
      {pending && viewer && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status">
            {phase === 'opening' && viewer === 'scan'
              ? 'Confirm this Memory site in the Scan editor to continue.'
              : (phase === 'opening' ? 'Connecting to ' : 'Review open in ') + viewerName(viewer) + '…'}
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

export function VisitWorkspace({ comparison, load, canDialogue = false }: Props) {
  const [open, setOpen] = useState(false);
  const [selected, pick] = useState('');
  const [record, show] = useState<'a' | 'b'>('a');
  const [mode, display] = useState<'plan' | 'scene'>('plan');
  const [question, ask] = useState('');
  const [feedback, reply] = useState('');
  const [a, b] = useMemo(() => localPair(comparison).visits, [comparison]);
  const { changes } = compareEvidence(a, b);
  const analysis = useMemo(() => analyzeAlignment(a, b), [a, b]);
  // Only the local renderer sees fitted coordinates. Keep the approved pair
  // unchanged for the server and each independently verifying viewer.
  const projected = useMemo(() => {
    const transform = analysis.toA;
    if (!transform || analysis.mode !== 'automatic') {
      return b;
    }

    return {
      ...b,
      objects: b.objects.map((o) => ({ ...o, positionM: o.positionM ? transform(o.positionM) : null })),
    };
  }, [analysis, b]);
  const explain = (c: Comparison['changes'][number]) => {
    const point = analysis.points.find((p) => p.objectId === c.objectId);

    return point ? describeGap(point) : details(c);
  };

  const change = changes.find((c) => c.objectId === selected) ?? changes[0];
  if (!change) {
    return <p>No confirmed sightings are available for this review.</p>;
  }

  const ordered = !isUploadTime(a) && !isUploadTime(b);
  const current = record === 'a' ? a : projected;
  const sameFrame = analysis.toA !== null;
  const positions = (sameFrame ? [a, projected] : [current]).flatMap((v) =>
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
  const summary = gapSummary(analysis) + (ordered ? '' : ' Upload times do not establish capture order.');
  const selectedGap = analysis.points.find((p) => p.objectId === change.objectId);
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
        explain(found) +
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
              {feedback || change.label + ' · ' + explain(change)}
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
                className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-base"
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
                className="min-h-11 w-full min-w-0 rounded-md border border-input bg-background p-2"
              >
                {changes.map((c) => (
                  <option key={c.objectId} value={c.objectId}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              {([a, projected] as const).map((v, i) => (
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
            {analysis.mode === 'automatic' && (
              <p>Automatic alignment · B is shown in A’s coordinates. Saved positions are unchanged.</p>
            )}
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
                <VisitScene
                  before={a}
                  after={projected}
                  selected={change.objectId}
                  record={record}
                  onRecord={show}
                />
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
                    {selectedGap?.b && (
                      <g
                        aria-hidden="true"
                        stroke="currentColor"
                        fill="none"
                        strokeDasharray="2 2"
                        opacity="0.75"
                      >
                        <line
                          x1={130 + (selectedGap.a[0] - left - width / 2) * scale}
                          y1={102 + (selectedGap.a[2] - top - height / 2) * scale}
                          x2={130 + (selectedGap.b[0] - left - width / 2) * scale}
                          y2={102 + (selectedGap.b[2] - top - height / 2) * scale}
                        />
                        <circle
                          r="16"
                          cx={
                            130 +
                            ((record === 'a' ? selectedGap.b : selectedGap.a)[0] - left - width / 2) * scale
                          }
                          cy={
                            102 +
                            ((record === 'a' ? selectedGap.b : selectedGap.a)[2] - top - height / 2) * scale
                          }
                        />
                      </g>
                    )}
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
                  <figcaption>
                    Local X/Z plan · grid {Number((20 / scale).toPrecision(3))} m
                    {selectedGap?.b ? ' · Dashed ring shows the other visit.' : ''}
                  </figcaption>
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
          <PositionDifferences analysis={analysis} selected={change.objectId} onSelect={choose} />
          <ReviewPermission
            key={[a.visitId, a.revision, b.visitId, b.revision, record, change.objectId, canDialogue].join(
              '-',
            )}
            comparison={comparison}
            load={load}
            objectId={change.objectId}
            record={record}
            canDialogue={canDialogue}
          />
        </>
      )}
    </div>
  );
}
