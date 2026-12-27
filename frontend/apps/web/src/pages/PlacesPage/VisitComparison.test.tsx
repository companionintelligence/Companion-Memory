import { FetchJsonError, fetchJson } from '@ci/common';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { comparableRooms, verifyComparison, type Comparison } from './comparisonEvidence';
import { VisitInbox } from './SpatialVisits';
import { VisitComparison } from './VisitComparison';
import type { Visit } from './visitImport';

vi.mock('@ci/common', async (original) => ({
  ...(await original<typeof import('@ci/common')>()),
  fetchJson: vi.fn(),
  getApiBaseUrl: () => '',
}));

const id = (n: number) => n.toString(16).padStart(32, '0');
function object(n: number, label: string, x: number): Visit['objects'][number] {
  return {
    objectId: id(n),
    label,
    confirmed: true,
    positionM: [x, 0, 0],
    accuracyM: 0.02,
    evidenceId: null,
    earth: null,
  };
}

const before: Visit = {
  placeId: id(1),
  roomId: id(2),
  frameId: id(3),
  aligned: true,
  revision: 1,
  roomName: 'Studio',
  placeName: 'Home',
  observedAt: '2026-02-01T12:00:00Z',
  visitId: id(4),
  objects: [object(6, 'Drill', 0), object(7, 'Lamp', 0), object(8, 'Desk', 0), object(9, 'Box', 0)],
};
const after: Visit = {
  ...before,
  observedAt: '2026-02-02T12:00:00Z',
  visitId: id(5),
  objects: [
    object(6, 'Drill', 2),
    object(7, 'Lamp', 0.1),
    { ...object(8, 'Desk', 3), accuracyM: null },
    object(10, 'Bag', 0),
  ],
};
const pair: Comparison = {
  before,
  after,
  changes: [
    { objectId: id(6), label: 'Drill', status: 'moved', distanceM: 2 },
    { objectId: id(7), label: 'Lamp', status: 'within_error', distanceM: 0.1 },
    { objectId: id(8), label: 'Desk', status: 'unverified', distanceM: null },
    { objectId: id(9), label: 'Box', status: 'only_before', distanceM: null },
    { objectId: id(10), label: 'Bag', status: 'only_after', distanceM: null },
  ],
};
const latest = { ...after, observedAt: '2026-02-03T12:00:00Z', visitId: id(11) };
const others = [
  { ...before, roomId: id(12), visitId: id(13) },
  { ...after, roomId: id(12), visitId: id(14) },
];
const compare = () => fireEvent.click(screen.getByRole('button', { name: 'Compare visits' }));

describe('Visit comparison review', () => {
  it('checks account-scoped requests, refreshes and forgets evidence if access changes', async () => {
    const session = { version: 1, canRead: true, canWrite: true, accountId: 'owner' };
    const history = { visits: [after, before], nextCursor: null };
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce(session)
      .mockResolvedValueOnce(history)
      .mockResolvedValueOnce(pair)
      .mockResolvedValueOnce(session)
      .mockResolvedValueOnce(history)
      .mockRejectedValueOnce(new FetchJsonError(403, 'Forbidden'));
    render(<VisitInbox server="" bearer="test-session" />);
    await screen.findByRole('button', { name: 'Compare visits' });
    compare();
    await screen.findByText('Drill');
    expect(request).toHaveBeenLastCalledWith(
      '/api/v1/spatial/compare?before=' + before.visitId + '&after=' + after.visitId,
      expect.objectContaining({
        headers: { Authorization: 'Bearer test-session', 'X-Spatial-Account': 'owner' },
        cache: 'no-store',
        credentials: 'omit',
        skipApiKey: true,
        redirect: 'error',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh visits' }));
    await screen.findByRole('button', { name: 'Compare visits' });
    expect(request).toHaveBeenCalledTimes(5);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText('Drill')).not.toBeInTheDocument();
    compare();
    await screen.findByText(/Your access or saved visits changed/);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText(/Studio/)).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('explains a rejected import and prevents a stale withdrawal from looking successful', async () => {
    const conflict = new FetchJsonError(409, 'Conflict');
    vi.mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce({ version: 1, canRead: true, canWrite: true, accountId: 'owner' })
      .mockResolvedValueOnce({ visits: [before], nextCursor: null })
      .mockRejectedValueOnce(conflict)
      .mockRejectedValueOnce(conflict);
    render(<VisitInbox server="" bearer="test-session" />);
    const file = {
      size: 1024,
      text: async () => JSON.stringify({ schema: 'companion.visits.v1', visits: [before, after] }),
    };
    fireEvent.change(await screen.findByLabelText('Open a private visit file'), {
      target: { files: [file] },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Save both visits' }));
    await screen.findByText(/Memory did not save either visit/);
    expect(screen.getByText(/original room and capture times/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw visit' }));
    expect(screen.getByText(/cannot reimport it, even with a newer revision/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm withdrawal' }));
    await screen.findByText(/This visit has changed/);
    expect(screen.getByRole('button', { name: 'Refresh visits' })).toBeEnabled();
    expect(screen.getByText('Saved visits (1)')).toBeInTheDocument();
  });

  it('partitions identical labels by place and room and refuses two visits with the same timestamp', () => {
    expect(comparableRooms([before, { ...after, placeId: id(20) }])).toHaveLength(0);
    expect(comparableRooms([before, { ...before, visitId: id(21) }])).toHaveLength(0);
    expect(comparableRooms([before, after, ...others])).toHaveLength(2);
  });
  it('allows any chronological pair within a room and displays dated evidence for every outcome', async () => {
    const load = vi.fn().mockResolvedValue(pair);
    render(<VisitComparison visits={[latest, after, before, ...others]} load={load} />);
    const first = screen.getByRole('combobox', { name: 'Earlier visit' });
    const last = screen.getByRole('combobox', { name: 'Later visit' });
    expect(first).toHaveValue(after.visitId);
    expect(last).toHaveValue(latest.visitId);
    fireEvent.change(first, { target: { value: before.visitId } });
    expect(within(last).getAllByRole('option')).toHaveLength(2);
    fireEvent.change(last, { target: { value: after.visitId } });
    compare();
    expect(await screen.findByText('2.00 m')).toBeInTheDocument();
    expect(load).toHaveBeenCalledWith(
      'compare?before=' + before.visitId + '&after=' + after.visitId,
      expect.any(AbortSignal),
    );
    expect(screen.getByText('Drill')).toBeInTheDocument();
    expect(screen.getByText('Lamp')).toBeInTheDocument();
    expect(screen.getByText('Desk')).toBeInTheDocument();
    expect(screen.getByText('Box')).toBeInTheDocument();
    expect(screen.getByText('Bag')).toBeInTheDocument();
    expect(screen.getByText('Moved (1)')).toBeInTheDocument();
    expect(screen.getByText('No measurable movement (1)')).toBeInTheDocument();
    expect(screen.getByText('Unable to verify movement (1)')).toBeInTheDocument();
    expect(screen.getByText('Seen only in the earlier visit (1)')).toBeInTheDocument();
    expect(screen.getByText('Seen only in the later visit (1)')).toBeInTheDocument();
    expect(
      screen.getByText(new Date(before.observedAt).toLocaleString(), { selector: 'time' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(new Date(after.observedAt).toLocaleString(), { selector: 'time' }),
    ).toBeInTheDocument();
    const fragment = '#spatial?before=' + before.visitId + '&after=' + after.visitId;
    for (const [app, url] of [
      ['Avatar', 'https://avatar.ci.computer/?visits'],
      ['Compass', 'https://xr.ci.computer/'],
      ['Atlas', 'https://atlas.ci.computer/'],
    ]) {
      const link = screen.getByRole('link', { name: 'Open in ' + app });
      expect(link).toHaveAttribute('href', url + fragment);
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    }

    fireEvent.change(screen.getByRole('combobox', { name: 'Room' }), {
      target: { value: before.placeId + '/' + id(12) },
    });
    expect(screen.queryByText('Drill')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(first).toHaveValue(id(13));
    expect(last).toHaveValue(id(14));
  });
  it('cancels late results on a selection change or closing the account view', async () => {
    let reply: (answer: Comparison) => void = () => undefined;
    const load = vi.fn().mockImplementation(
      () =>
        new Promise<Comparison>((resolve) => {
          reply = resolve;
        }),
    );
    const view = render(<VisitComparison visits={[before, after, ...others]} load={load} />);
    compare();
    fireEvent.change(screen.getByRole('combobox', { name: 'Room' }), {
      target: { value: before.placeId + '/' + id(12) },
    });
    expect(load.mock.calls[0]![1].aborted).toBe(true);
    await act(async () => reply(pair));
    expect(screen.queryByText('Drill')).not.toBeInTheDocument();
    compare();
    view.unmount();
    expect(load.mock.calls[1]![1].aborted).toBe(true);
  });
  it('clears a previous comparison on withdrawal or a denied refresh', async () => {
    const load = vi.fn().mockResolvedValueOnce(pair).mockRejectedValueOnce(new Error('missing'));
    render(<VisitComparison visits={[before, after]} load={load} />);
    compare();
    await screen.findByText('Drill');
    compare();
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.queryByText('Drill')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
  it('rejects changed records, stray identity, missing objects and invalid measurements', () => {
    const moved = pair.changes[0]!;
    for (const invalid of [
      { ...pair, before: { ...before, revision: 2 } },
      { ...pair, after: { ...after, visitId: id(42) } },
      { ...pair, after: { ...after, frameId: id(43) } },
      { ...pair, changes: pair.changes.slice(1) },
      { ...pair, changes: [...pair.changes, moved] },
      { ...pair, changes: [{ ...moved, distanceM: 42 }, ...pair.changes.slice(1)] },
      { ...pair, changes: [{ ...moved, label: 'Other' }, ...pair.changes.slice(1)] },
      { ...pair, changes: [{ ...moved, status: 'within_error' }, ...pair.changes.slice(1)] },
      { ...pair, changes: [{ ...moved, link: 'https://outside.invalid/' }, ...pair.changes.slice(1)] },
    ]) {
      expect(() => verifyComparison(invalid, before, after)).toThrow();
    }
  });
});
