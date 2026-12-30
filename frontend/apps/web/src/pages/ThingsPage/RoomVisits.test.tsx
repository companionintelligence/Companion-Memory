import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { changes, roomTimeline, type RoomReplay, type Visit } from './roomReplay';
import { RoomVisits } from './RoomVisits';

vi.hoisted(() => {
  vi.stubEnv('VITE_ROOM_AVATAR_ORIGIN', 'https://avatar.example.test');
  vi.stubEnv('VITE_ROOM_ATLAS_ORIGIN', 'https://atlas.example.test');
});
afterAll(() => {
  vi.unstubAllEnvs();
});
const session = vi.hoisted(() => ({
  headers: { Authorization: 'Bearer synthetic-session' },
  token: 'synthetic-session' as string | null,
  fetch: vi.fn(),
}));
vi.mock('@ci/common', () => ({
  fetchJson: session.fetch,
  GlobalUID: { encode: (type: string, id: string) => type + ':' + id },
}));
vi.mock('@/pages/MemoryPage/Components/EntityDetails/DeleteEntityDialog', () => ({
  DeleteEntityDialog: ({ entityId, onDeleted }: { entityId: string; onDeleted: () => void }) => (
    <button onClick={onDeleted}>Confirm {entityId}</button>
  ),
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => [{ subject: 'test-owner' }] }));
vi.mock('@/hooks/useSessionAuth', () => ({
  useSessionAuth: () => ({ headers: session.headers, ready: true, authToken: session.token }),
}));

const visit = (second: boolean): Visit => ({
  schema: 'companion.room-visit/1',
  axes: 'east-up-south',
  worldId: 'world',
  areaId: 'room',
  room: 'Studio',
  simulated: true,
  frame: 'registration-v1',
  revision: 'a',
  sessionId: second ? 'b' : 'a',
  scanId: second ? 'two' : 'one',
  capturedAt: second ? '2026-12-03T09:00:00Z' : '2026-12-01T09:00:00Z',
  objects: [
    {
      thingId: 'chair',
      observationId: second ? 'obs-2' : 'obs-1',
      label: 'Chair',
      position: [0, 0, second ? 0.15 : 0],
    },
    {
      thingId: second ? 'another-cup' : 'cup',
      observationId: second ? 'obs-4' : 'obs-3',
      label: 'Cup',
      position: [1, 2, 3],
    },
    {
      thingId: 'table',
      observationId: second ? 'obs-6' : 'obs-5',
      label: 'Table',
      position: [1, 2, second ? 3.14 : 3],
    },
  ],
});
const replay: RoomReplay = { schema: 'companion.room-replay/1', earlier: visit(false), later: visit(true) };
const visits = [replay.later, replay.earlier].map((v) => ({
  ...v,
  hasOrigin: false,
  eventId: v.scanId + '-event',
  relatedEventId: v === replay.later ? 'one-event' : 'two-event',
}));
afterEach(() => {
  session.token = 'synthetic-session';
  session.fetch.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Room visits', () => {
  it('does not equate labels, and uses the 15 cm threshold in 3D', () => {
    expect(changes(replay).map((r) => [r.id, r.status])).toEqual([
      ['chair', 'Moved'],
      ['cup', 'Earlier only'],
      ['another-cup', 'Later only'],
      ['table', 'Stable'],
    ]);
  });

  it('requires a browser sign-in and never uses native or scoped API keys', () => {
    session.token = null;
    render(<RoomVisits />);
    expect(screen.getByText(/sign in to memory/i)).toBeInTheDocument();
    expect(session.fetch).not.toHaveBeenCalled();
  });

  it('loads with session auth, compares, rechecks and downloads the selected pair', async () => {
    session.fetch.mockResolvedValueOnce({ visits }).mockResolvedValue(replay);
    const create = vi.fn(() => 'blob:synthetic');
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = create;
      },
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<RoomVisits />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    expect(session.fetch).toHaveBeenCalledWith(
      '/api/room-visits/compare?earlier=one-event&later=two-event',
      expect.objectContaining({ headers: session.headers, cache: 'no-store' }),
    );
    expect(await screen.findByText('Moved · 15.0 cm')).toBeInTheDocument();
    expect(screen.getByText('Earlier only')).toBeInTheDocument();
    expect(screen.getByText('Later only')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download .room.json' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(session.fetch).toHaveBeenCalledTimes(3);
    expect(create).toHaveBeenCalledWith(expect.any(Blob));
    expect((click.mock.instances[0] as HTMLAnchorElement).download).toBe('comparison.room.json');
  });

  it('clears a comparison if the owner withdrew a visit before export', async () => {
    session.fetch
      .mockResolvedValueOnce({ visits })
      .mockResolvedValueOnce(replay)
      .mockRejectedValueOnce(new Error());
    render(<RoomVisits />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Download .room.json' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('unavailable');
    expect(screen.queryByText('Moved · 15.0 cm')).toBeNull();
  });
});

it('groups only mutual approvals, presents newest first, and clears stale results on changes', async () => {
  const list = [1, 2, 3].flatMap((n) =>
    visits.map((v) => ({
      ...v,
      eventId: n + v.eventId,
      relatedEventId: n + v.relatedEventId,
      hasOrigin: n === 3,
      simulated: n !== 3,
      capturedAt: v.capturedAt.replace('2026', '202' + n),
    })),
  );
  expect(roomTimeline([...list, { ...list[0]!, eventId: 'orphan' }])[0]).toHaveLength(3);
  session.fetch.mockResolvedValueOnce({ visits: list }).mockResolvedValueOnce(replay);
  render(<RoomVisits />);
  const current = await screen.findByRole('button', { name: /Registered origin/ });
  expect(current).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getAllByText('Local frame only')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Compare visits' }));
  await screen.findByText('Moved · 15.0 cm');
  expect(session.fetch.mock.calls[1]![0]).toContain('earlier=3one-event&later=3two-event');
  fireEvent.click(screen.getAllByRole('button', { name: /Local frame only/ })[0]!);
  expect(screen.queryByText('Moved · 15.0 cm')).toBeNull();
});

it('uses the selected Memory event for removal and refreshes the approved timeline', async () => {
  session.fetch.mockResolvedValueOnce({ visits }).mockResolvedValueOnce({ visits: [] });
  render(<RoomVisits />);
  fireEvent.click(await screen.findByText('Manage these visits'));
  fireEvent.click(screen.getByRole('button', { name: 'Remove earlier event' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm event:one-event' }));
  expect(await screen.findByText(/No shared room visits/)).toBeInTheDocument();
});

describe('Private viewer connection', () => {
  async function connect() {
    session.fetch.mockResolvedValueOnce({ visits }).mockResolvedValue(replay);
    vi.stubGlobal('isSecureContext', true);
    const popup = vi.spyOn(window, 'open').mockReturnValue(window);
    render(<RoomVisits />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    const open = await screen.findByRole('button', { name: /Open in Atlas/ });
    expect(screen.queryByRole('button', { name: /Open in Avatar/ })).toBeNull();
    vi.useFakeTimers();
    fireEvent.click(open);
    expect(popup).toHaveBeenCalledWith('https://atlas.example.test/?memoryVisit=1&roomReplay=1', '_blank');
    const port = {
      postMessage: vi.fn(),
      close: vi.fn(),
      onmessage: null as ((event: MessageEvent) => void) | null,
    };
    const ready = (origin: string, source: Window | null) =>
      window.dispatchEvent(
        Object.assign(new Event('message'), {
          source,
          origin,
          data: 'companion.room-ready/1',
          ports: [port],
        }),
      );
    ready('https://avatar.example.test', window);
    ready('https://atlas.example.test', null);
    ready('https://other.example.test', window);
    expect(session.fetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      ready('https://atlas.example.test', window);
    });
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'open', pair: replay });
    expect(screen.queryByText(/Sharing this comparison with/)).toBeNull();

    return {
      port,
      ack: () =>
        act(() => {
          port.onmessage?.(new MessageEvent('message', { data: 'accepted' }));
        }),
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });
  it('requires acknowledgements, preserves the connection on download and rechecks consent at renewal', async () => {
    const { port, ack } = await connect();
    ack();
    expect(screen.getByText(/Sharing this comparison with Atlas/)).toBeInTheDocument();
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = vi.fn(() => 'blob:test');

        static override revokeObjectURL = vi.fn();
      },
    );
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    session.fetch.mockResolvedValueOnce(structuredClone(replay));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Download .room.json' }));
    });
    expect(download).toHaveBeenCalledOnce();
    expect(port.close).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(port.postMessage).toHaveBeenLastCalledWith('renew');
    ack();
    session.fetch.mockRejectedValueOnce(new Error('withdrawn'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(port.postMessage).toHaveBeenLastCalledWith('close');
    expect(port.close).toHaveBeenCalledOnce();
    expect(screen.queryByText(/Sharing this comparison with/)).toBeNull();
  });
  it.each([false, true])('expires a missing acknowledgement (renewal %s)', async (renew) => {
    const { port, ack } = await connect();
    if (renew) {
      ack();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
      });
      expect(port.postMessage).toHaveBeenLastCalledWith('renew');
    }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(port.postMessage).toHaveBeenLastCalledWith('close');
    expect(port.close).toHaveBeenCalledOnce();
    expect(screen.queryByText(/Sharing this comparison with/)).toBeNull();
  });
  it('answers only after acknowledgement and forwards verified citations without transferring credentials', async () => {
    const { port, ack } = await connect();
    const request = { type: 'ask', id: 'request', question: 'What moved?', thingId: 'chair' };
    async function ask(data: unknown) {
      await act(async () => {
        port.onmessage?.(new MessageEvent('message', { data }));
      });
    }

    await ask(request);
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'unavailable', id: 'request' });
    ack();
    await ask({ ...request, thingId: 'unknown' });
    expect(session.fetch).toHaveBeenCalledTimes(3);
    session.fetch.mockResolvedValueOnce({
      text: 'The chair moved.',
      thingIds: ['chair'],
      token: 'unrelated',
    });
    await ask(request);
    expect(session.fetch).toHaveBeenCalledWith(
      '/api/room-visits/ask',
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining(session.headers) }),
    );
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'answer',
      id: 'request',
      text: 'The chair moved.',
      thingIds: ['chair'],
    });
    session.fetch.mockResolvedValueOnce({ text: 'Unknown', thingIds: ['elsewhere'] });
    await ask(request);
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'unavailable', id: 'request' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(port.postMessage).toHaveBeenLastCalledWith('renew');
    ack();
    expect(port.close).not.toHaveBeenCalled();
  });
});
