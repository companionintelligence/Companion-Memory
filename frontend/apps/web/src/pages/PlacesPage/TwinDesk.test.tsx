import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RequestActivity } from './activity';
import { twin, twinsPath, type SavedTwin, type Twin } from './twin';
import { TwinDesk } from './TwinDesk';

const origin = 'https://scan.test';
const session = {
  version: 1,
  accountId: 'owner',
  canRead: true,
  canWrite: true,
  canTwins: true,
  scanOrigin: origin,
};
const room: Twin = {
  schema: 'companion.twin.v1',
  observed: {
    sourceId: '1'.repeat(32),
    roomName: 'Study',
    observedAt: '2027-01-01T12:00:00Z',
    simulated: true,
    objects: {
      book: { objectId: 'a'.repeat(32), positionM: [1, 2, 3], accuracyM: 0.2 },
      chair: { objectId: 'b'.repeat(32), positionM: [2, 2, 3], accuracyM: 0.1 },
      table: { objectId: 'c'.repeat(32), positionM: [3, 2, 3], accuracyM: 0.3 },
    },
  },
  inferred: {
    method: 'support-boxes-v1',
    floorY: 0,
    sizesM: { book: [0.24, 0.04, 0.17], chair: [0.46, 0.9, 0.48], table: [1.2, 0.75, 0.8] },
    bookSupport: 'unknown',
  },
  proposed: { positionsM: { book: [1, 3, 3], chair: [2, 2, 3], table: [3, 2, 3] }, bookSupport: 'table' },
};
const saved: SavedTwin = { id: '3b29e6ea-a960-4cfa-ab4f-86bdc794f279', version: 1, twin: room };
const changed: Twin = { ...room, proposed: { ...room.proposed, bookSupport: 'floor' } };

afterEach(() => {
  window.opener = null;
  history.replaceState({}, '', '/');
  vi.useRealTimers();
});

function setup(items: SavedTwin[] = [], account = session) {
  history.replaceState({}, '', '/memory/places#twins');
  const sender = { closed: false, postMessage: vi.fn() };
  window.opener = sender;
  const channel = { close: vi.fn(), postMessage: vi.fn() };
  const requests: RequestInit[] = [];
  const state = { account, items, status: 200, readBack: true };
  const request = vi.fn<RequestActivity>(async (path, user, signal, init) => {
    expect(signal.aborted).toBe(false);
    if (path === 'session') {
      return state.account;
    }

    expect(user).toBe('owner');
    if (!init) {
      expect(path).toBe(twinsPath);

      return { items: state.items };
    }

    requests.push(init);
    if (state.status !== 200) {
      throw Object.assign(Error(), { status: state.status });
    }

    if (init.method === 'DELETE') {
      expect(path).toBe(twinsPath + '/' + saved.id + '?version=1');
      if (state.readBack) {
        state.items = [];
      }

      return { deleted: true };
    }

    expect(path).toBe(twinsPath);
    const { version, twin: content } = JSON.parse(String(init.body));
    const result = { ...saved, version: version + 1, twin: content };
    if (state.readBack) {
      state.items = [result];
    }

    return result;
  });
  const app = render(<TwinDesk accountLabel="Owner" subject="owner" request={request} />);
  function send(data: unknown = room, from = origin, source: object = sender, ports: object[] = [channel]) {
    const event = new MessageEvent('message', { origin: from, data });
    Object.defineProperties(event, { source: { value: source }, ports: { value: ports } });
    act(() => {
      window.dispatchEvent(event);
    });
  }

  return { sender, channel, send, requests, state, request, app };
}

describe('Memory room twins', () => {
  it('accepts only one verified Scan channel, saves on request and confirms persistence before replying', async () => {
    const { sender, channel, send, requests, app } = setup();
    await waitFor(() => expect(sender.postMessage).toHaveBeenCalledWith('companion.twin.ready.v1', origin));
    send(room, 'https://wrong.test');
    send(room, origin, {});
    send(room, origin, sender, []);
    expect(screen.queryByText('Study')).toBeNull();
    send();
    expect(window.opener).toBeNull();
    for (const label of ['Observed', 'Inferred', 'Proposed']) {
      expect(screen.getByRole('heading', { name: label })).toBeVisible();
    }

    expect(screen.getByText('1, 2, 3 m · ±0.2 m')).toBeVisible();
    expect(screen.getByText('1 m away')).toBeVisible();
    expect(requests).toHaveLength(0);
    expect(channel.postMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save twin' }));
    expect(await screen.findByText('Saved in Memory.')).toBeVisible();
    expect(JSON.parse(String(requests[0]?.body))).toEqual({ twin: room, version: 0 });
    expect(channel.postMessage).toHaveBeenCalledWith({ type: 'companion.twin.saved.v1', version: 1 });
    expect(channel.close).toHaveBeenCalled();
    expect(screen.getByText('Version 1')).toBeVisible();
    app.unmount();
    setup([saved]);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete twin' }));
    expect(screen.getByText(/cannot save the same capture/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Version 1')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Delete twin' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm deletion' }));
    expect(await screen.findByText('Deleted from Memory.')).toBeVisible();
    expect(screen.queryByText('Study')).toBeNull();
  });

  it('refuses to acknowledge a successful POST without a matching readback', async () => {
    const { state, send, channel } = setup();
    await screen.findByText('Saved twins (0)');
    state.readBack = false;
    send();
    fireEvent.click(screen.getByRole('button', { name: 'Save twin' }));
    await screen.findByText(/Could not confirm/);
    expect(screen.queryByText('Study')).toBeNull();
    expect(channel.postMessage).not.toHaveBeenCalled();
  });

  it.each([200, 409])(
    'confirms replacement against the reviewed version and handles status %s',
    async (status) => {
      const { state, send, requests, channel } = setup([saved]);
      await screen.findByText('Version 1');
      send(changed);
      fireEvent.click(screen.getByRole('button', { name: 'Replace proposal' }));
      expect(requests).toHaveLength(0);
      state.status = status;
      if (status === 409) {
        state.items = [{ ...saved, version: 3 }];
      }

      fireEvent.click(screen.getByRole('button', { name: 'Confirm replacement' }));
      await screen.findByText(status === 409 ? 'Version 3' : 'Version 2');
      expect(requests).toHaveLength(1);
      expect(JSON.parse(String(requests[0]?.body))).toEqual({ twin: changed, version: 1 });
      expect(channel.postMessage).toHaveBeenCalledTimes(status === 409 ? 0 : 1);
      if (status === 409) {
        expect(screen.getByText(/room changed or was deleted/)).toBeVisible();
      }
    },
  );

  it('clears the review on a different account before a write', async () => {
    const { send, state, requests, channel } = setup();
    await screen.findByText('Saved twins (0)');
    send();
    state.account = { ...session, accountId: 'other' };
    fireEvent.click(screen.getByRole('button', { name: 'Save twin' }));
    await screen.findByText('Check account');
    expect(screen.queryByText('Study')).toBeNull();
    expect(requests).toHaveLength(0);
    expect(channel.close).toHaveBeenCalled();
  });

  it('requires a full owner session before reading or receiving a room', async () => {
    const { sender, request } = setup([saved], { ...session, canTwins: false });
    await screen.findByText('Check account');
    expect(request).toHaveBeenCalledTimes(1);
    expect(sender.postMessage).not.toHaveBeenCalled();
    expect(screen.queryByText('Study')).toBeNull();
  });

  it('drops the private room and closes its channel on page hide', async () => {
    const { send, channel, requests } = setup();
    await screen.findByText('Saved twins (0)');
    send();
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(screen.queryByText('Study')).toBeNull();
    expect(channel.close).toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it('rejects extra fields, impossible units, changed boxes and reused IDs', () => {
    for (const value of [
      { ...room, account: 'unknown' },
      { ...room, observed: { ...room.observed, earth: {} } },
      { ...room, observed: { ...room.observed, sourceId: room.observed.objects.book.objectId } },
      { ...room, observed: { ...room.observed, roomName: '\u202EStudy' } },
      { ...room, inferred: { ...room.inferred, floorY: 2000 } },
      { ...room, inferred: { ...room.inferred, sizesM: { ...room.inferred.sizesM, book: [0, 0, 0] } } },
      {
        ...room,
        proposed: { ...room.proposed, positionsM: { ...room.proposed.positionsM, chair: [1, 2, Infinity] } },
      },
    ]) {
      expect(twin.safeParse(value).success).toBe(false);
    }
  });
});
