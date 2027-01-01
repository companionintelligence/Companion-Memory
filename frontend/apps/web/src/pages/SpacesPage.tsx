import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchJson, getApiBaseUrl, usePageTitle } from '@ci/common';

import { PageContent } from '@/components/layout';
import { useNeedsWebSignIn, WebSignInRequired } from '@/components/WebSignInRequired';
import { useAuth } from '@/hooks/useAuth';
import './SpacesPage.css';

type Space = {
  id: string;
  name: string;
  owner: boolean;
  revision: number;
  simulated: boolean;
  publishedAt: string;
};
type Library = { recipientId: string; spaces: Space[] };
type Grant = {
  active: boolean;
  revokedAt: string | null;
  id: string;
  label: string;
  scope: string;
  purpose: string;
  expiresAt: string;
  lastReadAt: string | null;
};
type Evidence = {
  observedLabel?: string;
  room?: string;
  scanId: string;
  objectId: string;
  source: string;
  capturedAt: string | null;
  confidence: number | null;
};
type Row = {
  id?: string;
  focusRef?: string;
  aliases?: string[];
  lastSeenRoom?: { room: string; capturedAt: string; scanId: string };
  label: string;
  observations?: Evidence[];
  positionM?: number[] | null;
  geo?: { lat: number; lon: number; approximate: boolean; accuracyM: number | null } | null;
  change?: string;
  from?: string;
  deltaM?: number;
  frame?: number | string;
  scanId?: string;
  confidence?: number;
  capturedAt?: string;
};
type Result = {
  rows?: Row[];
  matched?: number;
  ambiguous?: boolean;
  nextOffset?: number | null;
  revision: number;
  reviewedObjects?: number;
  unlinkedSightings?: number;
  baseline?: boolean;
  since?: number;
  comparedAt?: string;
  priorCount?: number;
  currentCount?: number;
};
type Api = <T>(path: string, method?: string, data?: unknown) => Promise<T>;
const date = (v?: string | null) => (v ? new Date(v).toLocaleString() : 'Unknown time');
const confidence = (v?: number | null) => (v == null ? '' : ' · ' + Math.round(v * 100) + '% confidence');

function ClientSetup({ origin }: { origin: string }) {
  const [client, choose] = useState('Hermes');
  const url = origin + '/api/spaces/mcp';
  const name = 'companion_space';
  const header = 'Bearer ${COMPANION_SPACE_KEY}';
  const clients: Record<string, string> = {
    Hermes: [
      'mcp_servers:',
      '  ' + name + ':',
      '    url: ' + JSON.stringify(url),
      '    headers:',
      '      Authorization: "Bearer <PRIVATE_KEY>"',
    ].join('\n'),
    OpenClaw: JSON.stringify(
      {
        mcp: {
          servers: { [name]: { url, transport: 'streamable-http', headers: { Authorization: header } } },
        },
      },
      null,
      2,
    ),
    'OpenCode v2': JSON.stringify(
      {
        mcp: {
          servers: {
            [name]: {
              type: 'remote',
              url,
              oauth: false,
              headers: { Authorization: 'Bearer {env:COMPANION_SPACE_KEY}' },
            },
          },
        },
      },
      null,
      2,
    ),
    'Claude Code': JSON.stringify(
      { mcpServers: { [name]: { type: 'http', url, headers: { Authorization: header } } } },
      null,
      2,
    ),
  };

  return (
    <details>
      <summary>Client setup</summary>
      <label>
        Client
        <select value={client} onChange={(e) => choose(e.target.value)}>
          {Object.keys(clients).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
      <p>
        {client === 'Hermes'
          ? 'Replace the placeholder in your private Hermes configuration.'
          : 'Set COMPANION_SPACE_KEY in your client’s private environment.'}{' '}
        Merge this entry into the existing configuration. Keep credentials out of shared files.
      </p>
      <pre style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{clients[client]}</pre>
      <p>
        After reconnecting, ask “Which Place can you see? List the reviewed chairs and cite the scan IDs.”
      </p>
    </details>
  );
}

type Peer = { id: string; name: string; handle: string };

function PeerSelect({ api, changed }: { api: Api; changed?: (id: string) => void }) {
  const [peers, set] = useState<Peer[]>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    void api<Peer[]>('/peers')
      .then((rows) => {
        if (active) {
          set(rows);
        }
      })
      .catch(() => {
        if (active) {
          fail(true);
        }
      });

    return () => {
      active = false;
    };
  }, [api]);
  if (failed) {
    return <p role="alert">Linked Memories unavailable. Check your account and Ask settings.</p>;
  }

  return (
    <label>
      Linked account
      <select name="peerId" required defaultValue="" onChange={(e) => changed?.(e.target.value)}>
        <option value="">
          {!peers
            ? 'Looking up links…'
            : peers.length
              ? 'Choose an account'
              : 'No signed links. Link a Memory by invite first.'}
        </option>
        {peers?.map((p) => (
          <option value={p.id} key={p.id}>
            {p.name} · {p.handle}
          </option>
        ))}
      </select>
    </label>
  );
}

function LinkedMemories({ api }: { api: Api }) {
  const [peer, choose] = useState('');
  const [places, set] = useState<Space[]>();
  const [current, pick] = useState('');
  const [message, report] = useState('');
  const request = useRef(0);
  const selected = places?.find((s) => s.id === current);
  const ask: Api = useCallback(
    <T,>(_path: string, _method?: string, data?: unknown) =>
      api<T>('/peers/query', 'POST', {
        peerId: peer,
        request: { action: 'ask', id: current, question: data },
      }),
    [api, peer, current],
  );

  return (
    <section aria-label="Linked Memories">
      <h2>Linked Memories</h2>
      <p>Choose a linked account. Only that Memory receives your signed request.</p>
      <PeerSelect
        api={api}
        changed={(id) => {
          request.current++;
          choose(id);
          set(undefined);
          pick('');
          report('');
        }}
      />
      <button
        disabled={!peer}
        onClick={async () => {
          const ticket = ++request.current;
          set(undefined);
          pick('');
          report('Checking shared Places…');
          try {
            const { spaces } = await api<{ spaces: Space[] }>('/peers/query', 'POST', {
              peerId: peer,
              request: { action: 'list' },
            });
            if (request.current !== ticket) {
              return;
            }

            set(spaces);
            pick(spaces[0]?.id ?? '');
            report(spaces.length ? '' : 'No Places shared with you.');
          } catch {
            if (request.current === ticket) {
              report('Could not reach the linked Memory or access was withdrawn.');
            }
          }
        }}
      >
        Check shared Places
      </button>
      <p role="status">{message}</p>
      {places?.length ? (
        <label>
          Shared Place
          <select value={current} onChange={(e) => pick(e.target.value)}>
            {places.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {selected && <Questions key={peer + selected.id} space={{ ...selected, owner: false }} api={ask} />}
    </section>
  );
}

type Preview = {
  scope: 'facts' | 'spatial';
  projection: Result & { features?: { properties: { name: string } }[] };
  viewer?: unknown;
};

function Access({ space, api }: { space: Space; api: Api }) {
  const [purpose, kind] = useState('person');
  const [preview, displayPreview] = useState<Preview & { requested: string; mode: string }>();
  const previewId = useRef(0);
  const clearPreview = () => {
    previewId.current++;
    displayPreview(undefined);
  };

  const [grants, set] = useState<Grant[]>([]);
  const [error, fail] = useState('');
  const [busy, lock] = useState(false);
  const [key, show] = useState('');
  const [readable, reveal] = useState(false);
  const [history, viewHistory] = useState<Grant[]>([]);
  const [message, report] = useState('');
  const path = '/' + space.id;
  const origin = getApiBaseUrl() || window.location.origin;
  const refresh = useCallback(async () => {
    try {
      const entries = await api<Grant[]>(path + '/grants');
      set(entries.filter((g) => g.active));
      viewHistory(entries.filter((g) => !g.active));
    } catch {
      set([]);
      viewHistory([]);
      fail('Could not load access. Refresh and check your sign-in.');
    }
  }, [api, path]);
  useEffect(() => {
    void refresh();
    const clear = () => {
      show('');
      clearPreview();
    };

    window.addEventListener('pagehide', clear);
    const hide = () => {
      if (document.hidden) {
        clearPreview();
      }
    };

    document.addEventListener('visibilitychange', hide);

    return () => {
      window.removeEventListener('pagehide', clear);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [refresh]);
  function audience(values: FormData) {
    return {
      purpose,
      scope: purpose === 'compass' ? 'spatial' : String(values.get('scope')),
      ...(purpose === 'person' ? { recipientId: String(values.get('recipientId')).trim() } : {}),
      ...(purpose === 'peer' ? { peerId: values.get('peerId') } : {}),
    };
  }

  async function inspect(form: HTMLFormElement, mode = 'list', offset = 0) {
    clearPreview();
    fail('');
    show('');
    report('');
    const id = previewId.current;
    const grant = audience(new FormData(form));
    try {
      const data = await api<Preview>(path + '/preview', 'POST', {
        ...grant,
        mode,
        offset,
        revision: space.revision,
      });
      if (previewId.current === id) {
        displayPreview({ ...data, requested: grant.scope, mode });
      }
    } catch {
      if (previewId.current === id) {
        fail('Could not load this preview. Check the recipient and refresh the Place.');
      }
    }
  }

  async function run(task: () => Promise<void>) {
    clearPreview();
    lock(true);
    show('');
    fail('');
    report('');
    try {
      await task();
      await refresh();
    } catch {
      fail('Could not confirm this change. Check the account ID and refresh access.');
    } finally {
      lock(false);
    }
  }

  return (
    <section aria-label="Sharing">
      <h2>Share this Place</h2>
      <p>
        Access includes future publications. Share with this server’s accounts or people linked by a Memory
        invite. Each app gets its own key.
      </p>
      <form
        onChange={clearPreview}
        onSubmit={(e) => {
          e.preventDefault();
          const values = new FormData(e.currentTarget);
          void run(async () => {
            const { token } = await api<{ token: string | null }>(path + '/share', 'POST', {
              ...audience(values),
              label: values.get('label'),
              days: Number(values.get('days')),
              revision: space.revision,
            });
            reveal(false);
            show(token ?? '');
            report(
              token
                ? 'Copy this key now. It will only appear once.'
                : 'Shared. The recipient can open Scanned Places in Memory.',
            );
          });
        }}
      >
        <label>
          Share with
          <select
            value={purpose}
            disabled={busy}
            onChange={(e) => {
              kind(e.target.value);
              show('');
              report('');
            }}
          >
            <option value="person">Another person</option>
            <option value="peer">Linked Memory</option>
            <option value="agent">MCP client</option>
            <option value="compass">Compass</option>
          </select>
        </label>
        {purpose === 'peer' && <PeerSelect api={api} />}
        {purpose === 'person' && (
          <label>
            Recipient’s Memory account ID
            <input name="recipientId" required autoComplete="off" placeholder="Paste their account ID" />
          </label>
        )}
        <label>
          Access name
          <input
            key={purpose}
            name="label"
            required
            maxLength={100}
            placeholder={
              purpose === 'person' || purpose === 'peer'
                ? 'Alex'
                : purpose === 'agent'
                  ? 'Hermes, OpenClaw, Claude or OpenCode'
                  : 'My phone'
            }
          />
        </label>
        {purpose !== 'compass' && (
          <label>
            Permission
            <select key={purpose} name="scope">
              <option value="facts">Facts and evidence IDs</option>
              <option value="spatial">Also include rooms, positions and frame references</option>
            </select>
          </label>
        )}
        {purpose === 'person' && (
          <p>
            The private viewer in Compass and Atlas requires spatial access. That permission also reveals any
            published coordinates in Memory.
          </p>
        )}
        {purpose === 'compass' && (
          <p>Compass receives names and map coordinates for reviewed, georeferenced objects.</p>
        )}
        <label>
          Expires after
          <select name="days" defaultValue="7">
            {[1, 7, 30, 90].map((n) => (
              <option key={n} value={n}>
                {n} day{n === 1 ? '' : 's'}
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={(e) => void inspect(e.currentTarget.form!)}>
          Preview recipient view
        </button>
        {purpose !== 'compass' && (
          <button
            type="button"
            disabled={busy}
            onClick={(e) => void inspect(e.currentTarget.form!, 'sightings')}
          >
            Preview camera sightings
          </button>
        )}
        {preview && (
          <div className="handoff" aria-live="polite">
            <h3>Recipient view · Revision {preview.projection.revision}</h3>
            {preview.scope !== preview.requested && (
              <p role="alert">This recipient already has spatial access through another grant.</p>
            )}
            <p>
              {preview.scope === 'spatial' ? 'Spatial access' : 'Facts and evidence IDs'} ·{' '}
              {preview.projection.features?.length ?? preview.projection.matched}{' '}
              {purpose === 'compass'
                ? 'mapped objects'
                : preview.mode === 'sightings'
                  ? 'camera sightings'
                  : 'reviewed objects'}
            </p>
            {preview.projection.rows?.map((row, i) => (
              <article key={i}>
                <strong>{row.label}</strong>
                {row.aliases?.length ? <p>Also called · {row.aliases.join(', ')}</p> : null}
                {row.lastSeenRoom && (
                  <p>
                    Last seen in {row.lastSeenRoom.room} · {date(row.lastSeenRoom.capturedAt)}
                  </p>
                )}
                {row.positionM && <p>Scene XYZ in metres · {row.positionM.join(', ')}</p>}
                {row.geo && (
                  <p>
                    Map position · {row.geo.lat}, {row.geo.lon}
                  </p>
                )}
              </article>
            ))}
            {preview.projection.features?.slice(0, 20).map((item, i) => (
              <p key={i}>{item.properties.name}</p>
            ))}
            <details>
              <summary>Exact data sent to this reader</summary>
              <pre>{JSON.stringify(preview.projection, null, 2)}</pre>
            </details>
            {preview.viewer != null && (
              <details>
                <summary>Private viewer in Compass or Atlas</summary>
                <pre>{JSON.stringify(preview.viewer, null, 2)}</pre>
              </details>
            )}
            {preview.projection.nextOffset != null && (
              <button
                type="button"
                onClick={(e) =>
                  void inspect(e.currentTarget.form!, preview.mode, preview.projection.nextOffset!)
                }
              >
                Preview next page
              </button>
            )}
            <button type="button" onClick={clearPreview}>
              Close preview
            </button>
          </div>
        )}
        <button className="primary" disabled={busy}>
          {purpose === 'person' || purpose === 'peer' ? 'Share Place' : 'Create key'}
        </button>
      </form>
      {purpose === 'agent' && <ClientSetup origin={origin} />}
      <p role="status">{message}</p>
      {key && (
        <div className="handoff">
          <p>
            {purpose === 'agent'
              ? 'Use Streamable HTTP with a Bearer token. Keep the key in your client’s secret store.'
              : 'Choose Companion Memory in Compass under Imported, then paste this origin and key. Compass accepts only an https address, or Memory on the same device.'}
          </p>
          <p>
            If this Memory runs on a Companion Hub, first exempt /api/spaces/
            {purpose === 'agent' ? 'mcp' : 'compass'} from the Hub login in the settings of this app there.
            Otherwise the Hub refuses the key.
          </p>
          <code>
            {origin}
            {purpose === 'agent' ? '/api/spaces/mcp' : ''}
          </code>
          <label>
            Private key
            <input
              type={readable ? 'text' : 'password'}
              autoComplete="off"
              readOnly
              value={key}
              onFocus={(e) => e.target.select()}
            />
          </label>
          <button
            onClick={() => {
              const manual = () =>
                report(
                  'Could not copy the key. Choose Show key, then copy it by hand. It will only appear once.',
                );

              // Browsers offer no clipboard on a page opened over plain http.
              if (!navigator.clipboard?.writeText) {
                manual();

                return;
              }

              void navigator.clipboard
                .writeText(key)
                .then(() => report('Copied. Clear the clipboard after setup.'))
                .catch(manual);
            }}
          >
            Copy key
          </button>
          <button onClick={() => reveal(!readable)}>{readable ? 'Hide key' : 'Show key'}</button>
          <button
            onClick={() => {
              show('');
              report('');
            }}
          >
            I saved this key
          </button>
        </div>
      )}
      <p role="alert">{error}</p>
      <h2>Active access</h2>
      {grants.length === 0 && !error && <p>No active connections.</p>}
      {grants.map((g) => (
        <article key={g.id}>
          <strong>{g.label}</strong> · {g.purpose} · {g.scope}
          <p>
            Expires {date(g.expiresAt)}
            <br />
            {g.lastReadAt ? 'Last read ' + date(g.lastReadAt) : 'No reads yet'}
          </p>
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await api(path + '/grants/' + g.id, 'DELETE');
                report('Access revoked. Previously copied data may remain.');
              })
            }
          >
            Revoke
          </button>
        </article>
      ))}
      {history.length > 0 && (
        <details>
          <summary>Past access ({history.length})</summary>
          {history.map((g) => (
            <article key={g.id}>
              <strong>{g.label}</strong> · {g.purpose} · {g.scope}
              <p>
                {g.revokedAt ? 'Revoked ' + date(g.revokedAt) : 'Expired ' + date(g.expiresAt)}
                <br />
                {g.lastReadAt ? 'Last read ' + date(g.lastReadAt) : 'No reads recorded'}
              </p>
            </article>
          ))}
        </details>
      )}
      <details>
        <summary>Remove published Place</summary>
        <p>
          Deletes all published revisions and access on this server. The original Scan files remain. The
          current version of Companion Scan cannot publish this Place here again.
        </p>
        <button
          disabled={busy}
          onClick={() => {
            if (window.confirm('Delete all revisions and revoke every connection to ' + space.name + '?')) {
              void run(async () => {
                await api(path + '/' + space.revision, 'DELETE');
                window.location.assign('/spaces');
              });
            }
          }}
        >
          Delete permanently
        </button>
      </details>
    </section>
  );
}

function Questions({ space, api, local = false }: { space: Space; api: Api; local?: boolean }) {
  const [mode, select] = useState('list');
  const [since, compare] = useState(String(Math.max(1, space.revision - 1)));
  const comparing = space.owner && mode === 'changes' && space.revision > 1;
  const [label, filter] = useState('');
  const [result, display] = useState<Result>();
  const [error, fail] = useState('');
  const sequence = useRef(0);
  const clear = () => {
    sequence.current++;
    display(undefined);
    fail('');
  };

  async function ask(offset = 0) {
    const id = ++sequence.current;
    fail('');
    display(undefined);
    try {
      const data = await api<Result>('/' + space.id + (comparing ? '/compare' : '/ask'), 'POST', {
        mode,
        ...(comparing ? { since: Number(since) } : {}),
        ...(label.trim() ? { label: label.trim() } : {}),
        offset,
        revision: space.revision,
      });
      if (sequence.current === id) {
        display(data);
      }
    } catch {
      if (sequence.current === id) {
        fail('The Place or your access may have changed. Refresh to check.');
      }
    }
  }

  useEffect(() => {
    const hide = () => {
      if (document.hidden) {
        clear();
      }
    };

    document.addEventListener('visibilitychange', hide);

    return () => document.removeEventListener('visibilitychange', hide);
  }, []);

  return (
    <section>
      <h2>Ask about this Place</h2>
      <p>
        {space.owner ? 'Your Place' : 'Shared with you'} · {space.simulated ? 'Simulation · ' : ''}Revision{' '}
        {space.revision} · {date(space.publishedAt)}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <label>
          Question
          <select
            value={mode}
            onChange={(e) => {
              clear();
              select(e.target.value);
            }}
          >
            <option value="list">Which objects were confirmed?</option>
            <option value="count">How many were confirmed?</option>
            <option value="sightings">What appeared in camera frames?</option>
            {space.owner && <option value="changes">What changed between revisions?</option>}
          </select>
        </label>
        {comparing && (
          <label>
            Compare revision {space.revision} with
            <input
              required
              type="number"
              inputMode="numeric"
              min={1}
              max={space.revision - 1}
              step={1}
              value={since}
              onChange={(e) => {
                clear();
                compare(e.target.value);
              }}
            />
          </label>
        )}
        <label>
          {mode === 'sightings' ? 'Exact label, optional' : 'Exact label or alias, optional'}
          <input
            value={label}
            onChange={(e) => {
              clear();
              filter(e.target.value);
            }}
            placeholder="Try chair or flower bed"
            maxLength={140}
          />
        </label>
        <button className="primary">Ask Memory</button>
      </form>
      <p role="alert">{error}</p>
      {result && (
        <div aria-live="polite">
          {result.since && (
            <p>
              Revision {result.since} · {date(result.comparedAt)} · {result.priorCount} reviewed
              {' → '}Revision {space.revision} · {result.currentCount} reviewed. A missing review does not
              prove an object moved.
            </p>
          )}
          <h3>
            {result.baseline === false
              ? 'No earlier revision'
              : result.reviewedObjects !== undefined
                ? result.reviewedObjects +
                  (result.reviewedObjects === 1 ? ' reviewed object · ' : ' reviewed objects · ') +
                  result.unlinkedSightings +
                  (result.unlinkedSightings === 1 ? ' sighting' : ' sightings')
                : result.matched + (result.matched === 1 ? ' result' : ' results')}
          </h3>
          {local && result.rows?.some((row) => row.positionM !== undefined) && (
            <details>
              <summary>Private Place viewer</summary>
              <p>
                Sign in directly to the same Companion Memory account in{' '}
                <a rel="noreferrer" target="_blank" href="https://xr.ci.computer/#spatial">
                  Companion Compass
                </a>{' '}
                or{' '}
                <a rel="noreferrer" target="_blank" href="https://atlas.ci.computer/#spatial">
                  Companion Atlas
                </a>
                . Paste this Place ID in Room visits to see reviewed labels and last-seen rooms without map
                pins.
              </p>
              <code>{space.id}</code>
            </details>
          )}
          {result.ambiguous && (
            <p role="alert">Multiple objects match. Compare their IDs and evidence before choosing one.</p>
          )}
          {result.rows?.map((r, i) => (
            <article key={i}>
              <strong>{r.label}</strong> {r.change} {r.from && 'from ' + r.from}{' '}
              {r.deltaM !== undefined && r.deltaM.toFixed(2) + ' m'}
              {r.id && <code>{r.id}</code>}
              {r.aliases?.length ? <p>Also called · {r.aliases.join(', ')}</p> : null}
              {r.lastSeenRoom && (
                <p>
                  Last seen in {r.lastSeenRoom.room} · {date(r.lastSeenRoom.capturedAt)} · Scan{' '}
                  {r.lastSeenRoom.scanId}
                </p>
              )}
              {typeof r.frame === 'number' && (
                <p>
                  Frame {r.frame} · {r.scanId} · {date(r.capturedAt)}
                  {confidence(r.confidence)}
                </p>
              )}
              {r.positionM && (
                <p>
                  Scene XYZ in metres · {r.positionM.map((x) => x.toFixed(2)).join(', ')}
                  {typeof r.frame === 'string' && <code>Coordinate frame · {r.frame}</code>}
                </p>
              )}
              {r.geo && (
                <p>
                  {r.geo.approximate ? 'Approximate location' : 'Map location'} · {r.geo.lat.toFixed(6)},{' '}
                  {r.geo.lon.toFixed(6)} {r.geo.accuracyM !== null && '± ' + r.geo.accuracyM + ' m'}
                </p>
              )}
              {space.owner && r.geo && r.focusRef && /^[a-f0-9]{64}$/.test(r.focusRef) && (
                <p>
                  <a target="_blank" rel="noreferrer" href={'https://xr.ci.computer/#focus=' + r.focusRef}>
                    Show in Compass
                  </a>
                  {' · '}Requires a separate Compass key for map positions.
                </p>
              )}
              {r.observations?.map((o, j) => (
                <details key={j}>
                  <summary>
                    Evidence · {date(o.capturedAt)}
                    {confidence(o.confidence)}
                  </summary>
                  {o.room && <p>Room at capture · {o.room}</p>}
                  {o.observedLabel && o.observedLabel !== r.label && (
                    <p>Alternate label · {o.observedLabel}</p>
                  )}
                  <code>
                    {o.source} · Scan {o.scanId} · Object {o.objectId}
                  </code>
                </details>
              ))}
            </article>
          ))}
          {result.nextOffset != null && (
            <button onClick={() => void ask(result.nextOffset!)}>Next results</button>
          )}
          <p>
            Camera sightings can repeat. Missing evidence cannot establish absence. Position estimates can
            change with calibration.
          </p>
        </div>
      )}
    </section>
  );
}

export default function SpacesPage() {
  usePageTitle('Scanned Places');
  const [{ authToken, subject }] = useAuth();
  const needsWebSignIn = useNeedsWebSignIn();
  const [library, load] = useState<Library>();
  const [id, choose] = useState(() => new URLSearchParams(location.search).get('place') ?? '');
  const [error, fail] = useState('');
  const api: Api = useCallback(
    async <T,>(path: string, method = 'GET', data?: unknown) => {
      const value = await fetchJson<T>('/api/spaces' + path, {
        method,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}),
          ...(data ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
      if (value === undefined) {
        throw new Error('No response');
      }

      return value;
    },
    [authToken],
  );
  const [linked, showLinked] = useState(false);
  const [serial, reload] = useState(0);
  useEffect(() => {
    if (needsWebSignIn) {
      return;
    }

    let active = true;
    load(undefined);
    fail('');
    void api<Library>('')
      .then((data) => {
        if (active) {
          load(data);
        }
      })
      .catch(() => {
        if (active) {
          fail('Sign in to this Memory server and check your connection.');
        }
      });

    return () => {
      active = false;
    };
  }, [api, needsWebSignIn, serial, subject]);
  const selected = library?.spaces.find((s) => s.id === id) ?? (!id ? library?.spaces[0] : undefined);

  if (needsWebSignIn) {
    return (
      <PageContent>
        <div className="memory-spaces">
          <header>
            <h1>Scanned Places</h1>
          </header>
          <WebSignInRequired>
            Scanned Places can only be opened from a web sign-in. A device key, which is all this app signs in
            with, cannot read or share them. Open Companion Memory in a web browser and sign in to see them.
          </WebSignInRequired>
        </div>
      </PageContent>
    );
  }

  return (
    <PageContent>
      <div className="memory-spaces">
        <header>
          <h1>Scanned Places</h1>
          <button onClick={() => reload((n) => n + 1)}>Refresh</button>
        </header>
        <p role="alert">{error}</p>
        {library ? (
          <>
            <details>
              <summary>My Memory account ID</summary>
              <p>Share this ID with someone on the same Memory server to receive a Place.</p>
              <code>{library.recipientId}</code>
            </details>
            <button aria-expanded={linked} onClick={() => showLinked(!linked)}>
              {linked ? 'Close linked Memories' : 'View linked Memories'}
            </button>
            {linked && <LinkedMemories api={api} />}
            {!library.spaces.length ? (
              <p>Publish a Place from Scan’s spatial authoring panel or ask its owner for access.</p>
            ) : (
              <label>
                Place
                <select value={selected?.id ?? ''} onChange={(e) => choose(e.target.value)}>
                  {!selected && <option value="">Choose an available Place</option>}
                  {library.spaces.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} · {s.owner ? 'Mine' : 'Shared'}
                      {s.simulated ? ' · Simulation' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {selected && (
              <div key={selected.id + selected.revision} className="columns">
                <Questions space={selected} api={api} local />
                {selected.owner && <Access space={selected} api={api} />}
              </div>
            )}
          </>
        ) : (
          !error && <p>Loading Places…</p>
        )}
      </div>
    </PageContent>
  );
}
