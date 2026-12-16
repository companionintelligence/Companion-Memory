import { fireEvent, render, screen } from '@testing-library/react';
import L from 'leaflet';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Controls } from './Controls';
import { setGroupedPoints } from './framing';
import { MapProvider } from './useMap';

// No <MapContainer> here: the controls drive a stand-in map holding two markers, one in
// San Francisco and one in New York, and record how it is asked to frame them.
const h = vi.hoisted(() => ({
  map: {
    eachLayer: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    getBounds: vi.fn(),
    getZoom: vi.fn(),
    getMinZoom: () => 3,
    getSize: () => L.point(1042, 414),
    getPixelWorldBounds: (zoom: number) => L.CRS.EPSG3857.getProjectedBounds(zoom),
    setView: vi.fn(),
    project: vi.fn(),
    unproject: vi.fn(),
    fitBounds: vi.fn(),
    panTo: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    getContainer: vi.fn(),
  },
}));

vi.mock('./reactLeaflet', () => ({ useMap: () => h.map }));

const markers = [L.marker([37.77, -122.42]), L.marker([40.71, -74.0])];
const ZOOM = 6;
const pixelX = (latLng: L.LatLngExpression) => L.CRS.EPSG3857.latLngToPoint(L.latLng(latLng), ZOOM).x;

beforeEach(() => {
  vi.clearAllMocks();
  h.map.eachLayer.mockImplementation((visit: (layer: L.Layer) => void) => markers.forEach(visit));
  h.map.getBounds.mockReturnValue(L.latLngBounds([20, -130], [50, -60]));
  h.map.getZoom.mockReturnValue(ZOOM);
  h.map.project.mockImplementation((latLng: L.LatLngExpression, zoom: number) =>
    L.CRS.EPSG3857.latLngToPoint(L.latLng(latLng), zoom),
  );
  h.map.unproject.mockImplementation((point: L.PointExpression, zoom: number) =>
    L.CRS.EPSG3857.pointToLatLng(L.point(point), zoom),
  );
  h.map.getContainer.mockReturnValue(document.createElement('div'));
});

/**
 * The events map's container: its top row of buttons ends 56 px down and the playback bar reaches
 * 74 px up. jsdom lays nothing out, so the top row's rect is given.
 */
function eventsMapContainer(): HTMLElement {
  const container = document.createElement('div');
  const topBar = document.createElement('div');

  topBar.setAttribute('data-map-top-bar', '');
  topBar.getBoundingClientRect = () => DOMRect.fromRect({ x: 312, y: 4, width: 700, height: 52 });
  container.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 1100, height: 600 });
  container.append(topBar);
  container.style.setProperty('--playback-bar-clearance', '74px');

  return container;
}

function renderControls(panelInset?: number) {
  render(
    <MapProvider args={[{ autoCenterMarkers: false }]}>
      <Controls position="top-right" panelInset={panelInset} />
    </MapProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Center visible pins' }));
}

describe('Center visible pins', () => {
  // A pin's head rises 62 px above its point, so the top keeps 62 + 12 px where the other edges keep 50.
  it('frames the visible pins with room above for the highest head on a map nothing covers', () => {
    renderControls();

    expect(h.map.fitBounds).toHaveBeenCalledWith(expect.any(L.LatLngBounds), {
      paddingTopLeft: [50, 74],
      paddingBottomRight: [50, 50],
      maxZoom: 17,
    });
  });

  it('frames them right of a panel over the left edge, as on the desktop timeline map', () => {
    renderControls(300);

    expect(h.map.fitBounds).toHaveBeenCalledWith(expect.any(L.LatLngBounds), {
      paddingTopLeft: [350, 74],
      paddingBottomRight: [50, 50],
      maxZoom: 17,
    });
  });

  // A flat 50 px top and bottom put a pin under the row of buttons along the top and a group
  // half under the playback bar.
  it('frames them clear of the top row of buttons and the playback bar on the events map', () => {
    h.map.getContainer.mockReturnValue(eventsMapContainer());
    renderControls(300);

    expect(h.map.fitBounds).toHaveBeenCalledWith(expect.any(L.LatLngBounds), {
      paddingTopLeft: [350, 130],
      paddingBottomRight: [50, 124],
      maxZoom: 17,
    });
  });

  it('leaves additional room for the actual desktop route and zoom buttons', () => {
    const host = eventsMapContainer();
    const tools = document.createElement('div');

    tools.setAttribute('data-map-controls', 'top-right');
    tools.getBoundingClientRect = () => DOMRect.fromRect({ x: 1054, width: 38, height: 160 });
    host.append(tools);
    h.map.getContainer.mockReturnValue(host);
    renderControls(300);

    expect(h.map.fitBounds).toHaveBeenCalledWith(
      expect.any(L.LatLngBounds),
      expect.objectContaining({ paddingBottomRight: [96, 124] }),
    );
  });

  // The group marker sits at the middle of its pins. Framing that point let the pins spread past
  // the frame once the fit zoomed in and the group split up.
  it('frames the pins of a group rather than the group marker', () => {
    const groupPins: [number, number][] = [
      [37.72, -122.44],
      [37.81, -122.42],
    ];
    const group = L.marker([37.765, -122.43]);

    setGroupedPoints(group, groupPins);
    h.map.eachLayer.mockImplementation((visit: (layer: L.Layer) => void) => visit(group));
    renderControls();

    const [bounds] = h.map.fitBounds.mock.calls[0] as [L.LatLngBounds];

    expect(bounds.equals(L.latLngBounds(groupPins))).toBe(true);
    expect(h.map.panTo).not.toHaveBeenCalled();
  });

  // Pins a few metres apart stay one group at any zoom. Fitting them alone took the map to its
  // last zoom level with the same group still showing.
  it('stops short of the closest zoom for a group whose pins almost touch', () => {
    const group = L.marker([37.7749, -122.4194]);

    setGroupedPoints(group, [
      [37.77489, -122.41941],
      [37.77491, -122.41939],
    ]);
    h.map.eachLayer.mockImplementation((visit: (layer: L.Layer) => void) => visit(group));
    renderControls();

    expect(h.map.fitBounds).toHaveBeenCalledWith(
      expect.any(L.LatLngBounds),
      expect.objectContaining({ maxZoom: 17 }),
    );
  });

  it('does not zoom out a map that is already closer than that', () => {
    h.map.getZoom.mockReturnValue(18);
    renderControls();

    expect(h.map.fitBounds).toHaveBeenCalledWith(
      expect.any(L.LatLngBounds),
      expect.objectContaining({ maxZoom: 18 }),
    );
  });

  it('keeps the larger group reachable when a full fit is wider than the uncovered map at minimum zoom', () => {
    const west = L.marker([30, -85]);
    const east = L.marker([30, 80]);

    setGroupedPoints(
      west,
      Array.from({ length: 9045 }, () => [30, -85]),
    );
    setGroupedPoints(east, [
      [30, 80],
      [30, 80],
    ]);
    h.map.getBounds.mockReturnValue(L.latLngBounds([-45, -90], [55, 90]));
    h.map.eachLayer.mockImplementation((visit: (layer: L.Layer) => void) => [east, west].forEach(visit));
    h.map.getContainer.mockReturnValue(eventsMapContainer());
    renderControls(300);

    expect(h.map.setView).toHaveBeenCalledTimes(1);
    const [center, zoom] = h.map.setView.mock.calls[0] as [L.LatLng, number];
    const marker = h.map
      .project(west.getLatLng(), zoom)
      .subtract(h.map.project(center, zoom))
      .add([521, 207]);

    expect(zoom).toBe(3);
    expect(marker.x).toBeGreaterThan(350);
    expect(marker.x).toBeLessThan(992);
    expect(marker.y).toBeGreaterThan(130);
    expect(marker.y).toBeLessThan(290);
  });

  it('counts neighbours across the date line together when choosing a reachable group', () => {
    const all = [L.marker([0, 175]), L.marker([0, -175]), L.marker([0, 0])];

    for (const [index, marker] of all.entries()) {
      setGroupedPoints(
        marker,
        Array.from({ length: index === 2 ? 7 : 5 }, () => marker.getLatLng()),
      );
    }

    h.map.eachLayer.mockImplementation((visit: (layer: L.Layer) => void) => all.forEach(visit));
    h.map.getBounds.mockReturnValue(L.latLngBounds([-60, -180], [60, 180]));
    renderControls(300);

    const [center, zoom] = h.map.setView.mock.calls[0] as [L.LatLng, number];
    const focus = h.map.project(center, zoom).add([150, 0]);

    expect(focus.x).toBeCloseTo(h.map.project([0, 180], zoom).x);
  });

  it('centres a single visible pin on the map when nothing covers it', () => {
    h.map.getBounds.mockReturnValue(L.latLngBounds([30, -130], [45, -100]));
    renderControls();

    expect(h.map.panTo).toHaveBeenCalledWith(markers[0].getLatLng());
  });

  it('centres a single visible pin in the part a panel over the left edge leaves uncovered', () => {
    h.map.getBounds.mockReturnValue(L.latLngBounds([30, -130], [45, -100]));
    renderControls(300);

    // The map's centre sits half the panel's width left of the pin, so the pin
    // lands in the middle of what the panel leaves showing.
    const [center] = h.map.panTo.mock.calls[0] as [L.LatLngExpression];

    expect(pixelX(markers[0].getLatLng()) - pixelX(center)).toBeCloseTo(150);
    expect(L.latLng(center).lat).toBeCloseTo(markers[0].getLatLng().lat);
  });
});
