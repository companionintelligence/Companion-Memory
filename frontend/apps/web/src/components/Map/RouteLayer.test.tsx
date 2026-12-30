import { render } from '@testing-library/react';
import type { LatLngExpression } from 'leaflet';
import type L from 'leaflet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RouteLayer } from './RouteLayer';

const h = vi.hoisted(() => ({
  displayRoutes: true,
  map: { addLayer: vi.fn(), removeLayer: vi.fn() },
}));

vi.mock('./reactLeaflet', () => ({ useMap: () => h.map }));

vi.mock('./useMap', () => ({ useMap: () => [{ displayRoutes: h.displayRoutes }] }));

// Restore `fetch` alone: `vi.unstubAllGlobals()` would also drop the stubs from the shared test setup.
const realFetch = globalThis.fetch;
const fetchMock = vi.fn();

const places: LatLngExpression[] = [
  [51.5, -0.12],
  [48.85, 2.35],
  [52.52, 13.4],
];

const drawn = () => h.map.addLayer.mock.calls.map(([layer]) => layer as L.Polyline);
const pointsOf = (line: L.Polyline) => (line.getLatLngs() as L.LatLng[]).map(({ lat, lng }) => [lat, lng]);

beforeEach(() => {
  h.displayRoutes = true;
  h.map.addLayer.mockClear();
  h.map.removeLayer.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

describe('RouteLayer', () => {
  it('draws one dashed line through the places in the order given', () => {
    render(<RouteLayer locations={places} />);

    expect(drawn()).toHaveLength(1);
    expect(pointsOf(drawn()[0])).toEqual(places);
    expect(drawn()[0].options.dashArray).toBeTruthy();
  });

  it('asks no server and loads no script to draw it', async () => {
    vi.useFakeTimers();

    render(<RouteLayer locations={places} />);
    // A request made later, after a lookup or a pause, has to show here too.
    await vi.runAllTimersAsync();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('script[src]')).toBeNull();
  });

  it('draws nothing while routes are off', () => {
    h.displayRoutes = false;

    render(<RouteLayer locations={places} />);

    expect(h.map.addLayer).not.toHaveBeenCalled();
  });

  it('draws nothing for a single place', () => {
    render(<RouteLayer locations={[places[0]]} />);

    expect(h.map.addLayer).not.toHaveBeenCalled();
  });

  it('takes the line off the map when routes are turned off', () => {
    const view = render(<RouteLayer locations={places} />);
    const [line] = drawn();

    h.displayRoutes = false;
    view.rerender(<RouteLayer locations={places} />);

    expect(h.map.removeLayer).toHaveBeenCalledWith(line);
    expect(drawn()).toHaveLength(1);
  });

  it('replaces the line when the places change', () => {
    const view = render(<RouteLayer locations={places} />);
    const [first] = drawn();

    view.rerender(<RouteLayer locations={places.slice(1)} />);

    expect(h.map.removeLayer).toHaveBeenCalledWith(first);
    expect(pointsOf(drawn()[1])).toEqual(places.slice(1));
  });
});
