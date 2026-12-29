import { useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@ci/shadcn';

import { RoomQuestion } from '../ThingsPage/RoomQuestion';

import { comparableRooms, verifyComparison, viewerLinks, type Comparison } from './comparisonEvidence';
import { RoomGuide } from './RoomGuide';
import { isUploadTime, uploadNotice, visitDate, visitFile, type Choice, type Visit } from './visitImport';
import { VisitWorkspace } from './VisitWorkspace';

const selectStyle =
  'border-input bg-background truncate min-h-11 w-full min-w-0 rounded-md border px-2 text-base sm:text-sm';
const observationCount = (v: Visit) =>
  v.objects.length + (v.objects.length === 1 ? ' observation' : ' observations');
const groups = [
  ['moved', 'Moved'],
  ['within_error', 'No measurable movement'],
  ['unverified', 'Unable to verify movement'],
  ['only_before', 'Seen only in the earlier visit', 'Seen only in record A'],
  ['only_after', 'Seen only in the later visit', 'Seen only in record B'],
] as const;

function Results({ comparison, scoped }: { comparison: Comparison; scoped: boolean }) {
  const { before, after, changes } = comparison;
  const uploads = isUploadTime(before) || isUploadTime(after);
  const moved = changes.filter((change) => change.status === 'moved').length;

  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm">
      <p role="status" className="font-medium">
        {moved} {moved === 1 ? 'object' : 'objects'} with measured movement
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {[before, after].map((v, i) => (
          <div key={v.visitId} className="rounded-md bg-muted p-3">
            <p className="font-medium">
              {(uploads ? ['Record A', 'Record B'] : ['Earlier', 'Later'])[i]} ·{' '}
              <time dateTime={v.observedAt}>{visitDate(v)}</time>
            </p>
            <p>
              {observationCount(v)} · Revision {v.revision}
            </p>
          </div>
        ))}
      </div>
      {groups.map(([status, title, uploadTitle]) => {
        const items = changes.filter((item) => item.status === status);
        if (!items.length) {
          return null;
        }

        return (
          <div key={status}>
            <h4 className="font-medium">
              {uploads && uploadTitle ? uploadTitle : title} ({items.length})
            </h4>
            <ul className="divide-y">
              {items.map((item) => (
                <li key={item.objectId} className="flex items-center justify-between gap-2 py-1">
                  <span className="min-w-0 break-words">{item.label}</span>
                  {item.distanceM !== null && (
                    <span className="shrink-0 tabular-nums">{item.distanceM.toFixed(2)} m</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      <p className="text-muted-foreground">
        Distances compare confirmed sightings in the same measured frame. Movement must reach 15 cm and exceed
        the combined error. A missed sighting does not prove removal.
      </p>
      <RoomGuide comparison={comparison} />
      {!scoped && (
        <>
          {' '}
          <div className="flex flex-wrap gap-2">
            {viewerLinks(comparison).map(({ app, href }) => (
              <Button asChild variant="outline" key={app}>
                <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                  Open in {app}
                </a>
              </Button>
            ))}
          </div>
          <p className="text-muted-foreground">
            Each app receives two visit IDs. Sign in to the same Memory there to see the records.
          </p>
        </>
      )}
    </div>
  );
}

interface Props {
  visits: Choice[];
  canAsk?: boolean;
  canDialogue?: boolean;
  load: (path: string, signal: AbortSignal, init?: RequestInit) => Promise<unknown>;
}

function downloadPair(reviewed: Comparison, fresh: Comparison) {
  // A revision alone cannot authorize exporting evidence the person didn't see.
  // Compare the complete, strictly parsed records before creating a local copy.
  const serialize = ({ before, after }: Comparison) =>
    JSON.stringify(visitFile.parse({ schema: 'companion.visits.v1', visits: [before, after] }));
  const json = serialize(fresh);
  if (json !== serialize(reviewed)) {
    throw new Error('Visit details changed');
  }

  const file = new Blob([json], { type: 'application/json' });
  if (file.size > 1024 * 1024) {
    throw new Error('Visit file too large');
  }

  const link = document.createElement('a');
  link.download = 'companion-visits.json';
  const url = URL.createObjectURL(file);
  try {
    link.href = url;
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function VisitComparison({ visits, load, canAsk = false, canDialogue = false }: Props) {
  const rooms = useMemo(() => comparableRooms(visits), [visits]);
  const [roomKey, setRoom] = useState('');
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const [result, setResult] = useState<Comparison | null>(null);
  const [busy, setBusy] = useState<'compare' | 'download' | null>(null);
  const [error, setError] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  // New pages and unrelated arrivals leave an active review intact. A missing
  // or revised endpoint ends it, even if that endpoint later reappears.
  useEffect(() => {
    if (
      result &&
      ![result.before, result.after].every((v) =>
        visits.some((item) => item.visitId === v.visitId && item.revision === v.revision),
      )
    ) {
      pending.current?.abort();
      setBusy(null);
      setResult(null);
      setError(true);
    }
  }, [visits, result]);
  const room = rooms.find((item) => item.key === roomKey) ?? rooms[0];
  if (!room) {
    return (
      <p className="text-sm text-muted-foreground">
        Load two visits to the same room on different dates or times to compare them.
      </p>
    );
  }

  const before = room.earlier.find((item) => item.visitId === first) ?? room.earlier.at(-1)!;
  const later = room.items.filter((item) => Date.parse(item.observedAt) > Date.parse(before.observedAt));
  const after = later.find((item) => item.visitId === last) ?? room.latest;
  const uploads = isUploadTime(before) || isUploadTime(after);

  function clear() {
    pending.current?.abort();
    setBusy(null);
    setResult(null);
    setError(false);
  }

  async function compare(reviewed?: Comparison) {
    pending.current?.abort();
    setError(false);
    if (!reviewed) {
      setResult(null);
    }

    // An older page can make a previously hidden room comparable. Pin the
    // chosen pair so that loading it cannot switch the visible selectors.
    setRoom(before.placeId + '/' + before.roomId);
    setFirst(before.visitId);
    setLast(after.visitId);
    const controller = new AbortController();
    pending.current = controller;
    setBusy(reviewed ? 'download' : 'compare');
    try {
      const path = 'compare?' + new URLSearchParams({ before: before.visitId, after: after.visitId });
      const answer = await load(path, controller.signal);
      if (!controller.signal.aborted) {
        const fresh = verifyComparison(answer, before, after);
        if (reviewed) {
          downloadPair(reviewed, fresh);
        } else {
          setResult(fresh);
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        setResult(null);
        setError(true);
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(null);
      }
    }
  }

  const option = (item: Choice, index: number) => (
    <option key={item.visitId} value={item.visitId}>
      {index + 1}. {visitDate(item)}
    </option>
  );

  return (
    <section aria-label="Compare room visits" className="flex min-w-0 flex-col gap-3 rounded-lg border p-3">
      <h3 className="font-semibold">Compare room visits</h3>
      <label className="flex min-w-0 flex-col gap-1 overflow-hidden text-sm">
        Room
        <select
          value={room.key}
          className={selectStyle}
          onChange={(event) => {
            clear();
            setRoom(event.target.value);
            setFirst('');
            setLast('');
          }}
        >
          {rooms.map(({ key, latest, items }, index) => (
            <option key={key} value={key}>
              {index + 1}. {latest.placeName === latest.roomName ? '' : latest.placeName + ' · '}
              {latest.roomName} ({items.length})
            </option>
          ))}
        </select>
      </label>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <label className="flex min-w-0 flex-col gap-1 overflow-hidden text-sm">
          {uploads ? 'Record A' : 'Earlier visit'}
          <select
            className={selectStyle}
            value={before.visitId}
            onChange={(event) => {
              clear();
              setFirst(event.target.value);
            }}
          >
            {room.earlier.map(option)}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 overflow-hidden text-sm">
          {uploads ? 'Record B' : 'Later visit'}
          <select
            className={selectStyle}
            value={after.visitId}
            onChange={(event) => {
              clear();
              setLast(event.target.value);
            }}
          >
            {later.map(option)}
          </select>
        </label>
      </div>
      {uploads && <p className="text-sm">{uploadNotice}</p>}
      <Button disabled={busy !== null} onClick={() => void compare()}>
        {busy === 'compare' ? 'Comparing…' : 'Compare visits'}
      </Button>
      {error && <p role="alert">Could not verify this pair. Refresh visits and check your access.</p>}
      {result &&
        result.before.visitId === before.visitId &&
        result.after.visitId === after.visitId &&
        result.before.revision === before.revision &&
        result.after.revision === after.revision && (
          <>
            {canAsk && !uploads && (
              <RoomQuestion
                key={[before.visitId, after.visitId, before.revision, after.revision].join('-')}
                labels={new Map(result.changes.map((c) => [c.objectId, c.label]))}
                ask={(question, signal) =>
                  load('ask', signal, {
                    method: 'POST',
                    body: JSON.stringify({
                      question,
                      before: before.visitId,
                      after: after.visitId,
                      beforeRevision: before.revision,
                      afterRevision: after.revision,
                    }),
                  })
                }
              />
            )}
            {canAsk && <VisitWorkspace comparison={result} load={load} canDialogue={canDialogue} />}
            <Results comparison={result} scoped={canAsk} />
            <div className="flex flex-col items-start gap-2 rounded-md border p-3 text-sm">
              <p>
                Anyone with the file can read both visits, including names, dates, object positions and any
                saved GPS coordinates. Withdrawing a visit won’t erase downloaded copies.
              </p>
              <Button variant="outline" disabled={busy !== null} onClick={() => void compare(result)}>
                {busy === 'download' ? 'Checking visits…' : 'Download both visits'}
              </Button>
            </div>
          </>
        )}
    </section>
  );
}
