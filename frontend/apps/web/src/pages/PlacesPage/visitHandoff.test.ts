import { afterEach, describe, expect, it, vi } from 'vitest';

import { compareEvidence } from './comparisonEvidence';
import { localPair, openVisitReview } from './visitHandoff';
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
const open = () => {
  const popup = {} as Window;
  const launch = vi.spyOn(window, 'open').mockReturnValue(popup);
  const log = vi.fn();
  const load = vi.fn();
  const port = { postMessage: vi.fn(), close: vi.fn() } as unknown as MessagePort;
  const stop = openVisitReview('atlas', comparison, load, log, selection);
  function ready(source: Window = popup, from = origin) {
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
