import { StrictMode } from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import LanternQuayPage from './LanternQuayPage';

const auth = vi.hoisted(() => ({
  subject: 'account',
  authToken: 'session-jwt',
  authenticated: true,
  expired: false,
}));
const profile = vi.hoisted(() => ({ id: '', email: 'resident@example.test' }));

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => [auth] }));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: profile }) }));

const peer = { postMessage: vi.fn(), closed: false };
const homes = 'https://homes.ci.computer';
const approval = '/api/lantern-quay/approve';
const revoke = '/api/lantern-quay/revoke';
const grant = { token: 'q'.repeat(43), expiresAt: Date.now() + 40000 };
const request = vi.fn<typeof fetch>();
const allow = () => screen.getByRole('button', { name: 'Allow Lantern Quay' });

function channel() {
  return { postMessage: vi.fn(), close: vi.fn(), onmessage: null } as unknown as MessagePort;
}

function receive(ports: MessagePort[], origin = homes, source = peer, data = 'ci.quay.connect.v1') {
  act(() => {
    const event = new Event('message');
    window.dispatchEvent(Object.assign(event, { source, origin, data, ports }));
  });
}

async function connect() {
  const view = render(<LanternQuayPage />);
  await Promise.resolve();
  const port = channel();
  receive([port]);

  return { ...view, port };
}

function acknowledge(port: MessagePort, data = 'ci.quay.received.v1') {
  act(() => port.onmessage?.(new MessageEvent('message', { data })));
}

beforeEach(() => {
  peer.closed = false;
  auth.expired = false;
  auth.subject = 'account';
  profile.id = btoa('user:' + auth.subject);
  auth.authToken = 'session-jwt';
  request.mockReset();
  request.mockImplementation(async () => Response.json(grant));
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('opener', peer);
  vi.spyOn(window, 'close').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('opens the village safely from a direct visit without requesting access', () => {
  vi.stubGlobal('opener', null);
  render(<LanternQuayPage />);
  const link = screen.getByRole('link', { name: 'Open Lantern Quay' });
  expect(link).toHaveAttribute('href', homes + '/tour?harbour=village');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect(screen.queryByText(profile.email)).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('binds one port from the live Homes opener, then waits for a human decision', async () => {
  render(
    <StrictMode>
      <LanternQuayPage />
    </StrictMode>,
  );
  await Promise.resolve();
  expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith('ci.quay.ready.v1', homes);
  const untrusted = channel();
  receive([untrusted], homes + '.example');
  receive([untrusted], homes, { ...peer });
  receive([untrusted], homes, peer, 'ci.quay.connect.v2');
  receive([untrusted, channel()]);
  receive([]);
  expect(screen.queryByRole('button')).toBeNull();
  const port = channel();
  receive([port]);
  receive([untrusted]);
  expect(screen.getByText(profile.email)).toBeVisible();
  expect(allow()).toBeEnabled();
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ci.quay.cancel.v1' });
  expect(untrusted.postMessage).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('sends a game grant only over the bound port, never the Memory session or account', async () => {
  const { port, unmount } = await connect();
  acknowledge(port);
  fireEvent.click(allow());
  expect(allow()).toBeDisabled();
  fireEvent.click(allow());
  await waitFor(() =>
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'ci.quay.granted.v1',
      ...grant,
    }),
  );
  expect(request).toHaveBeenCalledExactlyOnceWith(
    approval,
    expect.objectContaining({
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: 'Bearer session-jwt', 'X-Spatial-Account': 'account' },
    }),
  );
  expect(peer.postMessage).toHaveBeenCalledExactlyOnceWith('ci.quay.ready.v1', homes);
  acknowledge(port, 'other');
  expect(window.close).not.toHaveBeenCalled();
  acknowledge(port);
  expect(window.close).toHaveBeenCalledTimes(1);
  expect(port.close).toHaveBeenCalledTimes(1);
  unmount();
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['account', btoa('person:account'), btoa('user:account:other')])(
  'rejects a raw or incorrectly typed profile ID %s',
  async (id) => {
    profile.id = id;
    render(<LanternQuayPage />);
    await Promise.resolve();
    expect(peer.postMessage).not.toHaveBeenCalled();
    expect(screen.queryByText(profile.email)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  },
);

it('rejects an unverified profile and an expired session', async () => {
  profile.id = btoa('user:other');
  const view = render(<LanternQuayPage />);
  await Promise.resolve();
  expect(peer.postMessage).not.toHaveBeenCalled();
  profile.id = btoa('user:' + auth.subject);
  auth.expired = true;
  view.rerender(<LanternQuayPage />);
  await Promise.resolve();
  expect(peer.postMessage).not.toHaveBeenCalled();
});

it('ignores a connection after the handshake deadline without showing the account', async () => {
  vi.useFakeTimers();
  render(<LanternQuayPage />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(12001);
  });
  receive([channel()]);
  expect(screen.getByRole('link')).toBeVisible();
  expect(screen.queryByText(profile.email)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('never grants after the opener closes', async () => {
  const { port } = await connect();
  peer.closed = true;
  fireEvent.click(allow());
  expect(request).not.toHaveBeenCalled();
  expect(port.close).toHaveBeenCalled();
});

it('refuses to forward malformed replies and can retry a transient outage', async () => {
  request
    .mockResolvedValueOnce(Response.json({ token: auth.authToken, expiresAt: grant.expiresAt }))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }));
  const { port } = await connect();
  for (let attempt = 0; attempt < 2; attempt++) {
    fireEvent.click(allow());
    await waitFor(() => expect(allow()).toBeEnabled());
    expect(port.postMessage).not.toHaveBeenCalled();
  }

  fireEvent.click(allow());
  await waitFor(() =>
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'ci.quay.granted.v1', ...grant }),
  );
  acknowledge(port);
});

it.each([-1, 9 * 3600000])('revokes a grant with an invalid lifetime of %d ms', async (duration) => {
  request.mockResolvedValueOnce(Response.json({ ...grant, expiresAt: Date.now() + duration }));
  const { port } = await connect();
  fireEvent.click(allow());
  await screen.findByRole('link');
  expect(request).toHaveBeenLastCalledWith(revoke, expect.anything());
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ci.quay.cancel.v1' });
});

it.each([401, 403])('requires reconnect on a %s without rendering server error details', async (status) => {
  request.mockResolvedValueOnce(Response.json({ message: 'sensitive' }, { status }));
  const { port } = await connect();
  fireEvent.click(allow());
  await screen.findByText(/session changed/);
  expect(screen.queryByText(/sensitive/)).toBeNull();
  expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ci.quay.cancel.v1' });
  expect(screen.queryByRole('button')).toBeNull();
});

it.each(['sign out', 'switch account', 'cancel', 'leave page'])(
  'revokes a grant issued after %s',
  async (action) => {
    let resolve!: (response: Response) => void;
    request.mockImplementationOnce(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    const { port, rerender } = await connect();
    fireEvent.click(allow());
    if (action === 'cancel') {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    }

    if (action === 'switch account') {
      auth.subject = 'new-user';
      profile.id = btoa('user:' + auth.subject);
    }

    if (action === 'sign out') {
      auth.expired = true;
    }

    if (action === 'leave page') {
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
    }

    rerender(<LanternQuayPage />);
    resolve(Response.json(grant));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        revoke,
        expect.objectContaining({
          headers: { Authorization: 'Quay ' + grant.token },
          credentials: 'omit',
          keepalive: true,
        }),
      ),
    );
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ci.quay.cancel.v1' });
  },
);

it('revokes unacknowledged access after the handoff deadline', async () => {
  vi.useFakeTimers();
  const { port } = await connect();
  fireEvent.click(allow());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15001);
  });
  expect(request).toHaveBeenLastCalledWith(revoke, expect.anything());
  expect(port.close).toHaveBeenCalled();
  expect(screen.getByRole('link')).toBeVisible();
});
