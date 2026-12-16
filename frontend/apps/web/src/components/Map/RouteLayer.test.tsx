import { setApiKey } from '@ci/common';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadGoogleMaps, resetGoogleMapsKeyForTests, resolveGoogleMapsApiKey } from './googleMaps';
import { RouteLayer } from './RouteLayer';

// The real `useSessionAuth` runs on top of this, so the layer is exercised for a web JWT session
// and for the native shell, whose only credential is an API key.
const h = vi.hoisted(() => ({
  auth: { authToken: 'jwt-abc' as string | null, authenticated: true, expired: false },
  displayRoutes: true,
  map: { addLayer: vi.fn(), removeLayer: vi.fn() },
}));

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => [h.auth, {}] }));

// Keep the real key lookup. No test may fetch a Maps script or call Directions.
vi.mock('./googleMaps', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./googleMaps')>()),
  loadGoogleMaps: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./reactLeaflet', () => ({ useMap: () => h.map }));

vi.mock('./useMap', () => ({ useMap: () => [{ displayRoutes: h.displayRoutes }] }));

// Restore `fetch` alone: `vi.unstubAllGlobals()` would also drop the stubs from the shared test setup.
const realFetch = globalThis.fetch;

function stubMapsConfig(body: unknown) {
  // A real Response per call: a body can only be read once, and the lookup may read it as text or JSON.
  const fetchMock = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
  );
  vi.stubGlobal('fetch', fetchMock);

  return fetchMock;
}

const headersOfCall = (fetchMock: ReturnType<typeof stubMapsConfig>, index: number) =>
  (fetchMock.mock.calls[index]?.[1] as RequestInit | undefined)?.headers as Record<string, string>;

beforeEach(() => {
  resetGoogleMapsKeyForTests();
  vi.mocked(loadGoogleMaps).mockClear();
  h.displayRoutes = true;
  h.auth.authToken = 'jwt-abc';
  h.auth.authenticated = true;
  h.auth.expired = false;
  h.map.addLayer.mockClear();
  h.map.removeLayer.mockClear();
});

afterEach(() => {
  setApiKey(null);
  globalThis.fetch = realFetch;
});

describe('RouteLayer', () => {
  it('adds the route layer once the Maps key resolves, asking with the bearer on the web', async () => {
    const fetchMock = stubMapsConfig({ configured: true, apiKey: 'maps-key' });

    render(<RouteLayer locations={[]} />);

    await waitFor(() => expect(h.map.addLayer).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/config/maps');
    expect(headersOfCall(fetchMock, 0).Authorization).toBe('Bearer jwt-abc');
  });

  it('does not load a key or start directions just because pins arrived on a hidden layer', async () => {
    h.displayRoutes = false;
    const fetchMock = stubMapsConfig({ configured: true, apiKey: 'maps-key' });

    await act(async () => {
      render(
        <RouteLayer
          locations={[
            [1, 2],
            [3, 4],
          ]}
        />,
      );
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.map.addLayer).not.toHaveBeenCalled();
  });

  it('ignores a configuration response that arrives after routes are hidden, including a cached key', async () => {
    let resolve!: (response: Response) => void;
    const response = new Promise<Response>((done) => {
      resolve = done;
    });
    const fetchMock = vi.fn().mockReturnValue(response);
    vi.stubGlobal('fetch', fetchMock);

    const pins: [number, number][] = [
      [1, 2],
      [3, 4],
    ];
    const view = render(<RouteLayer locations={pins} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    h.displayRoutes = false;
    view.rerender(<RouteLayer locations={pins} />);

    // Join the in-flight lookup so the assertion runs *after* the key was cached.
    const resolved = resolveGoogleMapsApiKey({ ready: true, headers: {} });
    await act(async () => {
      resolve(Response.json({ configured: true, apiKey: 'maps-key' }));
      expect(await resolved).toBe('maps-key');
    });

    view.rerender(<RouteLayer locations={[...pins]} />);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.map.addLayer).not.toHaveBeenCalled();
    expect(loadGoogleMaps).not.toHaveBeenCalled();
  });

  it('does not load Directions when config fails offline or retry while hidden', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('offline'));
    vi.stubGlobal('fetch', fetchMock);
    const pins: [number, number][] = [
      [1, 2],
      [3, 4],
    ];
    const view = render(<RouteLayer locations={pins} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    h.displayRoutes = false;
    view.rerender(<RouteLayer locations={[...pins]} />);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.map.addLayer).not.toHaveBeenCalled();
    expect(loadGoogleMaps).not.toHaveBeenCalled();
  });

  it.each(['hide', 'unmount', 'keep visible'])(
    'only requests subsequent segments while routes stay enabled (%s)',
    async (action) => {
      const previous = Object.getOwnPropertyDescriptor(window, 'google');
      let resolve!: (value: { routes: [] }) => void;
      const first = new Promise<{ routes: [] }>((done) => {
        resolve = done;
      });
      const route = vi.fn().mockReturnValue(first);
      stubMapsConfig({ configured: true, apiKey: 'maps-key' });

      Object.defineProperty(window, 'google', {
        configurable: true,
        value: {
          maps: {
            LatLng: class {},
            DirectionsService: class {
              route = route;
            },
            TravelMode: { DRIVING: 'DRIVING' },
          },
        },
      });

      try {
        const pins: [number, number][] = [
          [1, 2],
          [3, 4],
          [5, 6],
          [7, 8],
        ];
        const view = render(<RouteLayer locations={pins} />);
        await waitFor(() => expect(route).toHaveBeenCalledTimes(1));

        if (action === 'hide') {
          h.displayRoutes = false;
          view.rerender(<RouteLayer locations={pins} />);
        } else if (action === 'unmount') {
          view.unmount();
        }

        await act(async () => {
          resolve({ routes: [] });
        });

        if (action === 'keep visible') {
          expect(route).toHaveBeenCalledTimes(3);
          expect(h.map.removeLayer).not.toHaveBeenCalled();
        } else {
          expect(route).toHaveBeenCalledTimes(1);
          expect(h.map.removeLayer).toHaveBeenCalled();
        }
      } finally {
        if (previous) {
          Object.defineProperty(window, 'google', previous);
        } else {
          Reflect.deleteProperty(window, 'google');
        }
      }
    },
  );

  /**
   * ═══ NO ROUTES ON THE PHONE'S MAP ═══
   *
   * `authToken` is the web JWT, null in the Capacitor app — whose durable credential is a keystore
   * API key. `resolveGoogleMapsApiKey` returned null without asking, so `configured` never turned
   * true and the layer was never added: the phone's map drew no routes and said nothing. And the
   * request itself was a bare relative `fetch('/api/config/maps')` — the app's own origin, not the
   * Memory server — with no key. `GET /config/maps` is `JwtOrApiKeyAuthGuard`.
   */
  describe('native shell (API key, no web JWT)', () => {
    beforeEach(() => {
      h.auth.authToken = null;
      setApiKey('device-key');
    });

    it('adds the route layer, asking for the key with the device key and no bearer', async () => {
      const fetchMock = stubMapsConfig({ configured: true, apiKey: 'maps-key' });

      render(<RouteLayer locations={[]} />);

      await waitFor(() => expect(h.map.addLayer).toHaveBeenCalled());

      const headers = headersOfCall(fetchMock, 0);
      expect(String(fetchMock.mock.calls[0][0])).toContain('/api/config/maps');
      expect(headers['x-api-key']).toBe('device-key');
      expect(headers).not.toHaveProperty('Authorization');
    });

    it('draws no routes when the server has no Maps key configured', async () => {
      const fetchMock = stubMapsConfig({ configured: false });

      render(<RouteLayer locations={[]} />);

      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      // Let the answer land before asserting the layer was never added.
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(h.map.addLayer).not.toHaveBeenCalled();
    });

    it('asks nothing while the session is not signed in', async () => {
      h.auth.authenticated = false;
      const fetchMock = stubMapsConfig({ configured: true, apiKey: 'maps-key' });

      render(<RouteLayer locations={[]} />);

      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(h.map.addLayer).not.toHaveBeenCalled();
    });
  });
});
