import L from 'leaflet';
import { afterEach, describe, expect, it } from 'vitest';

import { coveredEdges, pinFitPadding } from './framing';

/** A map container at y 100 holding what MapView puts over it. jsdom lays nothing out, so rects are given. */
function mapWith({
  topBarBottom,
  clearance,
  width = 1100,
  height = 600,
}: {
  topBarBottom?: number;
  clearance?: string;
  width?: number;
  height?: number;
}) {
  const container = document.createElement('div');
  container.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 100, width, height });
  // What Leaflet reads for the map's size.
  Object.defineProperty(container, 'clientWidth', { value: width });
  Object.defineProperty(container, 'clientHeight', { value: height });

  if (topBarBottom != null) {
    const bar = document.createElement('div');
    bar.setAttribute('data-map-top-bar', '');
    bar.getBoundingClientRect = () =>
      DOMRect.fromRect({ x: 312, y: 104, width: 700, height: topBarBottom - 104 });
    container.append(bar);
  }

  if (clearance != null) {
    container.style.setProperty('--playback-bar-clearance', clearance);
  }

  document.body.append(container);

  return { getContainer: () => container };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('coveredEdges', () => {
  it('measures the top row of buttons from the top of the map and reads the playback bar off the map', () => {
    expect(coveredEdges(mapWith({ topBarBottom: 156, clearance: '74px' }))).toEqual({
      top: 56,
      bottom: 74,
      mapHeight: 600,
    });
  });

  it('counts nothing for a map without them', () => {
    expect(coveredEdges(mapWith({}))).toEqual({ top: 0, bottom: 0, mapHeight: 600 });
  });
});

describe('framing pins on a map shorter than its controls', () => {
  // The desktop events map in a 1366 x 480 window: 221 px tall, its top row ending 54 px down
  // and the playback bar reaching 72.75 px up. Head room, edges and both controls came to 251 px,
  // more than the map. Leaflet then flew Center visible pins to zoom 18 with no pin in view.
  it('keeps the pins in view rather than flying to the closest zoom', () => {
    const container = mapWith({
      topBarBottom: 154,
      clearance: '72.75px',
      width: 1306,
      height: 221,
    }).getContainer();
    const map = L.map(container, { center: [37.77, -122.42], zoom: 12, maxZoom: 18, zoomAnimation: false });
    const pins = L.latLngBounds([
      [37.721, -122.4434],
      [37.808, -122.4177],
    ]);

    try {
      map.fitBounds(pins, pinFitPadding(300, 50, coveredEdges(map)));

      expect(map.getZoom()).toBeLessThan(18);
      expect(map.getBounds().contains(pins)).toBe(true);
    } finally {
      map.remove();
    }
  });
});
