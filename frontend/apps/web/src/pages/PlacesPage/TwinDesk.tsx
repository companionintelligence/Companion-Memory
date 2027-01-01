import { useEffect, useRef, useState } from 'react';

import {
  deletion,
  receiveTwin,
  sameSource,
  sameTwin,
  savedTwin,
  twinList,
  twinSession,
  twinsPath,
  type TwinRequest,
  type SavedTwin,
  type Twin,
} from './twin';
import { TwinHeading, TwinReview } from './TwinReview';

import './twin.css';

type Props = { subject: string; accountLabel: string; request: TwinRequest };
type Draft = { twin: Twin; existing?: SavedTwin; expiresAt: number };
type Library = { origin: string | null; items: SavedTwin[] };
type Operation = { save: Draft } | { remove: SavedTwin };
const expired = 'Your private session ended. Check your account and reopen the room.';
const stale =
  'This room changed or was deleted. Check the latest saved twin before sending a new proposal from Scan.';

export function TwinDesk({ subject, accountLabel, request }: Props) {
  const [library, setLibrary] = useState<Library | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, select] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'replace' | 'delete' | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [restart, setRestart] = useState(0);
  const write = useRef<((operation: Operation) => Promise<void>) | null>(null);
  const discard = useRef<(() => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let waiting: (() => void) | undefined;
    let reply: MessagePort | undefined;
    let timeout: number | undefined;
    let heartbeat: number | undefined;
    let writing = false;
    let preview: Draft | null = null;
    let account: Library | null = null;

    function clearPreview() {
      window.clearTimeout(timeout);
      reply?.close();
      reply = undefined;
      preview = null;
      setDraft(null);
      setConfirm(null);
    }

    function pause(message: string) {
      if (signal.aborted) {
        return;
      }

      controller.abort();
      window.clearTimeout(heartbeat);
      waiting?.();
      write.current = null;
      discard.current = null;
      clearPreview();
      account = null;
      setLibrary(null);
      select(null);
      setBusy(false);
      setNotice(message);
    }

    async function fetchOwner(path: string, init?: RequestInit) {
      const result = await request(
        path,
        path === 'twin-session' ? '' : subject,
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        init,
      );
      signal.throwIfAborted();
      if (document.hidden) {
        throw Error();
      }

      return result;
    }

    async function verify() {
      const session = twinSession.parse(await fetchOwner('twin-session'));
      if (session.accountId !== subject || (account && account.origin !== session.scanOrigin)) {
        throw Error();
      }

      return session.scanOrigin;
    }

    async function list() {
      return twinList.parse(await fetchOwner(twinsPath)).items;
    }

    async function renew() {
      if (signal.aborted) {
        return;
      }

      try {
        await verify();
        heartbeat = window.setTimeout(renew, 15000);
      } catch {
        pause(expired);
      }
    }

    async function open() {
      try {
        const origin = await verify();
        const items = await list();
        account = { origin, items };
        setLibrary(account);
        select(items[0]?.id ?? null);
        heartbeat = window.setTimeout(renew, 15000);
        if (origin) {
          waiting = receiveTwin(
            origin,
            (value, channel) => {
              if (!account || writing || signal.aborted) {
                channel.close();

                return;
              }

              const existing = account.items.find(
                (row) => row.twin.observed.sourceId === value.observed.sourceId,
              );
              if (existing && !sameSource(existing.twin, value)) {
                channel.close();
                setNotice('This proposal changes the source record. Check the original walk in Scan.');

                return;
              }

              const deadline = Date.now() + 600000;
              preview = { twin: value, existing, expiresAt: deadline };
              reply = channel;
              setDraft(preview);
              setConfirm(null);
              setNotice('');
              timeout = window.setTimeout(() => {
                clearPreview();
                setNotice('Preview expired. Send this room again from Scan.');
              }, 600000);
            },
            setNotice,
          );
        }
      } catch {
        pause('Memory could not verify this account. Sign in to a Memory that supports room twins.');
      }
    }

    discard.current = () => {
      clearPreview();
      setNotice('Preview discarded.');
    };

    write.current = async (operation) => {
      const current = account;
      if (writing || !current || signal.aborted || document.hidden) {
        return;
      }

      writing = true;
      setBusy(true);
      setNotice('');
      setConfirm(null);

      try {
        await verify();
        let saved: SavedTwin | undefined;
        if ('save' in operation) {
          const { save } = operation;
          if (save !== preview || Date.now() >= save.expiresAt) {
            clearPreview();
            setNotice('Preview expired. Send this room again from Scan.');

            return;
          }

          const version = save.existing?.version ?? 0;
          saved = savedTwin.parse(
            await fetchOwner(twinsPath, {
              method: 'POST',
              body: JSON.stringify({ twin: save.twin, version }),
            }),
          );
          if (
            !sameTwin(saved.twin, save.twin) ||
            (save.existing && saved.id !== save.existing.id) ||
            saved.version < version
          ) {
            throw Error();
          }
        } else {
          const { id, version } = operation.remove;
          deletion.parse(
            await fetchOwner(twinsPath + '/' + id + '?version=' + version, { method: 'DELETE' }),
          );
        }

        // Never use the submitted draft as a saved record. Acknowledge only
        // after a fresh owner read confirms the exact version and contents.
        const items = await list();
        if (
          saved &&
          !items.some(
            (row) => row.id === saved.id && row.version === saved.version && sameTwin(row.twin, saved.twin),
          )
        ) {
          throw Error();
        }

        if ('remove' in operation && items.some((row) => row.id === operation.remove.id)) {
          throw Error();
        }

        account = { origin: current.origin, items };
        setLibrary(account);
        select(saved?.id ?? items[0]?.id ?? null);
        if (saved) {
          reply?.postMessage({ type: 'companion.twin.saved.v1', version: saved.version });
        }

        clearPreview();
        setNotice(saved ? 'Saved in Memory.' : 'Deleted from Memory.');
      } catch (error) {
        if (signal.aborted) {
          return;
        }

        const status = (error as { status?: number } | null)?.status;
        if (status === 409 || status === 404 || status === 410 || status === 412) {
          clearPreview();
          try {
            await verify();
            const items = await list();
            account = { origin: current.origin, items };
            setLibrary(account);
            const source = 'save' in operation ? operation.save.twin : operation.remove.twin;
            select(
              items.find((row) => row.twin.observed.sourceId === source.observed.sourceId)?.id ??
                items[0]?.id ??
                null,
            );
            setNotice(stale);
          } catch {
            pause(expired);
          }
        } else {
          pause(
            status === 401 || status === 403
              ? expired
              : 'Could not confirm the change. Check your saved twins before retrying.',
          );
        }
      } finally {
        if (!signal.aborted) {
          setBusy(false);
          writing = false;
        }
      }
    };

    function hide() {
      if (document.hidden) {
        pause(
          writing
            ? 'Change unconfirmed. Check your saved twins before retrying.'
            : 'Private view paused. Check the account to continue.',
        );
      }
    }

    const leave = () => pause(expired);
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    if (document.hidden || window.top !== window) {
      pause(expired);
    } else {
      void open();
    }

    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
      pause('');
    };
  }, [request, subject, restart]);

  const replacing = draft?.existing && !sameTwin(draft.twin, draft.existing.twin);

  return (
    <main className="twin-desk">
      <header>
        <a href="/memory/places">Places</a>
        <h1>Room twins</h1>
        {library && (
          <p>
            <bdi>{accountLabel}</bdi> · <strong>{location.host}</strong>
          </p>
        )}
      </header>
      <div role="status">
        {busy ? 'Checking the saved version…' : notice || (!library ? 'Checking this account…' : '')}
        {!library && notice && (
          <div>
            <button
              onClick={() => {
                setNotice('');
                setRestart((n) => n + 1);
              }}
            >
              Check account
            </button>
          </div>
        )}
      </div>
      {library && (
        <fieldset disabled={busy}>
          {!draft && library.origin && (
            <p>If you signed in during a transfer, return to Scan and send the room again.</p>
          )}
          {draft && (
            <section>
              <p className="twin-caption">
                Preview from <bdi>{library.origin}</bdi>
              </p>
              <h2>
                <TwinHeading value={draft.twin} />
              </h2>
              <p>
                Only you can review this room. The preview expires in 10 minutes or when you leave this tab.
              </p>
              <TwinReview value={draft.twin} previous={draft.existing?.twin} />
              <p>
                Saving keeps the room name, time, source and object IDs, three points, estimates and proposal
                in this Memory. Scan keeps its original walk.
              </p>
              {replacing ? (
                <>
                  <p>
                    This replaces the proposal in version {draft.existing?.version}. The observed points and
                    estimates stay the same.
                  </p>
                  {confirm === 'replace' ? (
                    <>
                      <button className="activity-save" onClick={() => void write.current?.({ save: draft })}>
                        Confirm replacement
                      </button>
                      <button onClick={() => setConfirm(null)}>Cancel</button>
                    </>
                  ) : (
                    <button className="activity-save" onClick={() => setConfirm('replace')}>
                      Replace proposal
                    </button>
                  )}
                </>
              ) : (
                <>
                  {draft.existing && (
                    <p>The same version is already saved. Saving again checks the existing copy.</p>
                  )}
                  <button className="activity-save" onClick={() => void write.current?.({ save: draft })}>
                    Save twin
                  </button>
                </>
              )}
              <button onClick={() => discard.current?.()}>Discard preview</button>
            </section>
          )}
          <h2>Saved twins ({library.items.length})</h2>
          {!library.items.length && (
            <p>
              {library.origin
                ? 'In Scan, choose a room and send its proposal to Memory for review.'
                : 'No rooms saved. Connect a trusted Scan in Memory to receive a proposal.'}
            </p>
          )}
          {library.items.map((item) => (
            <article key={item.id}>
              <button
                className="twin-toggle"
                aria-expanded={selected === item.id}
                onClick={() => {
                  setConfirm(null);
                  select(selected === item.id ? null : item.id);
                }}
              >
                <span>
                  <TwinHeading value={item.twin} />
                </span>
                <span>Version {item.version}</span>
              </button>
              {selected === item.id && (
                <>
                  <TwinReview value={item.twin} />
                  {!draft &&
                    (confirm === 'delete' ? (
                      <>
                        <p>
                          Delete this twin permanently? You cannot save the same capture again. Memory keeps a
                          fingerprint to prevent retries. The original walk stays in Scan.
                        </p>
                        <button
                          className="twin-delete"
                          onClick={() => void write.current?.({ remove: item })}
                        >
                          Confirm deletion
                        </button>
                        <button onClick={() => setConfirm(null)}>Cancel</button>
                      </>
                    ) : (
                      <button onClick={() => setConfirm('delete')}>Delete twin</button>
                    ))}
                </>
              )}
            </article>
          ))}
        </fieldset>
      )}
    </main>
  );
}
