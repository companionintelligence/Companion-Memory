import { useCallback, useEffect, useRef, useState } from 'react';

import {
  activities,
  capabilities,
  compatibleViewer,
  incoming,
  openViewer,
  preview,
  project,
  ready,
  receipt,
  reference,
  single,
  sources,
  type Activity,
  type Capabilities,
  type Intent,
  type Projection,
  type Reference,
  type RequestActivity,
  type Single,
  type Source,
  type Viewer,
} from './activity';
import { historyPage, isUploadTime } from './visitImport';

import './activity.css';

type Evidence = NonNullable<Projection['observation']>;
type Candidate = {
  source: Reference;
  observation: Evidence;
  visit?: Single;
  origin?: string;
  until?: number;
};
type Selection = { item: Projection; stored?: Activity; candidate?: Candidate };
type Account = { session: Capabilities; items: Activity[]; publications: Source[] };
const date = (value: string) => new Date(value).toLocaleString();
const after = (minutes: number) => new Date(Date.now() + minutes * 60000).toISOString();
const post = (input: unknown) => ({ method: 'POST', body: JSON.stringify(input) });
const note = (item: Source | Evidence) =>
  [
    item.simulated === true
      ? 'Simulation'
      : item.simulated === null
        ? 'Source type unknown'
        : 'Reviewed scan',
    item.basis === 'capture' ? 'Captured' : 'Uploaded',
  ].join(' · ') +
  ' ' +
  date(item.observedAt) +
  ' · Revision ' +
  item.revision;

function EvidenceLine({ item }: { item: Evidence }) {
  return (
    <div className="activity-fact">
      <strong>
        {item.label} · {item.roomName}
      </strong>
      <p>{note(item)}</p>
      <p>
        {item.positionM
          ? 'Room point ' +
            item.positionM.join(', ') +
            ' m · ' +
            (item.accuracyM == null ? 'unknown accuracy' : '±' + item.accuracyM + ' m')
          : 'Room label only. No precise location.'}
      </p>
    </div>
  );
}

export function ActivityDesk({
  request,
  subject,
  accountLabel = subject,
  initialTask = null,
}: {
  request: RequestActivity;
  subject: string;
  accountLabel?: string;
  initialTask?: string | null;
}) {
  const [task, setTask] = useState(initialTask);
  const [account, setAccount] = useState<Account | null>(null);
  const [draft, setDraft] = useState<Candidate | null>(null);
  const [history, setHistory] = useState<Source[] | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [confirmation, confirmIntent] = useState<{ selection: Selection; intent: Intent } | null>(null);
  const [filter, setFilter] = useState('');
  const [form, setForm] = useState(0);
  const [restart, setRestart] = useState(0);
  const active = useRef<AbortController | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const published = useRef(false);
  const unsaved = useRef(false);
  const pending = useRef(false);
  const tick = useRef(0);
  const port = useRef<MessagePort | undefined>(undefined);
  const fetchActivity = useCallback(
    (path: string, signal: AbortSignal, init?: RequestInit) => {
      return request(
        path,
        path === 'session' ? '' : subject,
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        init,
      );
    },
    [request, subject],
  );
  const verify = useCallback(
    async (signal: AbortSignal) => {
      const result = capabilities.parse(await fetchActivity('session', signal));
      if (result.accountId !== subject) {
        throw Error();
      }

      return result;
    },
    [fetchActivity, subject],
  );
  const refresh = useCallback(
    async (signal: AbortSignal) => {
      const generation = ++tick.current;
      const session = await verify(signal);
      const [list, records] = await Promise.all(
        ['activities', 'activities/sources'].map((path) => fetchActivity(path, signal)),
      );
      const data = {
        session,
        items: activities.parse(list).items,
        publications: sources.parse(records).items,
      };
      if (!signal.aborted && !document.hidden && generation === tick.current) {
        setAccount(data);
      }

      return data;
    },
    [fetchActivity, verify],
  );
  function discard() {
    unsaved.current = false;
    port.current?.close();
    port.current = undefined;
    setDraft(null);
    setForm((n) => n + 1);
    confirmIntent(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let timer: number;
    let reading = false;
    function close() {
      controller.abort();
      clearTimeout(timer);
      stop.current?.();
      discard();
      setAccount(null);
      setBusy(false);
      pending.current = false;
      setHistory(null);
      setFilter('');
    }

    async function read() {
      if (signal.aborted || reading) {
        return;
      }

      clearTimeout(timer);
      reading = true;
      try {
        if (!pending.current && !document.hidden) {
          await refresh(signal);
        }
      } catch {
        if (!signal.aborted) {
          close();
          setNotice(
            'Cannot verify this account. Sign in on an updated Memory with Plan enabled, then retry.',
          );
        }
      } finally {
        reading = false;
        if (!signal.aborted) {
          timer = window.setTimeout(read, 5000);
        }
      }
    }

    const hide = () => {
      if (document.hidden && stop.current) {
        // A viewer is revalidated independently. Release the rest of the
        // account immediately, including grants that may expire while away.
        unsaved.current = false;
        ++tick.current;
        setAccount(null);
        setHistory(null);
        setFilter('');
        setNotice('');
      } else if (document.hidden) {
        close();
        setNotice('Private view paused. Check the account to continue.');
      } else if (!document.hidden) {
        void read();
      }
    };

    const restore = () => {
      if (signal.aborted) {
        setRestart((n) => n + 1);
      }
    };

    window.addEventListener('pagehide', close);
    window.addEventListener('pageshow', restore);
    document.addEventListener('visibilitychange', hide);
    void read();

    return () => {
      close();
      window.removeEventListener('pagehide', close);
      window.removeEventListener('pageshow', restore);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [refresh, restart]);

  const scan = account?.session.scanOrigin;
  useEffect(() => {
    if (
      !scan ||
      !window.opener ||
      window.top !== window ||
      location.hash !== '#activities' ||
      scan === location.origin
    ) {
      return;
    }

    const sender = window.opener;
    const receive = (event: MessageEvent) => {
      if (event.origin !== scan || event.source !== sender || event.ports.length !== 1) {
        return;
      }

      window.removeEventListener('message', receive);
      window.opener = null;
      if (pending.current || port.current) {
        event.ports[0]?.close();

        return;
      }

      try {
        accept(event.data, scan, event.ports[0]);
      } catch {
        event.ports[0]?.close();
        setNotice('Scan must send one confirmed item without GPS or media.');
      }
    };

    window.addEventListener('message', receive);
    sender.postMessage(ready, scan);

    return () => window.removeEventListener('message', receive);
  }, [scan]);
  function accept(value: unknown, origin: string, reply?: MessagePort) {
    const { visit: v } = single.parse(value);
    stop.current?.();
    discard();
    port.current = reply;
    setDraft({
      visit: v,
      source: reference({ ...v, objectId: v.objects[0]!.objectId }),
      observation: incoming(v),
      origin,
      until: Date.now() + 600000,
    });
    setNotice('');
  }

  useEffect(() => {
    if (!draft?.until) {
      return;
    }

    const timer = setTimeout(
      () => {
        stop.current?.();
        discard();
        setNotice('Preview expired. Choose the item again.');
      },
      Math.max(0, draft.until - Date.now()),
    );

    return () => clearTimeout(timer);
  }, [draft]);
  async function run(work: (signal: AbortSignal) => Promise<string>) {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || pending.current) {
      return;
    }

    stop.current?.();
    confirmIntent(null);
    pending.current = true;
    published.current = false;
    setBusy(true);
    setNotice('');
    try {
      const session = await verify(signal);
      if (session.scanOrigin !== account?.session.scanOrigin) {
        throw Error();
      }

      const message = await work(signal);
      await refresh(signal);
      if (!signal.aborted) {
        setNotice(message);
      }
    } catch {
      if (!signal.aborted) {
        setNotice(
          published.current
            ? 'Sighting saved. Task unconfirmed. Check your tasks before retrying. You can withdraw the sighting under Saved sightings.'
            : 'No confirmation. Review the latest task and saved sightings before retrying. The record or your access may have changed.',
        );
        try {
          await refresh(signal);
        } catch {
          if (!signal.aborted) {
            setRestart((n) => n + 1);
          }
        }
      }
    } finally {
      if (!signal.aborted) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  function select(row: Source) {
    void run(async (signal) => {
      const source = reference(row);
      const { observation } = preview.parse(await fetchActivity('activities/preview', signal, post(source)));
      if (!signal.aborted) {
        discard();
        setDraft({ source, observation, until: Date.now() + 600000 });
      }

      return 'Review the chosen sighting before using it.';
    });
  }

  function launchViewer(selection: Selection, app: Viewer) {
    const origin = app === 'Avatar' ? account?.session.avatarOrigin : account?.session.compassOrigin;
    const signal = active.current?.signal;
    if (!origin || !signal || signal.aborted || pending.current) {
      return;
    }

    if (
      unsaved.current &&
      !window.confirm('Opening a viewer can clear your unsaved reminder. Continue without saving?')
    ) {
      return;
    }

    stop.current?.();
    confirmIntent(null);
    const { item, stored, candidate } = selection;
    let checkedBuild = false;
    async function check() {
      const [session, compatible] = await Promise.all([
        verify(signal!),
        checkedBuild || compatibleViewer(origin!, app, signal!),
      ]);
      if (
        !compatible ||
        (app === 'Avatar' ? session.avatarOrigin : session.compassOrigin) !== origin ||
        signal!.aborted
      ) {
        return false;
      }

      checkedBuild = true;

      if (stored) {
        const current = activities
          .parse(await fetchActivity('activities', signal!))
          .items.find((a) => a.id === stored.id);

        return (
          !!current &&
          current.owner &&
          current.version === stored.version &&
          current.sourceState === stored.sourceState &&
          JSON.stringify(project(current)) === JSON.stringify(project(item))
        );
      }

      if (!candidate?.until || Date.now() >= candidate.until) {
        return false;
      }

      if (candidate.visit) {
        return (
          !candidate.origin || candidate.origin === 'Private file' || candidate.origin === session.scanOrigin
        );
      }

      const current = preview.parse(
        await fetchActivity('activities/preview', signal!, post(candidate.source)),
      );

      return JSON.stringify(current.observation) === JSON.stringify(item.observation);
    }

    try {
      stop.current = openViewer(origin, app, item, check, (intent) => {
        stop.current = null;
        setViewer(null);
        if (signal.aborted) {
          return;
        }

        if (intent && (stored || intent === 'compass')) {
          confirmIntent({ selection, intent });
        } else {
          setNotice('Private view ended. Check the current evidence before continuing.');
        }

        if (!stored && intent !== 'compass') {
          discard();
        }
      });
      setViewer(app);
      setNotice('');
    } catch {
      setNotice('Allow a new window for the chosen viewer and retry.');
    }
  }

  function actions(selection: Selection) {
    return (
      <div className="activity-actions">
        {(['Avatar', 'Compass'] as const).map((name) => {
          const origin = name === 'Avatar' ? account?.session.avatarOrigin : account?.session.compassOrigin;

          return origin ? (
            <button type="button" key={name} onClick={() => launchViewer(selection, name)}>
              {selection.stored ? 'Open in ' : 'Use once in '}
              {name}
            </button>
          ) : null;
        })}
      </div>
    );
  }

  async function publish(signal: AbortSignal, chosen: Candidate) {
    if (!chosen.until || chosen.until <= Date.now()) {
      throw Error();
    }

    if (!chosen.visit) {
      return;
    }

    const result = receipt.parse(await fetchActivity('activities/sources', signal, post(chosen.visit)));
    if (result.visitId !== chosen.source.visitId || result.revision !== chosen.source.revision) {
      throw Error();
    }

    if (signal.aborted) {
      throw Error();
    }

    published.current = true;
    port.current?.postMessage(result);
    port.current?.close();
    port.current = undefined;
  }

  function relink(item: Activity, chosen: Candidate) {
    if (
      !window.confirm(
        'Link ' +
          chosen.observation.label +
          ' in ' +
          chosen.observation.roomName +
          ' to “' +
          item.title +
          '”? Memory will keep this sighting. Previous sightings remain until withdrawn.',
      )
    ) {
      return;
    }

    void run(async (signal) => {
      await publish(signal, chosen);
      const response = (await fetchActivity(
        'activities/' + item.id + '/action',
        signal,
        post({ action: 'relink', version: item.version, source: chosen.source }),
      )) as { id: string };
      if (response.id !== item.id || signal.aborted) {
        throw Error();
      }

      discard();

      return 'Linked the reviewed sighting to this task.';
    });
  }

  function change(item: Activity, action: string, values: Record<string, string> = {}) {
    void run(async (signal) => {
      const result = (await fetchActivity(
        'activities/' + item.id + '/action',
        signal,
        post({ action, version: item.version, ...values }),
      )) as { id: string };
      if (result.id !== item.id) {
        throw Error();
      }

      return action === 'delete'
        ? 'Task deleted. Saved sightings and original scans remain.'
        : action === 'unlink'
          ? 'Evidence unlinked. The saved sighting remains in Memory.'
          : action === 'revoke'
            ? 'Access revoked. Previously copied information may remain.'
            : 'Saved in Memory.';
    });
  }

  if (!account) {
    return (
      <div className="activity-desk" role="status">
        <p>{notice || 'Checking this account…'}</p>
        {notice && (
          <button
            onClick={() => {
              setNotice('');
              setRestart((n) => n + 1);
            }}
          >
            Check account
          </button>
        )}
      </div>
    );
  }

  const { items, session, publications } = account;
  const suggested = items.find(
    (a) => a.suggested && a.owner && a.simulated === false && a.sourceState !== 'stale',
  );
  const projects = [...new Set(items.map((a) => a.project).filter((p): p is string => !!p))];
  const selected = confirmation?.selection.stored;
  const fresh =
    !selected ||
    items.some(
      (a) =>
        a.id === selected.id &&
        a.version === selected.version &&
        a.sourceState === selected.sourceState &&
        JSON.stringify(project(a)) === JSON.stringify(project(selected)),
    );

  return (
    <main className="activity-desk">
      <header>
        <a href="/memory/places">Places</a> / Private activities ·{' '}
        <a href="/memory/places#twins">Room twins</a>
        <h1>Continue</h1>
        <p>
          <bdi>{accountLabel}</bdi> · <strong>{location.host}</strong>
        </p>
        <p>Each private viewer gets one task for up to 10 minutes, without camera, GPS or cloud AI.</p>
        <details>
          <summary>Account and viewer addresses</summary>
          <p>
            Memory account ID · <bdi>{subject}</bdi>
          </p>
          <p>
            {session.avatarOrigin ? 'Avatar · ' + session.avatarOrigin : 'Avatar unavailable'} ·{' '}
            {session.compassOrigin ? 'Compass · ' + session.compassOrigin : 'Compass unavailable'}
          </p>
        </details>
      </header>
      <p role="status">{busy ? 'Checking Memory…' : notice}</p>
      {viewer && <button onClick={() => stop.current?.()}>End {viewer} session</button>}
      {confirmation && (
        <section>
          <h2>{confirmation.selection.item.title}</h2>
          {!fresh ? (
            <p>This activity changed. Review it again.</p>
          ) : confirmation.intent === 'compass' ? (
            <button onClick={() => launchViewer(confirmation.selection, 'Compass')}>
              Confirm and open Compass
            </button>
          ) : (
            selected && (
              <button onClick={() => change(selected, confirmation.intent)}>
                Confirm {confirmation.intent === 'packed' ? 'Packed' : 'Done'}
              </button>
            )
          )}
          <button onClick={() => confirmIntent(null)}>Cancel</button>
        </section>
      )}
      <fieldset disabled={busy || !!viewer}>
        {suggested && (
          <aside>
            <h2>Before you go</h2>
            <strong>{suggested.title}</strong>
            <details>
              <summary>Why now?</summary>You chose {suggested.dueAt && date(suggested.dueAt)}. This reminder
              appears in Memory when you open Continue.
            </details>
            <button onClick={() => change(suggested, 'snooze', { dueAt: after(60) })}>
              Later today · 1 hour
            </button>
            <button onClick={() => change(suggested, 'stop')}>Stop suggesting this</button>
          </aside>
        )}
        {task && (
          <aside>
            {items.some((a) => a.owner && a.taskId === task)
              ? 'Selected from Plan'
              : 'This task is no longer available here.'}
            <button onClick={() => setTask(null)}>All activities</button>
          </aside>
        )}
        {(!task || draft) && (
          <NewActivity
            key={form}
            onEdit={() => {
              unsaved.current = true;
            }}
            compact={items.length > 0}
            draft={draft}
            projects={projects}
            discard={discard}
            save={(input, link) =>
              void run(async (signal) => {
                if (link && draft) {
                  await publish(signal, draft);
                }

                const response = (await fetchActivity(
                  'activities',
                  signal,
                  post({ ...input, source: link ? draft?.source : null }),
                )) as { id: string };
                if (response.id !== input.id || signal.aborted) {
                  throw Error();
                }

                discard();
                setFilter('');
                setTask(null);

                return link ? 'Saved with one sighting. Future scans stay separate.' : 'Saved the task only.';
              })
            }
          >
            {draft &&
              actions({
                item: {
                  title: draft.observation.label,
                  status: 'preview',
                  dueAt: null,
                  observation: draft.observation,
                },
                candidate: draft,
              })}
          </NewActivity>
        )}
        {!draft && (
          <details>
            <summary>Choose an existing observation or private Scan file</summary>
            <label>
              One item from Scan{' '}
              <input
                type="file"
                accept=".json,application/json"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  const signal = active.current?.signal;
                  if (!file) {
                    return;
                  }

                  try {
                    if (file.size > 16384) {
                      throw Error();
                    }

                    const content = await file.text();
                    if (!signal?.aborted) {
                      accept(JSON.parse(content), 'Private file');
                    }
                  } catch {
                    setNotice('Choose a Scan file containing one confirmed sighting.');
                  }
                }}
              />
            </label>
            <button
              onClick={() =>
                void run(async (signal) => {
                  const page = historyPage.parse(await fetchActivity('visits?limit=50', signal));
                  if (!signal.aborted) {
                    setHistory(
                      page.visits.flatMap((v) =>
                        v.objects
                          .filter((o) => o.confirmed)
                          .map((o) => ({
                            label: o.label,
                            visitId: v.visitId,
                            revision: v.revision,
                            objectId: o.objectId,
                            roomName: v.roomName,
                            observedAt: v.observedAt,
                            basis: isUploadTime(v) ? ('upload' as const) : ('capture' as const),
                            simulated: null,
                          })),
                      ),
                    );
                  }

                  return 'Showing confirmed items from your latest 50 reviewed visits.';
                })
              }
            >
              Check reviewed visits
            </button>
            {history?.map((row) => (
              <button key={row.visitId + row.objectId} onClick={() => select(row)}>
                {row.label} · {row.roomName} · {note(row)}
              </button>
            ))}
          </details>
        )}
        {!!publications.length && (
          <details>
            <summary>Saved sightings ({publications.length})</summary>
            {publications.map((row) => (
              <div key={row.visitId}>
                <p>
                  {row.label} · {row.roomName} · {note(row)}
                </p>
                <button onClick={() => select(row)}>Choose sighting</button>
                <button
                  onClick={() => {
                    if (
                      window.confirm(
                        'Withdraw this sighting from Memory? Linked tasks remain without the observation. Originals, exports and backups may remain.',
                      )
                    ) {
                      void run(async (signal) => {
                        const result = receipt.parse(
                          await fetchActivity(
                            'activities/sources/' + row.visitId + '?revision=' + row.revision,
                            signal,
                            { method: 'DELETE' },
                          ),
                        );
                        if (result.visitId !== row.visitId || result.revision !== row.revision) {
                          throw Error();
                        }

                        if (!signal.aborted) {
                          discard();
                        }

                        return 'Sighting withdrawn from Memory. The original is still in Scan.';
                      });
                    }
                  }}
                >
                  Withdraw from Memory
                </button>
              </div>
            ))}
          </details>
        )}
        <h2>Your activities</h2>
        {(projects.length > 0 || filter) && (
          <label>
            Project{' '}
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
        )}
        {!items.length && <p>Save a task here or send one reviewed sighting from Scan.</p>}
        {items
          .filter((item) => (task ? item.owner && item.taskId === task : !filter || item.project === filter))
          .map((item) => (
            <article key={item.id}>
              <p>
                {item.project && item.project + ' · '}
                {item.status === 'open' ? 'Open' : item.status === 'packed' ? 'Packed' : 'Done'}
                {item.dueAt && ' · ' + date(item.dueAt)}
                {item.repeatDays && ' · Every ' + item.repeatDays + ' days'}
              </p>
              <h3>{item.title}</h3>
              {item.observation && <EvidenceLine item={item.observation} />}
              {item.sourceState === 'stale' && (
                <p>Source changed or withdrawn. Check Scan before relying on this task.</p>
              )}
              {!item.owner ? (
                <p>Shared for reading only{item.expiresAt && ' until ' + date(item.expiresAt)}.</p>
              ) : (
                <>
                  {actions({ item, stored: item })}
                  {item.status !== 'done' && draft && item.simulated === draft.observation.simulated && (
                    <button onClick={() => relink(item, draft)}>Relink to reviewed sighting</button>
                  )}
                  <div className="activity-actions">
                    {item.status === 'open' && <button onClick={() => change(item, 'packed')}>Packed</button>}
                    {item.status !== 'done' && (
                      <button
                        onClick={() => confirmIntent({ selection: { item, stored: item }, intent: 'done' })}
                      >
                        Done
                      </button>
                    )}
                    {item.dueAt && item.status !== 'done' && (
                      <button onClick={() => change(item, 'stop')}>Stop reminders and repeats</button>
                    )}
                  </div>
                  <details>
                    <summary>Manage task and access</summary>
                    {item.source && <button onClick={() => change(item, 'unlink')}>Unlink evidence</button>}
                    <button
                      onClick={() => {
                        if (
                          window.confirm(
                            'Delete this task and revoke its shares? The original scan and saved sightings remain.',
                          )
                        ) {
                          change(item, 'delete');
                        }
                      }}
                    >
                      Delete task
                    </button>
                    {item.sharedWith?.map((grant) => (
                      <p key={grant.recipientId}>
                        {grant.recipientId} until {date(grant.expiresAt)}{' '}
                        <button onClick={() => change(item, 'revoke', { recipientId: grant.recipientId })}>
                          Revoke access
                        </button>
                      </p>
                    ))}
                    {item.status !== 'done' && item.simulated === false && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const recipientId = String(new FormData(e.currentTarget).get('recipient')).trim();
                          if (
                            window.confirm(
                              'Share the title, due time and status with ' + recipientId + ' for one day?',
                            )
                          ) {
                            change(item, 'share', { recipientId, expiresAt: after(1440) });
                          }
                        }}
                      >
                        <label>
                          Household member’s Memory account ID{' '}
                          <input required name="recipient" autoComplete="off" maxLength={36} />
                        </label>
                        <p>
                          Read-only for 24 hours. Includes task title, due time and status. Excludes project,
                          evidence and future repeats.
                        </p>
                        <button>Share for one day</button>
                      </form>
                    )}
                  </details>
                </>
              )}
            </article>
          ))}
      </fieldset>
    </main>
  );
}

type Input = {
  id: string;
  title: string;
  project: string | null;
  dueAt: string | null;
  repeatDays: number | null;
};
function NewActivity({
  onEdit,
  compact,
  draft,
  discard,
  save,
  children,
  projects,
}: {
  onEdit: () => void;
  compact: boolean;
  draft: Candidate | null;
  discard: () => void;
  save: (input: Input, link: boolean) => void;
  children: React.ReactNode;
  projects: string[];
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [adding, setAdding] = useState(!compact);
  const [link, setLink] = useState(false);
  const [schedule, setSchedule] = useState(false);
  const restricted = link && draft?.observation.simulated !== false;

  if (!draft && !adding) {
    return (
      <button type="button" onClick={() => setAdding(true)}>
        New activity
      </button>
    );
  }

  return (
    <section>
      <h2>{draft ? 'Review one sighting' : 'New activity'}</h2>
      {draft && (
        <>
          <p>
            From {draft.origin || 'this Memory'}
            {draft.visit && ' · ' + draft.visit.placeName}
          </p>
          <EvidenceLine item={draft.observation} />
          {children}
        </>
      )}
      <form
        autoComplete="off"
        onChange={onEdit}
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const due = data.get('due');
          const repeat = data.get('repeat');
          save(
            {
              id,
              title: String(data.get('title')).trim(),
              project: String(data.get('project')).trim() || null,
              dueAt: due ? new Date(String(due)).toISOString() : null,
              repeatDays: repeat ? Number(repeat) : null,
            },
            link,
          );
        }}
      >
        <label>
          What do you want to do?
          <input name="title" required maxLength={200} placeholder="Return the library book" />
        </label>
        <label>
          Project (optional)
          <input name="project" maxLength={120} list="activity-projects" />
        </label>
        <datalist id="activity-projects">
          {projects.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </datalist>
        {draft && (
          <label>
            <input type="checkbox" checked={link} onChange={(e) => setLink(e.target.checked)} /> Link this
            sighting
          </label>
        )}
        {link && draft?.visit && (
          <p>
            Save the details above, local IDs and revision in Memory. No images, GPS, other objects or future
            sync.
          </p>
        )}
        {restricted ? (
          <p>
            {draft?.observation.simulated
              ? 'Simulation only. This activity stays outside Plan.'
              : 'Unknown source type. Plan saves the title you enter.'}{' '}
            Suggestions and sharing are off.
          </p>
        ) : (
          <>
            <label>
              <input type="checkbox" checked={schedule} onChange={(e) => setSchedule(e.target.checked)} />{' '}
              Suggest when I open Continue
            </label>
            {schedule && (
              <>
                <label>
                  When <input type="datetime-local" name="due" required />
                </label>
                <label>
                  Repeat every (days, optional) <input type="number" min="1" max="365" name="repeat" />
                </label>
                <p>Repeats start after completion, at the same UTC time, without shares or evidence.</p>
              </>
            )}
          </>
        )}
        {(!link || draft?.observation.simulated !== true) && (
          <p>
            Plan saves your wording and due time. Authorized devices, Memory chat and backups may include
            them. The linked sighting stays separate.
          </p>
        )}
        <button type="submit" className="activity-save">
          {link && draft?.observation.simulated ? 'Save practice activity' : 'Save reminder'}
        </button>
        {(draft || compact) && (
          <button type="button" onClick={discard}>
            {draft ? 'Discard preview' : 'Cancel'}
          </button>
        )}
      </form>
    </section>
  );
}
