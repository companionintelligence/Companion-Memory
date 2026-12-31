import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import {
  applianceWritesBlocked,
  FetchJsonError,
  fetchJson,
  getApiBaseUrl,
  requestConnectionRefresh,
  subscribeApiKey,
  outboxOwnerStamp,
} from '@ci/common';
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
import { pendingVisitSlot, visitSessionIdentity } from './visitPending';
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

function retryable(error: unknown) {
  return (
    !(error instanceof FetchJsonError) ||
    error.status < 400 ||
    error.status >= 500 ||
    error.status === 408 ||
    error.status === 429
  );
}

type Review = {
  ticket?: string | undefined;
  resume?: boolean;
  pair: VisitFile;
  from: string;
  receipt?: MessagePort;
  generation: number;
};
export function VisitInbox({ server, bearer }: { server: string; bearer: string }) {
  const identity = visitSessionIdentity(bearer);

  return (
    <SessionVisits
      key={JSON.stringify([server, identity])}
      server={server}
      bearer={bearer}
      subject={identity?.sub}
    />
  );
}

function SessionVisits({
  server,
  bearer,
  subject,
}: {
  server: string;
  bearer: string;
  subject: string | undefined;
}) {
  const verified = useRef(bearer);
  const legacy = subject ? null : bearer;
  const [account, setAccount] = useState('');
  const [message, setMessage] = useState('Checking this account…');
  const [review, setReview] = useState<Review | null>(null);
  const [visits, setVisits] = useState<VisitHeading[]>([]);
  const [compact, setCompact] = useState(false);
  const [timed, setTimed] = useState(false);
  const [canAsk, setCanAsk] = useState(false);
  const [canDialogue, setCanDialogue] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<VisitHeading | null>(null);
  const active = useRef<AbortController | null>(null);
  const operation = useRef(false);
  const reviewGeneration = useRef(0);
  const [refresh, setRefresh] = useState(0);
  const [pendingSave, setPendingSave] = useState(false);
  const [cancelSave, setCancelSave] = useState<(() => Promise<void>) | null>(null);
  const [retryStart, setRetryStart] = useState(false);
  const [paused, setPaused] = useState(false);
  const syncing = useRef<AbortController | null>(null);

  function resetInbox() {
    syncing.current?.abort();
    setRetryStart(false);
    setCancelSave(null);
    setPendingSave(false);
    setPaused(false);
    operation.current = false;
    setBusy(false);
    setAccount('');
    setCanAsk(false);
    setCanDialogue(false);
    setReview(null);
    setRemoving(null);
    setVisits([]);
    setCursor(null);
  }

  function request(
    path: string,
    accountId: string,
    signal: AbortSignal,
    init?: RequestInit,
    token = verified.current,
  ) {
    if (server !== getApiBaseUrl() || signal.aborted) {
      throw new Error('Server changed');
    }

    const generation = active.current;
    const headers: Record<string, string> = { Authorization: 'Bearer ' + token };
    if (accountId) {
      headers['X-Spatial-Account'] = accountId;
    }

    if (init?.body) {
      headers['Content-Type'] = 'application/json';
    }

    // A failed background probe can outlive a brief outage. These POSTs only
    // read an existing grant or revoke it. Let the server check them directly
    // and refresh the probe without bypassing the guard for grants or edits.
    const allowOffline =
      path === 'review/check' ||
      path === 'dialogue/read' ||
      path === 'dialogue/room-read' ||
      path === 'dialogue/design-read' ||
      path === 'review/close';
    if (allowOffline && applianceWritesBlocked()) {
      requestConnectionRefresh();
    }

    return fetchJson<unknown>('/api/v1/spatial/' + path, {
      ...init,
      allowOffline,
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
        generation === active.current &&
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
    verified.current = bearer;
    resetInbox();
    setMessage('Checking this account…');
    let recovery = '';
    const start = async () => {
      const {
        accountId,
        canSummarize = false,
        timedSummaries = false,
        canAsk: allowQuestions = false,
        canDialogue: allowDialogue = false,
      } = session.parse(await request('session', '', signal));
      if (signal.aborted) {
        return;
      }

      if (subject && accountId !== subject) {
        setMessage('This session belongs to a different account. Check the connection to reload visits.');

        return;
      }

      // Only a fresh owner session can unlock an explicitly queued write. Never
      // install queued evidence as a live comparison, even if the POST fails.
      if (allowQuestions && canSummarize) {
        const slot = pendingVisitSlot(server, accountId, bearer);
        const saved = await slot.read();
        if (signal.aborted) {
          return;
        }

        if (saved) {
          setMessage('Confirming a pending save from this browser…');
          let response: unknown;
          try {
            response = await request(
              'pair',
              accountId,
              AbortSignal.any([signal, AbortSignal.timeout(20000)]),
              {
                method: 'POST',
                body: JSON.stringify(saved.pair),
              },
            );
          } catch (error) {
            if (signal.aborted) {
              return;
            }

            if (retryable(error)) {
              setMessage(
                'Save pending. Reopen Room visits in this session to resume, or stay here for automatic retry.',
              );
              setCancelSave(() => async () => {
                if (signal.aborted || operation.current) {
                  return;
                }

                operation.current = true;
                setBusy(true);
                setRetryStart(false);
                const cleared = await slot.clear(saved.ticket);
                if (signal.aborted) {
                  return;
                }

                operation.current = false;
                setBusy(false);
                if (!cleared) {
                  setMessage(
                    'The pending save could not be cleared. It may retry when you reopen Room visits.',
                  );

                  return;
                }

                setRefresh((n) => n + 1);
              });
              setRetryStart(true);

              return;
            }

            recovery =
              'The pending save was rejected. Check the latest visits before reviewing the source again.';
          }

          if (signal.aborted) {
            return;
          }

          if (!recovery) {
            try {
              checkReceipt(response, saved.pair);
              recovery = 'Both visits saved. The pending save was confirmed.';
            } catch {
              recovery =
                'The pending save did not return both receipts. Check the latest visits and review the original file again.';
            }
          }

          if (!(await slot.clear(saved.ticket))) {
            recovery += ' Browser cleanup failed. The same request may be retried.';
          }

          if (signal.aborted) {
            return;
          }
        }
      }

      const page = headings(
        await request(
          canSummarize ? 'visits?summary=' + (timedSummaries ? '2' : '1') : 'visits',
          accountId,
          signal,
        ),
        canSummarize,
      );
      if (signal.aborted) {
        return;
      }

      setCompact(canSummarize);
      setTimed(timedSummaries);
      setCanAsk(allowQuestions);
      setCanDialogue(allowDialogue);
      setVisits(page.visits);
      setCursor(page.nextCursor);
      setAccount(accountId);
      setMessage(recovery);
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

    void start().catch((error: unknown) => {
      if (!signal.aborted) {
        setRetryStart(retryable(error));
        setMessage('Could not open visits. Check that this Memory supports spatial history.');
      }
    });

    return () => {
      controller.abort();
      syncing.current?.abort();
    };
  }, [server, legacy, refresh]);

  // Access JWTs rotate more often than a review expires. A different session
  // remounts the inbox above. A rotation must retain exactly the same authority
  // before even an already-open viewer can start using the new token.
  useEffect(() => {
    const parent = active.current;
    if (!account || !subject || verified.current === bearer || !parent || parent.signal.aborted) {
      return;
    }

    const check = new AbortController();
    const signal = AbortSignal.any([check.signal, parent.signal, AbortSignal.timeout(12000)]);
    const refreshSession = async () => {
      const next = session.parse(await request('session', '', signal, undefined, bearer));
      if (
        signal.aborted ||
        next.accountId !== account ||
        !!next.canAsk !== canAsk ||
        !!next.canDialogue !== canDialogue ||
        !!next.timedSummaries !== timed ||
        !!next.canSummarize !== compact
      ) {
        throw new Error('Visit access changed');
      }

      verified.current = bearer;
    };

    void refreshSession().catch(() => {
      if (!check.signal.aborted && !parent.signal.aborted && parent === active.current) {
        parent.abort();
        resetInbox();
        setMessage('Unable to verify this session. Check your connection before continuing.');
      }
    });

    return () => check.abort();
  }, [account, subject, server, bearer, canAsk, canDialogue, compact, timed, refresh]);

  useEffect(() => {
    if (retryStart) {
      return scheduleVisits(async () => {
        if (!operation.current) {
          setRefresh((n) => n + 1);
        }
      }, 15000);
    }

    return undefined;
  }, [retryStart]);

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
      const slot = pendingVisitSlot(server, account, bearer);
      let ticket = reviewed.ticket;
      if (ticket) {
        // A discard or completion in a sibling tab also stops our automatic retry.
        const held = await slot.read();
        if (signal.aborted) {
          return;
        }

        if (held?.ticket !== ticket) {
          setReview(null);
          setMessage('This pending save ended or expired. Check the latest visits before retrying.');

          return;
        }
      } else if (reviewed.resume && canAsk && compact) {
        ticket = (await slot.stage(reviewed.pair)) ?? undefined;
        if (signal.aborted) {
          return;
        }

        if (ticket) {
          setReview({ ...reviewed, ticket });
        }
      }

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

        if (!retryable(error)) {
          if (ticket) {
            if (!(await slot.clear(ticket))) {
              if (!signal.aborted) {
                setMessage(
                  'Save rejected. The pending request could not be cleared from this browser. Try Discard.',
                );
              }

              return;
            }

            if (!signal.aborted) {
              setReview({ ...reviewed, ticket: undefined, resume: false });
            }
          }

          throw error;
        }

        setPendingSave(true);
        setMessage(
          ticket
            ? 'Save pending. Memory will retry here or when you reopen Room visits in this browser session within 24 hours. Keep the original file.'
            : (reviewed.resume ? 'Save pending. Browser recovery is unavailable. ' : 'Save pending. ') +
                'Memory will retry these same two visits while this review is open. Keep the source until confirmed.',
        );

        return;
      }

      if (signal.aborted) {
        return;
      }

      let receipt: ReturnType<typeof checkReceipt>;
      try {
        receipt = checkReceipt(response, reviewed.pair);
      } catch (error) {
        if (ticket && (await slot.clear(ticket)) && !signal.aborted) {
          setReview({ ...reviewed, ticket: undefined, resume: false });
        }

        throw error;
      }

      const cleared = !ticket || (await slot.clear(ticket));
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
      setMessage(
        cleared
          ? 'Both visits saved. Compare them here to open the Scan editor, Compass or Atlas.'
          : 'Both visits saved. Browser cleanup failed. Memory may recheck the same save.',
      );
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
      {cancelSave && (
        <Button disabled={busy} variant="outline" onClick={() => void cancelSave()}>
          Discard pending save
        </Button>
      )}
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
          {canAsk && compact && !review.ticket && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                disabled={busy || pendingSave}
                checked={!!review.resume}
                onChange={(e) => setReview({ ...review, resume: e.target.checked })}
              />
              <span>
                Resume after reopening Room visits. Encrypt the pending pair on this browser. Retry for up to
                24 hours. Expired copies are cleared when Room visits next opens. Use a trusted device and
                stay signed in.
              </span>
            </label>
          )}
          <Button disabled={busy} onClick={() => save(review)}>
            Save both visits
          </Button>
          <Button
            disabled={busy}
            variant="outline"
            onClick={() => {
              setPendingSave(false);
              const discard = () => {
                review.receipt?.close();
                setMessage('');
                setReview(null);
              };

              const ticket = review.ticket;
              if (!ticket) {
                discard();

                return;
              }

              void run(async (signal) => {
                const cleared = await pendingVisitSlot(server, account, bearer).clear(ticket);
                if (signal.aborted) {
                  return;
                }

                if (!cleared) {
                  setMessage(
                    'The pending save could not be cleared. It may retry when you reopen Room visits.',
                  );

                  return;
                }

                discard();
              });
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
              canDialogue={canDialogue}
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
                  'visits?' +
                    (compact ? 'summary=' + (timed ? '2' : '1') + '&' : '') +
                    'cursor=' +
                    encodeURIComponent(cursor),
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
