import { applianceWritesBlocked, FetchJsonError, fetchJson, requestConnectionRefresh } from '@ci/common';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { comparableRooms, compareEvidence, verifyComparison, type Comparison } from './comparisonEvidence';
import { RoomGuide } from './RoomGuide';
import SpatialVisits, { FileOnly, VisitInbox } from './SpatialVisits';
import { VisitComparison } from './VisitComparison';
import * as handoff from './visitHandoff';
import { headings, isUploadTime, visitDate, visitFile, toHeading, type Visit } from './visitImport';
import * as pending from './visitPending';
import { VisitWorkspace } from './VisitWorkspace';

const device = vi.hoisted(() => ({
  owner: 'a' as string | null,
  voices: vi.fn().mockResolvedValue([]),
  speak: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => [{ subject: null }] }));
vi.mock('@/hooks/useSessionAuth', () => ({ useSessionAuth: () => ({ ready: true, authToken: null }) }));
vi.mock('@ci/common/src/utils/speech', async (original) => ({
  ...(await original<typeof import('@ci/common/src/utils/speech')>()),
  listSpeechVoices: device.voices,
  speakText: device.speak,
  stopSpeaking: device.stop,
}));
vi.mock('@ci/common', async (original) => ({
  ...(await original<typeof import('@ci/common')>()),
  fetchJson: vi.fn(),
  applianceWritesBlocked: vi.fn(() => false),
  requestConnectionRefresh: vi.fn(),
  getApiBaseUrl: () => '',
  outboxOwnerStamp: () => device.owner,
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
const upload = (visit: Visit) => ({ ...visit, roomName: visit.roomName + ' · upload times' });
const uploaded = [upload(before), upload(after)] as const;
const uploadedFile = {
  size: 1024,
  text: async () => JSON.stringify({ schema: 'companion.visits.v1', visits: uploaded }),
};

describe('Visit comparison review', () => {
  it('treats only the exact room suffix as upload time metadata', () => {
    expect(isUploadTime(toHeading(uploaded[0]))).toBe(true);
    for (const roomName of [
      'Studio',
      'Studio · Upload times',
      'Studio · upload times annex',
      'Studio upload times',
    ]) {
      expect(isUploadTime({ ...before, roomName })).toBe(false);
    }
  });

  it('labels uploaded files and answers local questions without inferring a last sighting', async () => {
    const count = vi.mocked(fetchJson).mock.calls.length;
    render(<FileOnly />);
    fireEvent.change(screen.getByLabelText(/Preview a Scan file/), { target: { files: [uploadedFile] } });
    expect(await screen.findByText(/Upload times show when files arrived/)).toBeInTheDocument();
    expect(screen.getAllByText(/Uploaded /)).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Ask about an object' }));
    expect(screen.getByText(/Ring · record A. Dot · record B/)).toBeInTheDocument();
    expect(screen.queryByText('When was it last seen?')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Recorded object'), { target: { value: id(9) } });
    expect(screen.getByText(/Only record A includes this object/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Which records show it?' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use Surveyor' }));
    expect(
      screen.getByText(/Record A confirms the object.*last sighting.*unknown.*Uploaded /),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Recorded object'), { target: { value: id(10) } });
    expect(screen.getByText(/Record B confirms the object/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/earlier|later|last recorded|capture time/i);
    expect(vi.mocked(fetchJson).mock.calls.length).toBe(count);
  });

  it('keeps upload dates explicit across approval, save, picker and comparison', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce({ version: 1, canRead: true, canWrite: true, canAsk: true, accountId: 'owner' })
      .mockResolvedValueOnce({ visits: [], nextCursor: null })
      .mockResolvedValueOnce({ visits: uploaded.map(({ visitId, revision }) => ({ visitId, revision })) })
      .mockResolvedValueOnce(compareEvidence(...uploaded));
    render(<VisitInbox server="" bearer="test-session" />);
    fireEvent.change(await screen.findByLabelText('Open a private visit file'), {
      target: { files: [uploadedFile] },
    });
    await screen.findByText(/Confirm the room and file timestamps/);
    expect(screen.queryByText(/capture times/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save both visits' }));
    await screen.findByText(/Both visits saved/);
    expect(JSON.parse(String(request.mock.calls[2]![1]?.body))).toEqual({
      schema: 'companion.visits.v1',
      visits: uploaded,
    });
    expect(screen.getAllByText(/Uploaded .*observations/)).toHaveLength(2);
    expect(screen.getByRole('combobox', { name: 'Record A' })).toHaveTextContent('Uploaded');
    expect(screen.getByRole('combobox', { name: 'Record B' })).toHaveTextContent('Uploaded');
    compare();
    await screen.findByText('Seen only in record A (1)');
    expect(screen.getByText('Seen only in record B (1)')).toBeInTheDocument();
    expect(screen.getAllByText(/Uploaded /, { selector: 'time' })).toHaveLength(2);
    expect(screen.queryByLabelText('Ask Memory about these visits')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask about an object' })).toBeEnabled();
    expect(document.body.textContent).not.toMatch(/earlier|later|last recorded|capture time/i);
  });

  it('keeps a mixed pair neutral without relabeling the unmarked record', async () => {
    const load = vi.fn().mockResolvedValue(compareEvidence(before, uploaded[1]));
    render(<VisitComparison visits={[before, uploaded[1]]} load={load} canAsk />);
    compare();
    await screen.findByText('Drill');
    expect(
      screen.getByText(new Date(before.observedAt).toLocaleString(), { selector: 'time' }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/Uploaded /, { selector: 'time' })).toHaveLength(1);
    expect(screen.queryByLabelText('Ask Memory about these visits')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download both visits' })).toBeEnabled();
  });

  it.each([true, false, undefined])(
    'offers model questions only with explicit permission (canAsk=%s)',
    async (canAsk) => {
      const request = vi
        .mocked(fetchJson)
        .mockReset()
        .mockResolvedValueOnce({
          version: 1,
          canRead: true,
          canWrite: true,
          accountId: 'owner',
          ...(canAsk === undefined ? {} : { canAsk }),
        })
        .mockResolvedValueOnce({ visits: [before, after], nextCursor: null })
        .mockResolvedValueOnce(pair);
      render(<VisitInbox server="" bearer="test-session" />);
      await screen.findByRole('button', { name: 'Compare visits' });
      compare();
      await screen.findByText('Drill');
      expect(Boolean(screen.queryByLabelText('Ask Memory about these visits'))).toBe(canAsk === true);
      expect(screen.getByRole('button', { name: 'Ask about an object' })).toBeEnabled();
      expect(screen.getByRole('button', { name: 'Download both visits' })).toBeEnabled();
      expect(request).toHaveBeenCalledTimes(3);
    },
  );
  it('limits native profiles to local input and stops even a second utterance on profile change', async () => {
    const count = vi.mocked(fetchJson).mock.calls.length;
    const view = render(<SpatialVisits />);
    const file = {
      size: 500,
      text: async () => JSON.stringify({ schema: 'companion.visits.v1', visits: [before, after] }),
    };
    fireEvent.change(screen.getByLabelText(/Preview a Scan file/), { target: { files: [file] } });
    device.voices.mockResolvedValueOnce([
      { id: 'online', offline: false, language: 'en-US' },
      { id: 'offline', offline: true, language: 'en-US' },
    ]);
    let resolveFirst!: (value: boolean) => void;
    device.speak
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about an object' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Read on this device' }));
    expect(device.speak).toHaveBeenCalledWith(
      expect.stringContaining('Drill'),
      expect.objectContaining({ voiceId: 'offline', requireOfflineVoice: true }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Stop speaking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Read on this device' }));
    await act(async () => resolveFirst(true));
    expect(screen.getByRole('button', { name: 'Stop speaking' })).toBeInTheDocument();
    device.owner = 'b';
    view.rerender(<SpatialVisits />);
    expect(device.stop).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/2.00 m apart/)).not.toBeInTheDocument();
    device.owner = null;
    view.rerender(<SpatialVisits />);
    expect(screen.queryByLabelText(/Preview a Scan file/)).not.toBeInTheDocument();
    expect(vi.mocked(fetchJson).mock.calls.length).toBe(count);
    device.owner = 'a';
  });
  it.each([false, true])(
    'asks for headings across all pages with timed summaries %s',
    async (timedSummaries) => {
      const compact = {
        timedSummaries,
        version: 1,
        canRead: true,
        canWrite: true,
        canSummarize: true,
        accountId: 'owner',
      };
      const request = vi
        .mocked(fetchJson)
        .mockReset()
        .mockResolvedValueOnce(compact)
        .mockResolvedValueOnce({ visits: [toHeading(after)], nextCursor: 'a:b' })
        .mockResolvedValueOnce({ visits: [toHeading(before)], nextCursor: null })
        .mockResolvedValueOnce(pair);
      render(<VisitInbox server="" bearer="test-session" />);
      fireEvent.click(await screen.findByRole('button', { name: 'More visits' }));
      await screen.findByRole('button', { name: 'Compare visits' });
      expect(request.mock.calls.map((c) => c[0])).toEqual([
        '/api/v1/spatial/session',
        '/api/v1/spatial/visits?summary=' + (timedSummaries ? '2' : '1'),
        '/api/v1/spatial/visits?summary=' + (timedSummaries ? '2' : '1') + '&cursor=a%3Ab',
      ]);
      expect(screen.queryByText('Drill')).not.toBeInTheDocument();
      compare();
      await screen.findByText('Drill');
      expect(request).toHaveBeenCalledTimes(4);
      expect(() => headings({ visits: [before], nextCursor: null }, true)).toThrow();
      expect(headings({ visits: [before], nextCursor: null }, false).visits).toEqual([toHeading(before)]);
      expect(() =>
        verifyComparison(pair, { ...toHeading(before), objectCount: 0 }, toHeading(after)),
      ).toThrow();
    },
  );
  it('prevents a late popup from replacing the file under review', async () => {
    const oldHash = location.hash;
    const opener = { postMessage: vi.fn() };
    const port = { close: vi.fn() };
    vi.stubGlobal('opener', opener);
    location.hash = '#receive-visits?from=https%3A%2F%2Fscan.example';
    try {
      vi.mocked(fetchJson)
        .mockReset()
        .mockResolvedValueOnce({ version: 1, canRead: true, canWrite: true, accountId: 'owner' })
        .mockResolvedValueOnce({ visits: [], nextCursor: null });
      render(<VisitInbox server="" bearer="test-session" />);
      const data = { schema: 'companion.visits.v1', visits: [before, after] };
      fireEvent.change(await screen.findByLabelText('Open a private visit file'), {
        target: { files: [{ size: 100, text: async () => JSON.stringify(data) }] },
      });
      await screen.findByText('Review from local file');
      const event = Object.assign(new Event('message'), {
        data,
        source: opener,
        ports: [port],
        origin: 'https://scan.example',
      });
      fireEvent(window, event);
      expect(port.close).toHaveBeenCalledOnce();
      expect(screen.getByText('Review from local file')).toBeInTheDocument();
    } finally {
      location.hash = oldHash;
      vi.unstubAllGlobals();
    }
  });
  it('derives offline results from both sightings and drops motion for an unrelated frame', () => {
    expect(compareEvidence(before, after)).toEqual(pair);
    const changed = compareEvidence(before, { ...after, frameId: id(55) });
    expect(changed.changes[0]).toMatchObject({ status: 'unverified', distanceM: null });
    expect(() => compareEvidence(before, { ...after, roomId: id(77) })).toThrow();
    expect(() => compareEvidence(after, before)).toThrow();
  });
  it('compares a device file without sending it and clears evidence when closed', async () => {
    const count = vi.mocked(fetchJson).mock.calls.length;
    render(<FileOnly />);
    const file = {
      size: 500,
      text: async () => JSON.stringify({ schema: 'companion.visits.v1', visits: [before, after] }),
    };
    fireEvent.change(screen.getByLabelText(/Preview a Scan file/), { target: { files: [file] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about an object' }));
    expect(screen.getByText(/2.00 m apart/)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Top view/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Recorded object'), { target: { value: id(9) } });
    expect(screen.getByText(/may have missed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'When was it last seen?' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use Surveyor' }));
    expect(screen.getByText(/Box .*current position is unknown.*Compared/)).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save both visits' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear file' }));
    expect(screen.queryByText(/current position is unknown/)).not.toBeInTheDocument();
    expect(vi.mocked(fetchJson).mock.calls.length).toBe(count);
  });
  it('keeps a visual reference out of both records and releases it on selection change', () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      const initial = JSON.stringify(pair);
      render(<RoomGuide comparison={pair} />);
      fireEvent.click(screen.getByRole('button', { name: 'Ask about an object' }));
      const input = screen.getByLabelText(/Check against a photo/);
      fireEvent.change(input, { target: { files: [new File(['x'], 'a.svg', { type: 'image/svg+xml' })] } });
      expect(create).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { files: [new File(['x'], 'a.jpg', { type: 'image/jpeg' })] } });
      expect(screen.getByRole('img', { name: /Local reference/ })).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Recorded object'), { target: { value: id(7) } });
      expect(revoke).toHaveBeenCalledWith('blob:preview');
      expect(screen.queryByRole('img', { name: /Local reference/ })).not.toBeInTheDocument();
      expect(JSON.stringify(pair)).toBe(initial);
    } finally {
      create.mockRestore();
      revoke.mockRestore();
    }
  });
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
        credentials: 'same-origin',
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

  it('rechecks the signed-in account and exports only the two reviewed records to a private file', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce({ version: 1, canRead: true, canWrite: true, accountId: 'owner' })
      .mockResolvedValueOnce({ visits: [after, before, ...others], nextCursor: null })
      .mockResolvedValueOnce(pair)
      .mockResolvedValueOnce(pair);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pair');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      render(<VisitInbox server="" bearer="test-session" />);
      await screen.findByRole('button', { name: 'Compare visits' });
      expect(screen.queryByRole('button', { name: 'Download both visits' })).not.toBeInTheDocument();
      compare();
      const download = await screen.findByRole('button', { name: 'Download both visits' });
      expect(screen.getByText(/saved GPS coordinates/)).toBeInTheDocument();
      expect(create).not.toHaveBeenCalled();
      fireEvent.click(download);
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect(request).toHaveBeenCalledTimes(4);
      expect(request.mock.calls[3]![0]).toBe(request.mock.calls[2]![0]);
      for (const [, options] of request.mock.calls) {
        expect(options).toMatchObject({ credentials: 'same-origin', redirect: 'error', skipApiKey: true });
      }

      expect(request.mock.calls[3]![1]?.headers).toEqual({
        Authorization: 'Bearer test-session',
        'X-Spatial-Account': 'owner',
      });
      const file = create.mock.calls[0]![0] as Blob;
      expect(file.type).toBe('application/json');
      expect(JSON.parse(await file.text())).toEqual({
        schema: 'companion.visits.v1',
        visits: [before, after],
      });
      expect(click.mock.contexts[0]).toMatchObject({ download: 'companion-visits.json', href: 'blob:pair' });
      await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:pair'), { timeout: 2500 });
    } finally {
      create.mockRestore();
      revoke.mockRestore();
      click.mockRestore();
    }
  });

  it('blocks a changed revision, hidden location edit or withdrawal between review and download', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unexpected');
    const altered = {
      ...before,
      objects: before.objects.map((item) => ({
        ...item,
        earth: { lat: 1, lng: 2, approximate: true, accuracyM: null },
      })),
    };
    try {
      const load = vi.fn();
      render(<VisitComparison visits={[before, after]} load={load} />);
      for (const reply of [
        { ...pair, before: { ...before, revision: 2 } },
        { ...pair, before: altered },
        new FetchJsonError(404, 'Withdrawn'),
      ]) {
        load.mockResolvedValueOnce(pair);
        if (reply instanceof Error) {
          load.mockRejectedValueOnce(reply);
        } else {
          load.mockResolvedValueOnce(reply);
        }

        compare();
        fireEvent.click(await screen.findByRole('button', { name: 'Download both visits' }));
        await screen.findByRole('alert');
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
        expect(screen.queryByText('Drill')).not.toBeInTheDocument();
        expect(create).not.toHaveBeenCalled();
      }
    } finally {
      create.mockRestore();
    }
  });

  it('cancels a pending download when the account view closes', async () => {
    let reply!: (answer: Comparison) => void;
    const load = vi
      .fn()
      .mockResolvedValueOnce(pair)
      .mockImplementationOnce(
        () =>
          new Promise<Comparison>((resolve) => {
            reply = resolve;
          }),
      );
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unexpected');
    try {
      const view = render(<VisitComparison visits={[before, after]} load={load} />);
      compare();
      fireEvent.click(await screen.findByRole('button', { name: 'Download both visits' }));
      expect(screen.getByRole('button', { name: 'Checking visits…' })).toBeDisabled();
      view.unmount();
      expect(load.mock.calls[1]![1].aborted).toBe(true);
      await act(async () => reply(pair));
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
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
    expect(screen.queryByRole('link', { name: /Avatar|Scan editor/ })).toBeNull();
    const fragment = '#spatial?before=' + before.visitId + '&after=' + after.visitId;
    for (const [app, url] of [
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

describe('foreground synchronization', () => {
  const auth = {
    version: 1,
    accountId: 'owner',
    canRead: true,
    canWrite: true,
    canAsk: true,
    canSummarize: true,
  };
  const visits = [after, before].map(toHeading);
  const list = { visits, nextCursor: null };
  it('binds the optional Compass preview to the selected visit and resets consent on switch', () => {
    render(<VisitWorkspace comparison={pair} load={vi.fn()} canDialogue />);
    fireEvent.click(screen.getByRole('button', { name: 'Open visit workspace' }));
    const consent = () =>
      screen.getByRole('checkbox', { name: 'Show this visit’s What if layout in Compass' });
    expect(consent()).not.toBeChecked();
    fireEvent.click(consent());
    expect(consent()).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^Visit B/ }));
    expect(consent()).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /^Visit A/ }));
    expect(consent()).not.toBeChecked();
  });

  it('requires fresh opt-in before sharing a conversation with any guide', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce({ ...auth, canDialogue: true })
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(pair);
    const launch = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    render(<VisitInbox server="" bearer="one" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open visit workspace' }));
    const share = screen.getByRole('checkbox', { name: 'Save conversations with my guides in Memory' });
    expect(share).not.toBeChecked();
    expect(screen.queryByLabelText('Start with')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open Scan editor' })).toBeEnabled();
    fireEvent.click(share);
    const room = screen.getByRole('checkbox', { name: 'Save 3D rooms and guide placement in Memory' });
    const design = screen.getByRole('checkbox', { name: 'Save What if layouts in Memory' });
    expect(design).not.toBeChecked();
    fireEvent.click(design);
    expect(room).not.toBeChecked();
    fireEvent.click(room);
    fireEvent.click(share);
    expect(room).not.toBeInTheDocument();
    expect(design).not.toBeInTheDocument();
    fireEvent.click(share);
    expect(
      screen.getByRole('checkbox', { name: 'Save 3D rooms and guide placement in Memory' }),
    ).not.toBeChecked();
    const newDesign = screen.getByRole('checkbox', { name: 'Save What if layouts in Memory' });
    expect(newDesign).not.toBeChecked();
    fireEvent.click(newDesign);
    const selects = screen.getByRole('combobox', { name: 'Start with' });
    for (const name of ['Oscar', 'June', 'Iris']) {
      fireEvent.change(selects, { target: { value: name.toLowerCase() } });
      expect(screen.getByRole('button', { name: 'Open Scan editor with ' + name })).toBeVisible();
    }

    expect(launch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open Scan editor with Iris' }));
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      'https://scan.ci.computer/editor?voiceReview=1&designReview=1#spatial-review?from=' +
        encodeURIComponent(location.origin),
      '_blank',
    );
    expect(screen.getByText('Confirm this Memory site in the Scan editor to continue.')).toBeVisible();
    expect(share).toBeDisabled();
    expect(newDesign).toBeDisabled();
    expect(request).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole('button', { name: 'End access' }));
    expect(share).not.toBeChecked();
    expect(newDesign).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Scan editor' }));
    expect(launch).toHaveBeenLastCalledWith(
      'https://scan.ci.computer/editor#spatial-review?from=' + encodeURIComponent(location.origin),
      '_blank',
    );
    expect(request).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole('button', { name: 'End access' }));
    launch.mockRestore();
  });
  it('rechecks a stale offline verdict only for review reads and revocation, keeping writes guarded', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce({ ...auth, canDialogue: true })
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(pair);
    const open = vi.spyOn(handoff, 'openVisitReview').mockReturnValue(() => {});
    try {
      render(<VisitInbox server="" bearer="one" />);
      fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Open visit workspace' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Save conversations with my guides in Memory' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open Scan editor with Oscar' }));
      const load = open.mock.calls[0]![2];
      vi.mocked(applianceWritesBlocked).mockReturnValue(true);
      vi.mocked(requestConnectionRefresh).mockClear();
      const safe = [
        'review/check',
        'dialogue/read',
        'dialogue/room-read',
        'dialogue/design-read',
        'review/close',
      ];
      for (const path of [
        ...safe,
        'dialogue/room-save',
        'dialogue/design-save',
        'review',
        'dialogue/append',
        'dialogue/plans',
        'dialogue/clear',
      ]) {
        request.mockResolvedValueOnce({});
        await load(path, new AbortController().signal, { method: 'POST', body: '{}' });
        expect(request).toHaveBeenLastCalledWith(
          '/api/v1/spatial/' + path,
          expect.objectContaining({
            allowOffline: safe.includes(path),
            headers: expect.objectContaining({ 'X-Spatial-Account': 'owner', Authorization: 'Bearer one' }),
          }),
        );
      }

      expect(requestConnectionRefresh).toHaveBeenCalledTimes(safe.length);
    } finally {
      vi.mocked(applianceWritesBlocked).mockReturnValue(false);
      open.mockRestore();
    }
  });

  it('refreshes arrivals and withdrawals without disturbing a still valid selection', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce(auth)
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(pair);
    render(<VisitInbox server="" bearer="one" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open visit workspace' }));
    fireEvent.change(screen.getByLabelText('Landmark'), { target: { value: id(8) } });
    request.mockResolvedValueOnce({ visits: [toHeading(latest), ...visits], nextCursor: null });
    fireEvent(window, new Event('online'));
    await screen.findByText('Saved visits (3)');
    expect(screen.getByLabelText('Landmark')).toHaveValue(id(8));
    request.mockResolvedValueOnce({ visits: [toHeading(latest), toHeading(after)], nextCursor: null });
    fireEvent(window, new Event('focus'));
    await screen.findByText('Saved visits (2)');
    expect(screen.queryByLabelText('Landmark')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Visit permissions' })).toBeNull();
  });
  it('replays an acknowledged-by-user pair after a lost reply with the original account pin', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce(auth)
      .mockResolvedValueOnce({ visits: [], nextCursor: null })
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({ visits: uploaded.map(({ visitId, revision }) => ({ visitId, revision })) });
    render(<VisitInbox server="" bearer="one" />);
    fireEvent.change(await screen.findByLabelText('Open a private visit file'), {
      target: { files: [uploadedFile] },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Save both visits' }));
    await screen.findByText(/Save pending/);
    fireEvent(window, new Event('online'));
    await screen.findByText(/Both visits saved/);
    const writes = request.mock.calls.filter((c) => String(c[0]).endsWith('/pair'));
    expect(writes).toHaveLength(2);
    expect(writes[0]![1]?.body).toEqual(writes[1]![1]?.body);
    expect(writes[1]![1]?.headers).toMatchObject({
      'X-Spatial-Account': 'owner',
      Authorization: 'Bearer one',
    });
  });
  it('only stores the explicitly opted-in review, then confirms the same request after a fresh session check', async () => {
    const file = visitFile.parse(JSON.parse(await uploadedFile.text()));
    const store = {
      read: vi.fn().mockResolvedValue(null),
      stage: vi.fn().mockResolvedValue('pending-ticket'),
      clear: vi.fn().mockResolvedValue(true),
    };
    const stub = vi.spyOn(pending, 'pendingVisitSlot').mockReturnValue(store);
    try {
      const request = vi
        .mocked(fetchJson)
        .mockReset()
        .mockResolvedValueOnce(auth)
        .mockResolvedValueOnce({ visits: [], nextCursor: null })
        .mockRejectedValueOnce(new TypeError('offline'))
        .mockResolvedValueOnce(auth)
        .mockResolvedValueOnce({ visits: uploaded.map(({ visitId, revision }) => ({ visitId, revision })) })
        .mockResolvedValueOnce(list);
      const app = render(<VisitInbox server="" bearer="original" />);
      fireEvent.change(await screen.findByLabelText('Open a private visit file'), {
        target: { files: [uploadedFile] },
      });
      const resume = await screen.findByRole('checkbox', { name: /Resume after reopening/ });
      expect(resume).not.toBeChecked();
      fireEvent.click(resume);
      expect(store.stage).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Save both visits' }));
      await screen.findByText(/Save pending/);
      expect(store.stage).toHaveBeenCalledWith(file);
      expect(store.clear).not.toHaveBeenCalled();
      app.unmount();
      store.read.mockResolvedValueOnce({ ticket: 'pending-ticket', pair: file });
      render(<VisitInbox server="" bearer="refreshed" />);
      await screen.findByText(/pending save was confirmed/);
      expect(stub).toHaveBeenLastCalledWith('', 'owner', 'refreshed');
      expect(store.clear).toHaveBeenCalledWith('pending-ticket');
      const writes = request.mock.calls.filter(([url]) => String(url).endsWith('/pair'));
      expect(writes).toHaveLength(2);
      expect(writes[0]![1]?.body).toEqual(writes[1]![1]?.body);
      expect(writes[1]![1]?.headers).toMatchObject({
        'X-Spatial-Account': 'owner',
        Authorization: 'Bearer refreshed',
      });
    } finally {
      stub.mockRestore();
    }
  });

  it('keeps a recovered pair hidden on transient failures and allows discarding the pending save', async () => {
    const store = {
      read: vi
        .fn()
        .mockResolvedValueOnce({ ticket: 'pending-ticket', pair: JSON.parse(await uploadedFile.text()) })
        .mockResolvedValue(null),
      stage: vi.fn(),
      clear: vi.fn().mockResolvedValue(true),
    };
    const stub = vi.spyOn(pending, 'pendingVisitSlot').mockReturnValue(store);
    try {
      const request = vi
        .mocked(fetchJson)
        .mockReset()
        .mockResolvedValueOnce(auth)
        .mockRejectedValueOnce(new TypeError('offline'))
        .mockResolvedValueOnce(auth)
        .mockResolvedValueOnce({ visits: [], nextCursor: null });
      render(<VisitInbox server="" bearer="refreshed" />);
      await screen.findByText(/Save pending/);
      expect(screen.queryByText(/Studio/)).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: 'Discard pending save' }));
      await screen.findByText('Saved visits (0)');
      expect(store.clear).toHaveBeenCalledWith('pending-ticket');
      expect(request.mock.calls.filter(([url]) => String(url).endsWith('/pair'))).toHaveLength(1);
    } finally {
      stub.mockRestore();
    }
  });
  const sessionToken = (n: number, login = 1) =>
    'eyJhbGciOiJIUzI1NiJ9.' +
    btoa(
      JSON.stringify({ sub: 'owner', sid: '01921234-1111-7345-8c09-97f13456abc' + login, rev: n }),
    ).replace(/=+$/, '') +
    '.' +
    'sig'.repeat(16);

  it('keeps selected evidence over verified token rotation, pins the fresh token and clears on a new session', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce(auth)
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(pair)
      .mockResolvedValueOnce(auth)
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(auth)
      .mockResolvedValueOnce(list);
    const app = render(<VisitInbox server="" bearer={sessionToken(1)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open visit workspace' }));
    expect(screen.queryByRole('checkbox', { name: /Save conversations/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Landmark'), { target: { value: id(8) } });
    await act(async () => app.rerender(<VisitInbox server="" bearer={sessionToken(2)} />));
    expect(request).toHaveBeenCalledTimes(4);
    expect(String(request.mock.lastCall?.[0])).toContain('/session');
    expect(request.mock.lastCall?.[1]?.headers).toMatchObject({ Authorization: 'Bearer ' + sessionToken(2) });
    expect(screen.getByLabelText('Landmark')).toHaveValue(id(8));
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(5));
    expect(request.mock.lastCall?.[1]?.headers).toMatchObject({
      'X-Spatial-Account': 'owner',
      Authorization: 'Bearer ' + sessionToken(2),
    });
    app.rerender(<VisitInbox server="" bearer={sessionToken(3, 2)} />);
    expect(screen.queryByLabelText('Landmark')).toBeNull();
    await screen.findByText('Saved visits (2)');
    expect(screen.queryByRole('region', { name: 'Visit permissions' })).toBeNull();
  });
  it('ends the review when the refreshed session has lost owner access', async () => {
    vi.mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce(auth)
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(pair)
      .mockResolvedValueOnce({ ...auth, canAsk: false });
    const app = render(<VisitInbox server="" bearer={sessionToken(1)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open visit workspace' }));
    app.rerender(<VisitInbox server="" bearer={sessionToken(2)} />);
    await screen.findByText(/Unable to verify this session/);
    expect(screen.queryByLabelText('Landmark')).toBeNull();
    expect(screen.queryByText(/Studio/)).toBeNull();
  });
  it('stops sharing immediately if the refreshed login no longer permits guide conversations', async () => {
    vi.mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce({ ...auth, canDialogue: true })
      .mockResolvedValueOnce(list)
      .mockResolvedValueOnce(pair)
      .mockResolvedValueOnce(auth);
    const app = render(<VisitInbox server="" bearer={sessionToken(1)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare visits' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open visit workspace' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Save conversations/ }));
    app.rerender(<VisitInbox server="" bearer={sessionToken(2)} />);
    await screen.findByText(/Unable to verify this session/);
    expect(screen.queryByRole('region', { name: 'Visit permissions' })).toBeNull();
  });
  it('never replays a pending pair in a second login', async () => {
    const request = vi
      .mocked(fetchJson)
      .mockReset()
      .mockResolvedValueOnce(auth)
      .mockResolvedValueOnce({ visits: [], nextCursor: null })
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({ ...auth, accountId: 'different' })
      .mockResolvedValue({ visits: [], nextCursor: null });
    const app = render(<VisitInbox server="" bearer="one" />);
    fireEvent.change(await screen.findByLabelText('Open a private visit file'), {
      target: { files: [uploadedFile] },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Save both visits' }));
    await screen.findByText(/Save pending/);
    app.rerender(<VisitInbox server="" bearer="two" />);
    await screen.findByText('Saved visits (0)');
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(6));
    expect(request.mock.calls.filter((c) => String(c[0]).endsWith('/pair'))).toHaveLength(1);
    expect(screen.queryByText(/Studio/)).toBeNull();
  });
});

it('keeps the correct visit pressed and selected gap visible after automatically fitting B', () => {
  const coords: [number, number, number][] = [
    [0, 0, 0],
    [2, 0, 0],
    [0, 0, 3],
    [0, 2, 0],
    [1, 1, 1],
    [2, 2, 3],
  ];
  const a: Visit = {
    ...before,
    aligned: false,
    frameId: null,
    objects: coords.map((positionM, i) => ({ ...object(20 + i, 'Fixture ' + i, 0), positionM })),
  };
  const b: Visit = {
    ...after,
    aligned: false,
    frameId: null,
    objects: coords.map(([x, y, z], i) => ({
      ...object(20 + i, 'Fixture ' + i, 0),
      positionM: [3 - z, 8 + x + (i === 4 ? 0.54 : 0), 7 - y],
    })),
  };
  const comparison = compareEvidence(a, b);
  const original = JSON.stringify(comparison);
  render(<VisitWorkspace comparison={comparison} load={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Open visit workspace' }));
  fireEvent.click(screen.getByRole('button', { name: /54 cm/ }));
  expect(screen.getByLabelText('Landmark')).toHaveValue(id(24));
  const other = screen.getByRole('button', { name: /^Visit B/ });
  fireEvent.click(other);
  expect(other).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: /^Visit A/ })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByText(/Fixture 4 · X . Y . Z 1.54 m/)).toBeVisible();
  expect(JSON.stringify(comparison)).toBe(original);
});

it('shows source and receipt separately and rejects conflicting time provenance', () => {
  const item = toHeading(upload(before));
  const timing = {
    basis: 'upload',
    capturedAt: null,
    uploadedAt: item.observedAt,
    receivedAt: '2026-04-05T00:00:00.000Z',
  };
  const page = (fields: object) => ({
    visits: [{ ...item, timing: { ...timing, ...fields } }],
    nextCursor: null,
  });
  const [loaded] = headings(page({}), true).visits;
  expect(visitDate(loaded!)).toMatch(/Uploaded .*Received by Memory/);
  expect(() => headings(page({ basis: 'capture' }), true)).toThrow();
  expect(() => headings(page({ capturedAt: item.observedAt }), true)).toThrow();
  expect(() => headings(page({ uploadedAt: timing.receivedAt }), true)).toThrow();
});
