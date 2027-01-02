import { FetchJsonError } from '@ci/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { compareEvidence } from './comparisonEvidence';
import { destinations, localPair, openVisitReview, type Guide, type Viewer } from './visitHandoff';
import { toHeading, type Visit } from './visitImport';
import { visitWindow } from './visitSync';

const id = (n: number) => String(n).repeat(32);
const visit = (n: number): Visit => ({
  visitId: id(n),
  aligned: true,
  frameId: id(4),
  placeId: id(3),
  placeName: 'Space',
  roomId: id(5),
  roomName: 'Desk',
  revision: 1,
  observedAt: '2026-02-0' + n + 'T12:00:00Z',
  objects: [6, 7].map((i) => ({
    objectId: id(i),
    confirmed: i === 6,
    label: 'Marker ' + i,
    positionM: [1, 2, 3],
    earth: { lat: 20, lng: 50, accuracyM: 10, approximate: false },
    evidenceId: id(8),
    accuracyM: null,
  })),
});
const comparison = compareEvidence(visit(1), visit(2));
const selection = { objectId: id(6), record: 'b' as const };
const grant = 'a'.repeat(64);
const origin = 'https://atlas.ci.computer';
const open = (viewer: Viewer = 'atlas', guide?: Guide, room = false, design = false, preview = false) => {
  const popup = {} as Window;
  const launch = vi.spyOn(window, 'open').mockReturnValue(popup);
  const log = vi.fn();
  const load = vi.fn();
  const port = { postMessage: vi.fn(), close: vi.fn() } as unknown as MessagePort;
  const stop = openVisitReview(viewer, comparison, load, log, selection, guide, room, design, preview);
  function ready(source: Window = popup, from = new URL(destinations[viewer]).origin) {
    window.dispatchEvent(
      new MessageEvent('message', { source, origin: from, data: 'companion.review.ready.v1', ports: [port] }),
    );
  }

  const result = { grant, expiresAt: Date.now() + 600000, pair: localPair(comparison) };

  return { ready, load, launch, port, stop, popup, log, result };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('direct visit reviews', () => {
  it('binds an exact app window to one verified projection and rechecks it before renewal', async () => {
    vi.useFakeTimers();
    const { ready, load, launch, port, stop, popup, result } = open();
    expect(launch).toHaveBeenCalledWith(
      origin + '/#spatial-review?from=' + encodeURIComponent(location.origin),
      '_blank',
    );
    ready(popup, origin + '.invalid');
    ready(window);
    expect(load).not.toHaveBeenCalled();
    load
      .mockResolvedValueOnce(result)
      .mockResolvedValueOnce({ valid: true })
      .mockRejectedValueOnce(new Error('expired'))
      .mockResolvedValueOnce({ closed: true });
    ready();
    ready();
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(1);
    const { pair } = result;
    for (const v of pair.visits) {
      expect(v.objects).toHaveLength(1);
      expect(v.objects[0]).toMatchObject({ objectId: id(6), earth: null, evidenceId: null });
    }

    expect(port.postMessage).toHaveBeenCalledWith({ type: 'companion.review.open.v1', pair, selection });
    await vi.advanceTimersByTimeAsync(20000);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.renew.v1');
    await vi.advanceTimersByTimeAsync(20000);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
    expect(load.mock.calls.map((c) => c[0])).toEqual([
      'review',
      'review/check',
      'review/check',
      'review/close',
    ]);
    expect(port.close).toHaveBeenCalledOnce();
    stop();
  });
  it('stops a late reply on account or selection change', async () => {
    const { ready, load, port, stop, result } = open();
    let finish!: (data: unknown) => void;
    load
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({ closed: true });
    ready();
    stop();
    expect(load.mock.calls[0]![1].aborted).toBe(true);
    finish(result);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    expect(port.postMessage).toHaveBeenCalledWith('companion.review.close.v1');
  });
  it('blocks a reintroduced location or a new revision under old consent', async () => {
    for (const location of [true, false]) {
      const { ready, load, port, log, result } = open();
      const item = result.pair.visits[1];
      if (location) {
        item.objects[0]!.earth = visit(2).objects[0]!.earth;
      } else {
        item.revision++;
      }

      load.mockResolvedValueOnce(result).mockResolvedValueOnce({ closed: true });
      ready();
      await vi.waitFor(() => expect(log).toHaveBeenLastCalledWith('unavailable'));
      expect(port.postMessage).toHaveBeenCalledTimes(1);
      expect(port.postMessage).toHaveBeenCalledWith('companion.review.close.v1');
    }
  });
  it('replaces the loaded window only after validating every page and detects duplicate records', async () => {
    const first = { visits: [toHeading(visit(2))], nextCursor: 'next' };
    const second = { visits: [toHeading(visit(1))], nextCursor: null };
    const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    expect((await visitWindow(read, 60)).visits).toEqual([...first.visits, ...second.visits]);
    expect(read.mock.calls[1]![0]).toMatch(/cursor=next/);
    await expect(visitWindow(async () => first, 60)).rejects.toThrow();
  });
});

describe('private guide conversations', () => {
  const pairKey = { before: id(1), after: id(2), beforeRevision: 1, afterRevision: 1 };
  const turn = {
    id: '5ec772b2-8789-4bc0-be07-67ec36e013fe',
    guide: 'iris',
    question: 'How far apart are they?',
    answer: 'The two markers overlap.',
    objectId: id(6),
    record: 'a',
  };
  const saved = { version: 1, turns: [turn] };
  const plan = {
    outlines: [
      [
        [0, 0],
        [1, 0],
        [1, 2],
      ],
    ],
    walls: [[0, 0, 1, 0]],
    openings: [[1, 0, 1, 1]],
  };
  const plans = [{ ...plan, frameId: id(4) }, plan];
  const request = { type: 'companion.dialogue.request.v1', id: '3bf4625c-cda1-428e-8f7d-0a2773c0f77e' };
  const reply = { type: 'companion.dialogue.response.v1', id: request.id };
  const send = (port: MessagePort, data: object) =>
    port.onmessage!.call(port, new MessageEvent('message', { data: { ...request, ...data } }));

  async function connect(viewer: Viewer, guide?: Guide, room = false, design = false) {
    vi.useFakeTimers();
    const review = open(viewer, guide, room, design);
    review.load.mockResolvedValueOnce(review.result).mockResolvedValue({ closed: true });
    review.ready();
    await vi.advanceTimersByTimeAsync(1);

    return review;
  }

  const appliance = {
    id: request.id,
    kind: 'dishwasher',
    x: 1.25,
    z: -1.5,
    width: 0.6,
    depth: 0.6,
    height: 0.84,
    rotation: 90,
    projection: 0.6,
    open: true,
  };
  const layout = { name: 'Galley', items: [appliance] };
  const design = {
    layouts: [{ name: 'Baseline', items: [] }, layout],
    selected: 1,
    decision: 'preferred',
    note: 'Confirm the opposite cabinet.',
    aisle: 1,
    tolerance: 0.02,
  };
  const summary = { name: layout.name, decision: design.decision, note: design.note, version: 1 };
  const read = { action: 'design-read', record: 'a' };
  const write = { action: 'design-save', record: 'a', scope: turn.id, version: 0, design };
  const empty = { scope: turn.id, version: 0, design: null, history: [] };
  const receipt = { scope: turn.id, version: 1, design, history: [summary] };
  const registration = {
    marks: [
      [0, 0],
      [2, 0],
      [0, 2],
    ],
    position: [1, 1],
  };
  const registered = { ...design, registration };

  it('transports only dual-granted floor marks and confirms explicit removal without a phantom registration', async () => {
    const { load, port, stop } = await connect('scan', 'june', true, true);
    const marked = { ...receipt, design: registered };
    for (const [cmd, state] of [
      [{ ...write, design: registered }, marked],
      [read, marked],
      [
        { ...write, version: 1, design: { ...design, registration: null } },
        { ...receipt, version: 2, history: [summary, { ...summary, version: 2 }] },
      ],
    ] as const) {
      load.mockResolvedValueOnce(state);
      send(port, cmd);
      await vi.advanceTimersByTimeAsync(1);
      const { action, ...data } = cmd;
      expect(load.mock.lastCall![0]).toBe('dialogue/' + action);
      expect(JSON.parse(load.mock.lastCall![2].body)).toEqual({ ...pairKey, grant, ...data });
      expect(port.postMessage).toHaveBeenLastCalledWith({ ...reply, state });
    }

    stop();
  });

  it('never forwards a registration edit without both grants, malformed triangles or headset handles', async () => {
    for (const [allowRoom, change] of [
      [false, registration],
      [false, null],
      [
        true,
        {
          ...registration,
          marks: [
            [0, 0],
            [1, 0],
            [2, 0],
          ],
        },
      ],
      [true, { ...registration, anchorHandle: turn.id }],
      [true, { ...registration, position: [0, 0, 1] }],
    ] as const) {
      const { load, port } = await connect('scan', 'june', allowRoom, true);
      send(port, { ...write, design: { ...design, registration: change } });
      expect(load.mock.calls.map(([path]) => path)).toEqual(['review', 'review/close']);
      expect(port.close).toHaveBeenCalledOnce();
    }
  });

  it('closes on leaked registrations, mismatched positions or unconfirmed removal', async () => {
    for (const [room, cmd] of [
      [false, read],
      [false, write],
      [true, { ...write, design: { ...design, registration: { ...registration, position: null } } }],
      [true, { ...write, design: { ...design, registration: null } }],
    ] as const) {
      const { load, port } = await connect('scan', 'iris', room, true);
      load.mockResolvedValueOnce({ ...receipt, design: registered });
      send(port, cmd);
      await vi.advanceTimersByTimeAsync(1);
      expect(port.postMessage).toHaveBeenCalledTimes(2);
      expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
    }
  });

  it('authorizes a single plan design channel independently of measured room data', async () => {
    const { load, port, launch, stop } = await connect('scan', 'oscar', false, true);
    expect(launch.mock.lastCall?.[0]).toContain('/editor?voiceReview=1&designReview=1#spatial-review?from=');
    expect(JSON.parse(load.mock.calls[0]![2].body)).toEqual({
      ...pairKey,
      viewer: 'oscar',
      dialogue: true,
      design: true,
    });
    expect(port.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ dialogue: { guide: 'oscar', design: true } }),
    );
    for (const [cmd, state] of [
      [read, empty],
      [write, receipt],
      [read, receipt],
      [
        { ...write, version: 1, design: null },
        { ...empty, version: 2 },
      ],
    ] as const) {
      load.mockResolvedValueOnce(state);
      send(port, cmd);
      await vi.advanceTimersByTimeAsync(1);
      const [path, , init] = load.mock.lastCall!;
      const { action, ...data } = cmd;
      expect(path).toBe('dialogue/' + action);
      expect(JSON.parse(init.body)).toEqual({ ...pairKey, grant, ...data });
      expect(port.postMessage).toHaveBeenLastCalledWith({ ...reply, state });
    }

    send(port, { action: 'room-read', record: 'a' });
    expect(port.close).toHaveBeenCalledOnce();
    stop();
  });
  it('keeps design grants off maps and denies design access to an ordinary room grant', async () => {
    for (const viewer of ['scan', 'compass', 'atlas'] as const) {
      const { load, port, launch } = await connect(viewer, 'june', true, viewer !== 'scan');
      expect(launch.mock.lastCall?.[0]).not.toContain('designReview');
      expect(JSON.parse(load.mock.calls[0]![2].body)).not.toHaveProperty('design');
      send(port, read);
      expect(load.mock.calls.map((c) => c[0])).toEqual(['review', 'review/close']);
      expect(port.close).toHaveBeenCalledOnce();
    }
  });
  it('retains both opt-ins, reports a conflict without replay and drops a late design after revocation', async () => {
    const { load, port, launch, stop } = await connect('scan', 'iris', true, true);
    expect(launch.mock.lastCall?.[0]).toContain('voiceReview=1&roomReview=1&designReview=1');
    expect(port.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ dialogue: { guide: 'iris', room: true, design: true } }),
    );
    load.mockRejectedValueOnce(new FetchJsonError(409, 'private details'));
    send(port, write);
    await vi.advanceTimersByTimeAsync(1);
    expect(port.postMessage).toHaveBeenLastCalledWith({ ...reply, error: true });
    let resolve!: (value: unknown) => void;
    load.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    send(port, { ...read, record: 'b' });
    stop();
    resolve(receipt);
    await vi.advanceTimersByTimeAsync(1);
    expect(load.mock.calls.map(([path]) => path)).toEqual([
      'review',
      'dialogue/design-save',
      'dialogue/design-read',
      'review/close',
    ]);
    expect(port.postMessage).toHaveBeenCalledTimes(3);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });
  it('rejects invalid proposals and prevents the editor from overriding the pair or grant', async () => {
    const altered = (items: unknown[]) => ({
      ...write,
      design: { ...design, selected: 0, layouts: [{ ...layout, items }] },
    });
    for (const cmd of [
      { ...read, grant },
      { ...read, record: 'other' },
      { ...write, before: id(9) },
      { ...write, scope: 'bad' },
      { ...write, design: { ...design, selected: 2 } },
      { ...write, design: { ...design, note: 'a\u202eb' } },
      { ...write, design: { ...design, note: 'a\u061cb' } },
      { ...write, design: { ...design, tolerance: 1.01 } },
      altered([{ ...appliance, gps: [0, 1] }]),
      altered([appliance, { ...appliance, id: appliance.id.toUpperCase() }]),
      altered([{ ...appliance, x: Infinity }]),
      altered([{ ...appliance, projection: 0 }]),
      altered([{ ...appliance, rotation: 45 }]),
    ]) {
      const { load, port } = await connect('scan', 'june', false, true);
      send(port, cmd);
      expect(load.mock.calls.map(([path]) => path)).toEqual(['review', 'review/close']);
      expect(port.close).toHaveBeenCalledOnce();
    }
  });
  it('discards leaked fields, inconsistent history and mismatched save receipts', async () => {
    for (const state of [
      { ...receipt, grant },
      { ...receipt, scope: request.id },
      { ...receipt, history: [{ ...summary, name: 'Other' }] },
      { ...receipt, history: [{ ...summary, account: 'extra' }] },
      { ...receipt, version: 2, history: [{ ...summary, version: 2 }] },
      { ...receipt, design: { ...design, aisle: 2 } },
      { ...receipt, design: null },
    ]) {
      const { port, load } = await connect('scan', 'june', false, true);
      load.mockResolvedValueOnce(state);
      send(port, write);
      await vi.advanceTimersByTimeAsync(1);
      expect(port.postMessage).toHaveBeenCalledTimes(2);
      expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
    }
  });

  it('keeps room grants separate and never sends guide scope to maps', async () => {
    const { load, port } = await connect('scan', 'june');
    send(port, { action: 'room-read', record: 'a' });
    await vi.advanceTimersByTimeAsync(1);
    expect(load.mock.calls.map((c) => c[0])).toEqual(['review', 'review/close']);
    expect(port.close).toHaveBeenCalledOnce();
    const atlas = await connect('atlas', 'june', true);
    expect(JSON.parse(atlas.load.mock.calls[0]![2].body)).toEqual({ ...pairKey, viewer: 'atlas' });
    send(atlas.port, { action: 'room-read', record: 'b' });
    expect(atlas.port.close).toHaveBeenCalledOnce();
    expect(atlas.load.mock.calls.map((c) => c[0])).toEqual(['review', 'review/close']);
    atlas.stop();
  });
  it('reads and writes a room only on the explicitly enabled exact pair, with no server grant crossing the port', async () => {
    const { load, launch, port, stop } = await connect('scan', 'iris', true);
    expect(launch.mock.calls[0]?.[0]).toContain('/editor?voiceReview=1&roomReview=1#spatial-review?from=');
    expect(JSON.parse(load.mock.calls[0]![2].body)).toEqual({
      ...pairKey,
      viewer: 'oscar',
      dialogue: true,
      room: true,
    });
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ dialogue: { guide: 'iris', room: true } }),
    );
    const scope = turn.id;
    const room = {
      marks: [
        [0, 0],
        [2, 0],
        [1, 3],
      ],
      position: [1, 1],
      mesh: {
        origin: 'headset',
        source: 'planes',
        xyz: [0, 0, 0, 4000, 0, 0, 0, 0, 4000, 4000, 0, 4000, 0, 2400, 0],
        indices: [0, 2, 1, 1, 2, 3, 0, 1, 4],
      },
    };
    for (const [cmd, state] of [
      [
        { action: 'room-read', record: 'b' },
        { scope, version: 0, room: null },
      ],
      [
        { action: 'room-save', record: 'b', version: 0, room },
        { scope, version: 1, room },
      ],
    ] as const) {
      load.mockResolvedValueOnce(state);
      send(port, cmd);
      await vi.advanceTimersByTimeAsync(1);
      const [path, , init] = load.mock.lastCall!;
      expect(path).toBe('dialogue/' + cmd.action);
      expect(JSON.parse(init.body)).toEqual({
        ...pairKey,
        grant,
        record: 'b',
        ...(cmd.action === 'room-save' && { room, version: 0 }),
      });
      expect(port.postMessage).toHaveBeenLastCalledWith({ ...reply, state });
    }

    stop();
  });
  it('closes on an out of bounds mesh or extra data in a room receipt', async () => {
    const a = await connect('scan', 'oscar', true);
    send(a.port, {
      action: 'room-save',
      version: 0,
      record: 'a',
      room: {
        marks: null,
        position: null,
        mesh: { origin: 'import', source: 'mesh', xyz: [0, 0, 0, 0, 0, 1, 1, 0, 1], indices: [0, 1, 3] },
      },
    });
    expect(a.port.close).toHaveBeenCalledOnce();
    const b = await connect('scan', 'oscar', true);
    b.load.mockResolvedValueOnce({ version: 0, scope: turn.id, room: null, secret: grant });
    send(b.port, { action: 'room-read', record: 'b' });
    await vi.advanceTimersByTimeAsync(1);
    expect(b.port.close).toHaveBeenCalledOnce();
    expect(b.port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });

  it('binds every operation to one opted-in grant and returns only the validated thread', async () => {
    const { port, load, stop, result, launch } = await connect('scan', 'june');
    expect(launch.mock.calls[0]?.[0]).toBe(
      'https://scan.ci.computer/editor?voiceReview=1#spatial-review?from=' +
        encodeURIComponent(location.origin),
    );
    expect(JSON.parse(load.mock.calls[0]![2].body)).toEqual({ ...pairKey, viewer: 'oscar', dialogue: true });
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'companion.review.open.v1',
      pair: result.pair,
      selection,
      dialogue: { guide: 'june' },
    });
    for (const [action, body, state] of [
      ['append', { version: 0, turn }, saved],
      ['read', {}, saved],
      ['plans', { version: 1, plans }, { version: 2, turns: [turn], plans }],
      ['read', {}, { version: 2, turns: [turn], plans }],
      ['clear', { version: 2 }, { version: 3, turns: [], plans }],
      ['plans', { version: 3, plans: null }, { version: 4, turns: [] }],
    ] as const) {
      load.mockResolvedValueOnce(state);
      send(port, { action, ...body });
      await vi.advanceTimersByTimeAsync(1);
      const [path, , init] = load.mock.lastCall!;
      expect(path).toBe('dialogue/' + action);
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ ...pairKey, grant, ...body });
      expect(port.postMessage).toHaveBeenLastCalledWith({ ...reply, state });
    }

    stop();
  });

  it('never accepts dialogue from a default review, Compass or Atlas', async () => {
    for (const viewer of ['scan', 'compass', 'atlas'] as const) {
      const { port, load, result, launch } = await connect(viewer, viewer === 'scan' ? undefined : 'iris');
      expect(launch.mock.lastCall?.[0]).toBe(
        destinations[viewer] + '#spatial-review?from=' + encodeURIComponent(location.origin),
      );
      expect(JSON.parse(load.mock.calls[0]![2].body)).toEqual({
        ...pairKey,
        viewer: viewer === 'scan' ? 'oscar' : viewer,
      });
      expect(port.postMessage).toHaveBeenCalledWith({
        type: 'companion.review.open.v1',
        pair: result.pair,
        selection,
      });
      send(port, { action: 'read' });
      expect(load.mock.calls.map((args) => args[0])).toEqual(['review', 'review/close']);
      expect(port.close).toHaveBeenCalledOnce();
    }
  });

  it('keeps the existing guide handle only inside Memory when Scan renews and closes', async () => {
    const { load, port, stop } = await connect('scan', 'iris');
    load.mockResolvedValueOnce({ valid: true });
    await vi.advanceTimersByTimeAsync(20000);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.renew.v1');
    stop();
    expect(load.mock.calls.map(([path]) => path)).toEqual(['review', 'review/check', 'review/close']);
    for (const [, , init] of load.mock.calls.slice(1)) {
      expect(JSON.parse(init.body)).toEqual({ viewer: 'oscar', grant });
    }

    expect(JSON.stringify(vi.mocked(port.postMessage).mock.calls)).not.toContain(grant);
  });

  it('waits for confirmation, never accepts late readiness, and only grants access once', async () => {
    vi.useFakeTimers();
    const first = open('scan', 'june');
    first.load.mockResolvedValueOnce(first.result).mockResolvedValue({ closed: true });
    await vi.advanceTimersByTimeAsync(74000);
    first.ready(first.popup, 'https://avatar.ci.computer');
    first.ready(first.popup, 'https://scan.ci.computer.invalid');
    first.ready(window, 'https://scan.ci.computer');
    expect(first.load).not.toHaveBeenCalled();
    first.ready();
    first.ready();
    await vi.advanceTimersByTimeAsync(1500);
    expect(first.load).toHaveBeenCalledTimes(1);
    expect(first.log).toHaveBeenLastCalledWith('active');
    first.stop();

    const second = open('scan', 'iris');
    vi.setSystemTime(Date.now() + 75001);
    second.ready();
    expect(second.load).not.toHaveBeenCalled();
    expect(second.log).toHaveBeenLastCalledWith('unavailable');
  });

  it('revokes a grant returned after the launch deadline even when background timers were suspended', async () => {
    vi.useFakeTimers();
    const { ready, port, log, load, result } = open('scan', 'iris');
    load.mockResolvedValueOnce(result).mockResolvedValue({ closed: true });
    ready();
    vi.setSystemTime(Date.now() + 75001);
    await vi.advanceTimersByTimeAsync(1);
    expect(log).toHaveBeenLastCalledWith('unavailable');
    expect(load.mock.calls.map(([path]) => path)).toEqual(['review', 'review/close']);
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith('companion.review.close.v1');
  });

  it.each([
    new TypeError('Failed to fetch'),
    new DOMException('Network', 'NetworkError'),
    new DOMException('Timed out', 'TimeoutError'),
    new FetchJsonError(503, 'Unavailable'),
  ])(
    'rechecks a temporary failure within the same grant without re-opening or replaying a write (%s)',
    async (error) => {
      const { port, load, stop } = await connect('scan', 'iris');
      load.mockRejectedValueOnce(error).mockResolvedValueOnce({ valid: true });
      await vi.advanceTimersByTimeAsync(20000);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(998);
      expect(port.postMessage).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2);
      expect(load.mock.calls.map(([path]) => path)).toEqual(['review', 'review/check', 'review/check']);
      expect(load.mock.calls[1]?.[2].body).toBe(load.mock.calls[2]?.[2].body);
      expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.renew.v1');
      stop();
    },
  );

  it.each([400, 401, 403, 404, 408, 409, 429])('never retries rejected access (%i)', async (status) => {
    const { port, load } = await connect('scan', 'june');
    load.mockRejectedValueOnce(new FetchJsonError(status, 'Denied'));
    await vi.advanceTimersByTimeAsync(70000);
    expect(load.mock.calls.map(([path]) => path)).toEqual(['review', 'review/check', 'review/close']);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });

  it('fails closed on malformed replies, even during a retry', async () => {
    const { port, load } = await connect('scan', 'oscar');
    load.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce({ valid: true, extra: true });
    await vi.advanceTimersByTimeAsync(22000);
    expect(load.mock.calls.map(([path]) => path)).toEqual([
      'review',
      'review/check',
      'review/check',
      'review/close',
    ]);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });

  it('drops queued retries when access ends and never retries an unrelated abort', async () => {
    for (const e of [new TypeError('offline'), new DOMException('cancelled', 'AbortError')]) {
      const { port, load, stop } = await connect('scan', 'oscar');
      load.mockRejectedValueOnce(e);
      await vi.advanceTimersByTimeAsync(20000);
      expect(port.close).toHaveBeenCalledTimes(e instanceof TypeError ? 0 : 1);
      stop();
      await vi.advanceTimersByTimeAsync(60000);
      expect(load.mock.calls.map(([path]) => path)).toEqual(['review', 'review/check', 'review/close']);
    }
  });

  it('bounds retries and closes a stuck check at the last verified lease deadline', async () => {
    const { port, load } = await connect('scan', 'iris');
    const error = new FetchJsonError(502, 'Gateway error');
    load
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(59000);
    expect(load).toHaveBeenCalledTimes(4);
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(load.mock.calls[3]?.[1].aborted).toBe(true);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });

  it('caps the absolute lifetime at ten minutes even with a later server clock and successful checks', async () => {
    vi.useFakeTimers();
    const { load, port, ready, result } = open('scan', 'iris');
    load
      .mockResolvedValueOnce({ ...result, expiresAt: Date.now() + 650000 })
      .mockResolvedValue({ valid: true });
    ready();
    await vi.advanceTimersByTimeAsync(599999);
    expect(port.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(port.close).toHaveBeenCalledExactlyOnceWith();
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });

  it('refuses other pairs, unapproved points, unbounded text and requests past the renewal deadline', async () => {
    for (const data of [
      { action: 'read', before: id(7) },
      { action: 'clear', grant, version: 1 },
      { action: 'clear' },
      { action: 'append', version: 1, turn: { ...turn, objectId: id(7) } },
      { action: 'append', version: 1, turn: { ...turn, question: 'a'.repeat(501) } },
      { action: 'append', version: 1, turn: { ...turn, answer: '  ' } },
      { action: 'append', version: 1, turn: { ...turn, answer: 'one\ntwo' } },
      { action: 'append', version: 1, turn: { ...turn, question: '\u202eunsafe' } },
      { action: 'append', version: 1, turn: { ...turn, question: 'one\u0085two' } },
      { action: 'append', version: 1, turn: { ...turn, id: '00000000-0000-0000-0000-000000000000' } },
      { action: 'plans', version: 1, plans: [plan] },
      { action: 'plans', version: 1, plans: [plan, { ...plan, frameId: id(7) }] },
      { action: 'plans', version: 1, plans: [plan, { ...plan, photo: 'not allowed' }] },
      { action: 'plans', version: 1, plans: [plan, { ...plan, walls: [[9000, 1, 2, 3]] }] },
      { action: 'plans', version: 1, plans: [plan, { ...plan, outlines: Array(13).fill(plan.outlines[0]) }] },
      { action: 'read' },
    ]) {
      const { port, load } = await connect('scan', 'june');
      if (Object.keys(data).length === 1 && data.action === 'read') {
        vi.setSystemTime(Date.now() + 60001);
      }

      send(port, data);
      expect(load.mock.calls.map((args) => args[0])).toEqual(['review', 'review/close']);
      expect(port.close).toHaveBeenCalledOnce();
    }
  });

  it('does not forward unapproved or unexpected fields from the server', async () => {
    for (const result of [
      { ...saved, grant },
      { ...saved, turns: [{ ...turn, objectId: id(7) }] },
      { ...saved, turns: [turn, turn] },
      { ...saved, plans: [{ ...plan, frameId: id(9) }, plan] },
      { ...saved, plans: [plan, { ...plan, earth: { lat: 30, lng: 40 } }] },
      { ...saved, plans: [plan, { ...plan, openings: Array(129).fill(plan.openings[0]) }] },
    ]) {
      const { port, load } = await connect('scan', 'iris');
      load.mockResolvedValueOnce(result);
      send(port, { action: 'read' });
      await vi.advanceTimersByTimeAsync(1);
      expect(port.postMessage).toHaveBeenCalledTimes(2);
      expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
    }
  });

  it('hides conflict details, allows a fresh read and ends access when a visit is withdrawn', async () => {
    const { port, load } = await connect('scan', 'oscar');
    load
      .mockRejectedValueOnce(new FetchJsonError(409, grant))
      .mockResolvedValueOnce(saved)
      .mockRejectedValueOnce(new FetchJsonError(404, grant));
    send(port, { action: 'append', version: 0, turn });
    await vi.advanceTimersByTimeAsync(1);
    expect(port.postMessage).toHaveBeenLastCalledWith({ ...reply, error: true });
    send(port, { action: 'read' });
    await vi.advanceTimersByTimeAsync(1);
    expect(port.postMessage).toHaveBeenLastCalledWith({ ...reply, state: saved });
    send(port, { action: 'read' });
    await vi.advanceTimersByTimeAsync(1);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });

  it('cancels an in-flight read and drops the response when the account or selection changes', async () => {
    const { port, load, stop } = await connect('scan', 'iris');
    let finish!: (state: unknown) => void;
    load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    send(port, { action: 'read' });
    stop();
    expect(load.mock.calls[1]![1].aborted).toBe(true);
    finish(saved);
    await vi.advanceTimersByTimeAsync(1);
    expect(port.postMessage).toHaveBeenCalledTimes(2);
    expect(port.postMessage).toHaveBeenLastCalledWith('companion.review.close.v1');
  });
});

it('sends only the approved Compass layout and rejects stale or unsolicited designs', async () => {
  vi.useFakeTimers();
  const preview = {
    record: 'b',
    visitId: id(2),
    frameId: id(4),
    revision: 1,
    version: 2,
    plan: {
      frameId: id(4),
      outlines: [
        [
          [0, 0],
          [4, 0],
          [4, 4],
          [0, 4],
        ],
      ],
      walls: [],
      openings: [[0, 0, 1, 0]],
    },
    doors: [{ opening: 0, hinge: 'start', side: 'left', travel: 90, width: 1, height: 2, source: 'plan' }],
    items: [
      {
        observedId: id(6),
        kind: 'chair',
        x: 1,
        z: 2,
        rotation: 0,
        width: 0.6,
        depth: 0.5,
        height: 1,
        open: false,
        projection: 0,
      },
    ],
  };
  for (const [consent, value] of [
    [true, preview],
    [false, preview],
    [true, { ...preview, note: 'private' }],
    [true, { ...preview, frameId: id(9) }],
    [true, { ...preview, plan: { ...preview.plan, frameId: undefined } }],
    [true, { ...preview, plan: { ...preview.plan, frameId: id(9) } }],
    [true, undefined],
  ] as const) {
    const b = open('compass', undefined, false, false, consent);
    b.load.mockResolvedValueOnce({ ...b.result, preview: value }).mockResolvedValueOnce({ closed: true });
    b.ready();
    await vi.advanceTimersByTimeAsync(1);
    const approved = consent && value === preview;
    expect(b.log).toHaveBeenLastCalledWith(approved ? 'active' : 'unavailable');
    if (approved) {
      expect(b.port.postMessage).toHaveBeenCalledWith({
        type: 'companion.review.open.v1',
        pair: b.result.pair,
        selection,
        preview,
      });
      expect(JSON.parse(b.load.mock.calls[0][2].body)).toMatchObject({ viewer: 'compass', preview: 'b' });
    }

    b.stop();
  }
});
