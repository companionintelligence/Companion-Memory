import { useEffect, useRef, useState } from 'react';

import { fetchJson, GlobalUID } from '@ci/common';
import { Badge, Button } from '@ci/shadcn';

import { useAuth } from '@/hooks/useAuth';
import { useSessionAuth } from '@/hooks/useSessionAuth';
import { DeleteEntityDialog } from '@/pages/MemoryPage/Components/EntityDetails/DeleteEntityDialog';
import { DELETE_TARGETS } from '@/pages/MemoryPage/Components/EntityDetails/deleteTargets';

import { RoomHandoff } from './RoomHandoff';
import { RoomQuestion, fetchRoomAnswer } from './RoomQuestion';
import { roomTimeline, changes, type RoomReplay, type VisitSummary } from './roomReplay';

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const when = (v: VisitSummary) => date.format(new Date(v.capturedAt));

function Comparison({ replay }: { replay: RoomReplay }) {
  const rows = changes(replay);
  const moved = rows.filter((row) => row.status === 'Moved').length;

  return (
    <div className="space-y-3">
      <div className="rounded-xl border bg-muted/30 p-4">
        <p className="text-lg font-semibold">
          {replay.later.room}
          {replay.later.simulated && ' · Simulated'}
        </p>
        <p className="text-sm">
          {moved} moved · {rows.length} tracked across both visits
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Movement counts from 15 cm in 3D. A single sighting only tells us what that scan could see.
        </p>
      </div>
      <ul className="divide-y rounded-xl border">
        {rows.map(({ id, from, to, status, distance }) => (
          <li key={id} className="p-3 text-sm">
            <details>
              <summary className="cursor-pointer">
                <span className="font-medium [overflow-wrap:anywhere]">{to?.label ?? from?.label}</span>
                <span className="ml-2 text-muted-foreground">
                  {status}
                  {distance !== undefined && ' · ' + (distance * 100).toFixed(1) + ' cm'}
                </span>
              </summary>
              <div className="mt-2 space-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                <p>Thing ID · {id}</p>
                <p>
                  Positions in metres,{' '}
                  {replay.earlier.origin && replay.later.origin
                    ? 'east / up / south'
                    : 'local X / height / Z'}
                </p>
                {from && (
                  <p>
                    Earlier · {from.position.join(' / ')} · {from.observationId}
                  </p>
                )}
                {to && (
                  <p>
                    Later · {to.position.join(' / ')} · {to.observationId}
                  </p>
                )}
              </div>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}

function VisitPicker({
  visits,
  headers,
  onChange,
}: {
  visits: VisitSummary[];
  headers: Record<string, string>;
  onChange: () => void;
}) {
  const rooms = roomTimeline(visits);
  const [roomIndex, setRoomIndex] = useState(0);
  const [pairIndex, setPairIndex] = useState(0);
  const timeline = rooms[roomIndex] ?? [];
  const { earlier, later } = timeline[pairIndex] ?? {};
  const [removing, setRemoving] = useState<VisitSummary>();
  const [replay, setReplay] = useState<RoomReplay>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  if (!earlier || !later) {
    return (
      <p className="rounded-lg border p-4 text-sm">
        {visits.length ? 'No matching visits yet. ' : 'No shared room visits yet. '}
        In Companion Scan, share two different walks through the same room with the same alignment. Review the
        object links before sharing.
      </p>
    );
  }

  function clear() {
    request.current?.abort();
    setReplay(undefined);
    setFailed(false);
    setBusy(false);
  }

  async function load(first: VisitSummary, last: VisitSummary, download: boolean) {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const params = new URLSearchParams({ earlier: first.eventId, later: last.eventId });
      const fresh = await fetchJson<RoomReplay>('/api/room-visits/compare?' + params, {
        headers,
        signal: controller.signal,
        cache: 'no-store',
      });
      if (controller.signal.aborted) {
        return;
      }

      if (
        !fresh ||
        fresh.schema !== 'companion.room-replay/1' ||
        fresh.earlier.scanId !== first.scanId ||
        fresh.later.scanId !== last.scanId
      ) {
        throw new Error();
      }

      // Re-read both event ids before export. Never download stale or withdrawn evidence.
      if (download) {
        const json = JSON.stringify(fresh);
        if (json !== JSON.stringify(replay)) {
          throw new Error();
        }

        const file = new Blob([json], { type: 'application/json' });
        if (file.size > 4 * 1024 * 1024) {
          throw new Error();
        }

        const link = document.createElement('a');
        link.href = URL.createObjectURL(file);
        link.download = 'comparison.room.json';
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);

        // Preserve the live connection while downloading the same comparison.
        return;
      }

      setReplay(fresh);
    } catch {
      if (!controller.signal.aborted) {
        setReplay(undefined);
        setFailed(true);
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-semibold [overflow-wrap:anywhere]">{later.room}</p>
          <p className="text-xs text-muted-foreground">
            {timeline.length} approved {timeline.length === 1 ? 'pair' : 'pairs'} · Newest first
          </p>
        </div>
        {rooms.length > 1 && (
          <label className="max-w-full text-sm">
            <span className="sr-only">Choose a room</span>
            <select
              className="max-w-full rounded-lg border border-input bg-background p-2"
              value={roomIndex}
              onChange={(e) => {
                clear();
                setRoomIndex(Number(e.target.value));
                setPairIndex(0);
              }}
            >
              {rooms.map((group, i) => (
                <option key={group[0]!.later.eventId} value={i}>
                  {group[0]!.later.room} · {group[0]!.later.worldId}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <ol
        aria-label="Approved room comparisons"
        className="ml-2 max-h-72 space-y-2 overflow-auto border-l pl-3 pr-1"
      >
        {timeline.map(({ earlier: first, later: last }, index) => {
          const mapped = first.hasOrigin && last.hasOrigin;
          const place = mapped
            ? 'Registered origin'
            : first.hasOrigin || last.hasOrigin
              ? 'One origin missing'
              : 'Local frame only';

          return (
            <li key={last.eventId}>
              <button
                type="button"
                aria-pressed={index === pairIndex}
                className="w-full rounded-lg border p-3 text-left text-sm hover:bg-muted focus-visible:ring-2 aria-pressed:border-primary aria-pressed:bg-primary/5"
                onClick={() => {
                  if (index !== pairIndex) {
                    clear();
                    setPairIndex(index);
                  }
                }}
              >
                <span className="flex flex-wrap items-center gap-2">
                  <Badge variant={last.simulated ? 'secondary' : 'outline'}>
                    {last.simulated ? 'Simulated' : 'Captured'}
                  </Badge>
                  <span className="text-xs text-muted-foreground">{place}</span>
                  {index === pairIndex && <span className="ml-auto text-xs font-medium">Selected</span>}
                </span>
                <span className="mt-2 grid gap-1 sm:grid-cols-2">
                  <time dateTime={first.capturedAt}>Earlier · {when(first)}</time>
                  <time dateTime={last.capturedAt}>Later · {when(last)}</time>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy} onClick={() => void load(earlier, later, false)}>
          Compare visits
        </Button>
        {replay && (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void load(earlier, later, true)}
          >
            Download .room.json
          </Button>
        )}
      </div>
      <details className="rounded-lg border p-3 text-sm">
        <summary className="cursor-pointer">Manage these visits</summary>
        <p className="my-3 text-muted-foreground">
          Deleting either event in Memory hides this pair until you restore the event. It leaves the original
          scan, the other event and any downloaded copies in place.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setRemoving(earlier)}>
            Remove earlier event
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setRemoving(later)}>
            Remove later event
          </Button>
        </div>
      </details>
      {removing && (
        <DeleteEntityDialog
          target={DELETE_TARGETS.event!}
          entityId={GlobalUID.encode('event', removing.eventId)}
          typename="Event"
          title={removing.room + ' · ' + when(removing)}
          onClose={() => setRemoving(undefined)}
          onDeleted={() => {
            clear();
            setRemoving(undefined);
            onChange();
          }}
          onRestored={onChange}
        />
      )}
      {busy && <p role="status">Checking both visits…</p>}
      {failed && (
        <p role="alert">This pair is unavailable. Refresh visits and select two current, aligned scans.</p>
      )}
      {replay && (
        <>
          <p className="text-xs text-muted-foreground">
            Open the file in Compass (#room-replay) or Atlas (?roomReplay=1). Keep it private. It contains
            object positions
            {(replay.earlier.origin || replay.later.origin) && ' and precise location'}.
          </p>
          <RoomHandoff replay={replay} earlier={earlier.eventId} later={later.eventId} headers={headers} />
          <RoomQuestion
            key={earlier.eventId + later.eventId}
            labels={
              new Map([...replay.earlier.objects, ...replay.later.objects].map((o) => [o.thingId, o.label]))
            }
            ask={(question, signal) =>
              fetchRoomAnswer(replay, earlier.eventId, later.eventId, headers, question, signal)
            }
          />
          <Comparison replay={replay} />
        </>
      )}
    </div>
  );
}

function CurrentVisits({ headers }: { headers: Record<string, string> }) {
  const [refresh, setRefresh] = useState(0);
  const [visits, setVisits] = useState<VisitSummary[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setVisits(undefined);
    setFailed(false);
    void fetchJson<{ visits: VisitSummary[] }>('/api/room-visits', {
      headers,
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((data) => {
        if (!data || !Array.isArray(data.visits)) {
          throw new Error();
        }

        if (!controller.signal.aborted) {
          setVisits(data.visits);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFailed(true);
        }
      });

    return () => controller.abort();
  }, [headers, refresh]);

  return (
    <section aria-label="Room visits" className="mx-auto w-full max-w-3xl space-y-4 pb-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">What changed in this room?</h2>
        <Button type="button" size="sm" variant="outline" onClick={() => setRefresh((count) => count + 1)}>
          Refresh visits
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Private to your Memory account. Only visits you shared together in Scan can be compared. A local frame
        measures movement without a map location.
      </p>
      {failed ? (
        <p role="alert">Could not load visits. Check your Memory connection and refresh.</p>
      ) : visits ? (
        <VisitPicker visits={visits} headers={headers} onChange={() => setRefresh((count) => count + 1)} />
      ) : (
        <p role="status">Loading room visits…</p>
      )}
    </section>
  );
}

export function RoomVisits() {
  const [{ subject }] = useAuth();
  const { headers, ready, authToken } = useSessionAuth();

  return ready && authToken && subject ? (
    <CurrentVisits key={subject} headers={headers} />
  ) : (
    <p>Sign in to Memory in your browser to compare room visits.</p>
  );
}
