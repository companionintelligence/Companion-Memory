import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { FetchJsonError, fetchJson, getApiBaseUrl, subscribeApiKey, outboxOwnerStamp } from '@ci/common';
import { Button, Card } from '@ci/shadcn';

import { useAuth } from '@/hooks/useAuth';
import { useSessionAuth } from '@/hooks/useSessionAuth';

import { compareEvidence } from './comparisonEvidence';
import { RoomGuide } from './RoomGuide';
import { VisitComparison } from './VisitComparison';
import {
  checkReceipt,
  headings,
  isUploadTime,
  toHeading,
  session,
  uploadNotice,
  visitDate,
  visitFile,
  withdrawal,
  type VisitFile,
  type Choice,
  type VisitHeading,
} from './visitImport';
import { scheduleVisits, visitWindow } from './visitSync';

const describe = (visit: Choice) => [visit.placeName, visit.roomName, visitDate(visit)].join(' · ');
const failure =
  'No confirmation from Memory. Check your connection and access, then retry the same file. A withdrawn or newer visit cannot be overwritten.';
const importConflict = (file: VisitFile) =>
  'Memory did not save either visit. Discard this review and refresh visits. Export the latest revisions from Scan using the original room and ' +
  (file.visits.some(isUploadTime) ? 'file timestamps' : 'capture times') +
  '. A withdrawn visit cannot be imported again.';
const withdrawalConflict =
  'This visit has changed. Refresh visits and check the latest revision before withdrawing it.';
const originAllowed = (origin: string) =>
  /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$)/.test(origin);

export default function SpatialVisits({ localOnly = false }: { localOnly?: boolean }) {
  const [{ subject }] = useAuth();
  const { ready, authToken } = useSessionAuth();
  const server = getApiBaseUrl();
  const owner = useSyncExternalStore(subscribeApiKey, outboxOwnerStamp, outboxOwnerStamp);
  if (!ready || (authToken ? !subject : !owner)) {
    return <p>Sign in on the Memory website to manage visits.</p>;
  }

  return localOnly || !authToken ? (
    <FileOnly key={JSON.stringify([server, authToken ? 'web' : 'device', authToken ? subject : owner])} />
  ) : (
    <VisitInbox key={JSON.stringify([server, subject])} server={server} bearer={authToken} />
  );
}

export function FileOnly() {
  const [pair, setPair] = useState<VisitFile | null>(null);
  const [invalid, setInvalid] = useState(false);
  const generation = useRef(0);
  const clear = () => {
    generation.current++;
    setPair(null);
    setInvalid(false);
  };

  useEffect(() => {
    window.addEventListener('pagehide', clear);

    return () => {
      generation.current++;
      window.removeEventListener('pagehide', clear);
    };
  }, []);
  async function read(file: File) {
    clear();
    const id = generation.current;
    try {
      if (file.size > 1024 * 1024) {
        throw new Error('File too large');
      }

      const next = visitFile.parse(JSON.parse(await file.text()));
      if (id === generation.current) {
        setPair(next);
      }
    } catch {
      if (id === generation.current) {
        setInvalid(true);
      }
    }
  }

  return (
    <Card className="flex flex-col gap-3 p-4 text-sm">
      <label>
        Preview a Scan file on this device
        <input
          type="file"
          accept=".json,application/json"
          className="block max-w-full"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) {
              void read(file);
            }
          }}
        />
      </label>
      {invalid && <p role="alert">Choose a two-visit file from Scan under 1 MB.</p>}
      {pair && (
        <>
          {pair.visits.some(isUploadTime) && <p>{uploadNotice}</p>}
          {pair.visits.map((v) => (
            <p key={v.visitId}>{describe(v)}</p>
          ))}
          <RoomGuide comparison={compareEvidence(...pair.visits)} preview />
          <Button type="button" variant="outline" onClick={clear}>
            Clear file
          </Button>
        </>
      )}
    </Card>
  );
}

type Review = { pair: VisitFile; from: string; receipt?: MessagePort; generation: number };
export function VisitInbox({ server, bearer }: { server: string; bearer: string }) {
  const [account, setAccount] = useState('');
  const [message, setMessage] = useState('Checking this account…');
  const [review, setReview] = useState<Review | null>(null);
  const [visits, setVisits] = useState<VisitHeading[]>([]);
  const [compact, setCompact] = useState(false);
  const [canAsk, setCanAsk] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<VisitHeading | null>(null);
  const active = useRef<AbortController | null>(null);
  const operation = useRef(false);
  const reviewGeneration = useRef(0);
  const [refresh, setRefresh] = useState(0);
  const [pendingSave, setPendingSave] = useState(false);
  const [paused, setPaused] = useState(false);
  const syncing = useRef<AbortController | null>(null);

  function resetInbox() {
    syncing.current?.abort();
    setPendingSave(false);
    setPaused(false);
    operation.current = false;
    setBusy(false);
    setAccount('');
    setCanAsk(false);
    setReview(null);
    setRemoving(null);
    setVisits([]);
    setCursor(null);
  }

  function request(path: string, accountId: string, signal: AbortSignal, init?: RequestInit) {
    if (server !== getApiBaseUrl() || signal.aborted) {
      throw new Error('Server changed');
    }

    const headers: Record<string, string> = { Authorization: 'Bearer ' + bearer };
    if (accountId) {
      headers['X-Spatial-Account'] = accountId;
    }

    if (init?.body) {
      headers['Content-Type'] = 'application/json';
    }

    return fetchJson<unknown>('/api/v1/spatial/' + path, {
      ...init,
      headers,
      signal,
      cache: 'no-store',
      // A Hub-protected website needs its own edge session in addition to
      // Memory's bearer. Never forward browser cookies to another origin.
      credentials: 'same-origin',
      redirect: 'error',
      skipApiKey: true,
    }).catch((error: unknown) => {
      if (
        !signal.aborted &&
        error instanceof FetchJsonError &&
        (error.status === 401 ||
          error.status === 403 ||
          (error.status === 404 && path.startsWith('compare?')))
      ) {
        // A denied read or withdrawn visit invalidates the previously loaded evidence.
        active.current?.abort();
        resetInbox();
        setMessage('Your access or saved visits changed. Check the connection to reload them.');
      }

      throw error;
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    resetInbox();
    setMessage('Checking this account…');
    const start = async () => {
      const {
        accountId,
        canSummarize = false,
        canAsk: allowQuestions = false,
      } = session.parse(await request('session', '', signal));
      if (signal.aborted) {
        return;
      }

      const page = headings(
        await request(canSummarize ? 'visits?summary=1' : 'visits', accountId, signal),
        canSummarize,
      );
      if (signal.aborted) {
        return;
      }

      setCompact(canSummarize);
      setCanAsk(allowQuestions);
      setVisits(page.visits);
      setCursor(page.nextCursor);
      setAccount(accountId);
      setMessage('');
      const sender = new URLSearchParams(location.hash.split('?')[1]).get('from');
      if (
        location.hash.startsWith('#receive-visits?') &&
        window.opener &&
        sender &&
        originAllowed(sender) &&
        new URL(sender).origin === sender
      ) {
        const opener = window.opener;
        const generation = reviewGeneration.current;
        const receive = (event: MessageEvent) => {
          if (event.source !== opener || event.origin !== sender || event.ports.length !== 1) {
            return;
          }

          window.removeEventListener('message', receive);
          const port = event.ports[0]!;
          if (signal.aborted || operation.current || reviewGeneration.current !== generation) {
            port.close();

            return;
          }

          const parsed = visitFile.safeParse(event.data);
          if (!parsed.success) {
            port.close();
            setMessage('This transfer is invalid. Export a fresh pair in Scan.');

            return;
          }

          signal.addEventListener('abort', () => port.close(), { once: true });
          setReview({
            pair: parsed.data,
            from: event.origin,
            receipt: port,
            generation: ++reviewGeneration.current,
          });
        };

        window.addEventListener('message', receive, { signal });
        // Contents reveal no user information. The return path is a private, one-use MessagePort.
        opener.postMessage('companion.visits.ready.v1', sender);
      }
    };

    void start().catch(() => {
      if (!signal.aborted) {
        setMessage('Could not open visits. Check that this Memory supports spatial history.');
      }
    });

    return () => {
      controller.abort();
      syncing.current?.abort();
    };
  }, [server, bearer, refresh]);

  useEffect(() => {
    const parent = active.current?.signal;
    if (!account || !compact || review || removing || busy || !parent || parent.aborted) {
      return;
    }

    const stop = scheduleVisits(async () => {
      if (operation.current || parent.aborted) {
        return;
      }

      const task = new AbortController();
      syncing.current = task;
      const signal = AbortSignal.any([parent, task.signal, AbortSignal.timeout(15000)]);
      try {
        const page = await visitWindow((path) => request(path, account, signal), visits.length);
        if (signal.aborted || operation.current) {
          return;
        }

        // Only install complete snapshots. Counts alone cannot detect
        // replacement, a late correction, or withdrawal plus a new arrival.
        setVisits((old) => (JSON.stringify(old) === JSON.stringify(page.visits) ? old : page.visits));
        setCursor(page.nextCursor);
        setPaused(false);
      } catch {
        if (!parent.aborted && !task.signal.aborted) {
          setPaused(true);
        }
      }
    }, 20000);

    return () => {
      stop();
      syncing.current?.abort();
    };
  }, [account, server, bearer, compact, review, removing, busy, visits.length, refresh]);

  useEffect(() => {
    if (!pendingSave || busy || !account || !review) {
      return;
    }

    return scheduleVisits(async () => {
      save(review);
    }, 15000);
  }, [pendingSave, busy, account, server, bearer, review]);

  async function run(task: (signal: AbortSignal) => Promise<void>, conflict?: string) {
    const signal = active.current?.signal;
    if (!account || !signal || signal.aborted || operation.current) {
      return;
    }

    syncing.current?.abort();
    operation.current = true;
    setBusy(true);
    setMessage('');
    try {
      await task(signal);
    } catch (error) {
      if (!signal.aborted) {
        if (conflict && error instanceof FetchJsonError && error.status === 409) {
          setRemoving(null);
          setMessage(conflict);
        } else {
          setMessage(failure);
        }
      }
    } finally {
      if (!signal.aborted) {
        operation.current = false;
        setBusy(false);
      }
    }
  }

  function save(reviewed: Review) {
    void run(async (signal) => {
      setPendingSave(false);
      let response: unknown;
      try {
        response = await request('pair', account, AbortSignal.any([signal, AbortSignal.timeout(20000)]), {
          method: 'POST',
          body: JSON.stringify(reviewed.pair),
        });
      } catch (error) {
        if (signal.aborted) {
          return;
        }

        if (
          error instanceof FetchJsonError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 429
        ) {
          throw error;
        }

        setPendingSave(true);
        setMessage(
          'Save pending. Memory will retry these same two visits while this review is open. Keep the source until confirmed.',
        );

        return;
      }

      const receipt = checkReceipt(response, reviewed.pair);
      if (signal.aborted) {
        return;
      }

      setReview(null);
      setVisits((old) =>
        reviewed.pair.visits
          .map(toHeading)
          .reverse()
          .concat(old.filter((v) => !reviewed.pair.visits.some((r) => v.visitId === r.visitId))),
      );
      setMessage('Both visits saved. Choose this room in Avatar, Compass or Atlas.');
      reviewed.receipt?.postMessage(receipt);
      reviewed.receipt?.close();
    }, importConflict(reviewed.pair));
  }

  function remove(item: VisitHeading) {
    void run(async (signal) => {
      const result = withdrawal.parse(
        await request('visits/' + item.visitId + '?revision=' + item.revision, account, signal, {
          method: 'DELETE',
        }),
      );
      if (signal.aborted) {
        return;
      }

      if (result.visitId !== item.visitId || result.revision !== item.revision) {
        throw new Error('Unexpected withdrawal');
      }

      setVisits((old) => old.filter((v) => v.visitId !== item.visitId));
      setRemoving(null);
      setMessage(
        'Visit withdrawn permanently from Memory. The original scan and exported copies are unchanged.',
      );
    }, withdrawalConflict);
  }

  return (
    <Card className="flex flex-col gap-3 p-4">
      <h2 className="font-semibold">Room visits</h2>
      <p className="text-sm">
        Review the two visits from Scan before saving. Only the signed-in account can access them here.
      </p>
      {account && compact && !review && (
        <p className="text-xs text-muted-foreground">
          {paused ? 'Sync paused. Reconnecting to verify saved visits…' : 'Syncs automatically while open.'}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {!account && (
        <Button disabled={busy} onClick={() => setRefresh((n) => n + 1)}>
          Check connection
        </Button>
      )}
      {account && !review && (
        <label className="flex flex-col gap-2 text-sm">
          Open a private visit file
          <input
            type="file"
            accept=".json,application/json"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) {
                return;
              }

              void run(async (signal) => {
                const generation = ++reviewGeneration.current;
                const parsed =
                  file.size <= 1024 * 1024 &&
                  visitFile.safeParse(JSON.parse((await file.text().catch(() => 'null')) || 'null'));
                if (signal.aborted) {
                  return;
                }

                if (!parsed || !parsed.success) {
                  setMessage('Choose a valid two-visit file from Scan.');

                  return;
                }

                setReview({ pair: parsed.data, from: 'local file', generation });
              });
            }}
          />
        </label>
      )}
      {review && (
        <div className="flex flex-col gap-2 break-words">
          <strong>Review from {review.from}</strong>
          {review.pair.visits.map((item) => (
            <div key={item.visitId}>
              <p>{describe(item)}</p>
              <p className="text-sm">
                {item.objects.length} observations · {item.objects.filter((o) => o.earth).length} Earth
                positions · Revision {item.revision}
              </p>
              <p className="text-sm">{item.objects.map((o) => o.label).join(', ')}</p>
            </div>
          ))}
          <p className="text-sm">
            Only continue if you recognize the source.{' '}
            {review.pair.visits.some(isUploadTime)
              ? uploadNotice +
                ' Confirm the room and file timestamps before saving. Newer revisions can replace observations but cannot change the room or timestamp.'
              : 'Confirm the room and capture times before saving. Newer revisions can replace observations but cannot change the room or capture time.'}
          </p>
          <RoomGuide key={review.generation} comparison={compareEvidence(...review.pair.visits)} preview />
          <Button disabled={busy} onClick={() => save(review)}>
            Save both visits
          </Button>
          <Button
            disabled={busy}
            variant="outline"
            onClick={() => {
              setPendingSave(false);
              review.receipt?.close();
              setReview(null);
            }}
          >
            Discard
          </Button>
        </div>
      )}
      {account && !review && !removing && (
        <>
          {!paused && visits.length > 0 && (
            <VisitComparison
              key={JSON.stringify([account, refresh])}
              visits={visits}
              canAsk={canAsk}
              load={(path, signal, init) => request(path, account, signal, init)}
            />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <h3 className="font-medium">
              Saved visits ({visits.length}
              {cursor ? '+' : ''})
            </h3>
            <Button variant="outline" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>
              Refresh visits
            </Button>
          </div>
          {cursor && (
            <p className="text-sm text-muted-foreground">
              Choose More visits below to compare older records.
            </p>
          )}
        </>
      )}
      {visits.map((item) => (
        <div key={item.visitId} className="flex flex-col gap-2 border-t pt-2">
          <p>
            {describe(item)} · {item.objectCount} observations
          </p>
          {removing === item ? (
            <>
              <p>
                Withdraw this visit permanently? You cannot reimport it, even with a newer revision. The
                original scan and exported copies will remain on their devices.
              </p>
              <Button disabled={busy} onClick={() => remove(item)}>
                Confirm withdrawal
              </Button>
              <Button disabled={busy} variant="outline" onClick={() => setRemoving(null)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button disabled={busy || !!review} variant="outline" onClick={() => setRemoving(item)}>
              Withdraw visit
            </Button>
          )}
        </div>
      ))}
      {cursor && (
        <Button
          disabled={busy}
          onClick={() =>
            void run(async (signal) => {
              const page = headings(
                await request(
                  'visits?' + (compact ? 'summary=1&' : '') + 'cursor=' + encodeURIComponent(cursor),
                  account,
                  signal,
                ),
                compact,
              );
              if (signal.aborted) {
                return;
              }

              setVisits((old) =>
                old.concat(page.visits.filter((v) => !old.some((r) => r.visitId === v.visitId))),
              );
              setCursor(page.nextCursor);
            })
          }
        >
          More visits
        </Button>
      )}
    </Card>
  );
}
