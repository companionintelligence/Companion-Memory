import L from 'leaflet';
import { afterEach, describe, expect, it } from 'vitest';

import { coveredEdges, fitClearOfPlaybackBar, pinFitPadding, publishTopBarClearance } from './framing';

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

  it('keeps pins above a wrapped count notice without adding playback height twice', () => {
    const map = mapWith({ height: 414, clearance: '97px' });
    const notice = document.createElement('div');

    notice.setAttribute('data-map-pin-notice', '');
    notice.getBoundingClientRect = () => DOMRect.fromRect({ y: 360, height: 49 });
    map.getContainer().append(notice);
    expect(coveredEdges(map).bottom).toBe(154);
    notice.remove();
    expect(coveredEdges(map).bottom).toBe(97);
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

describe('fitClearOfPlaybackBar', () => {
  // Pins spread north to south across San Francisco, on a map 800 x 600 that
  // starts out on the whole world. The bar reaches 96 px up once it is there.
  const pins = L.latLngBounds([
    [37.7, -122.45],
    [37.815, -122.41],
  ]);

  function setUp() {
    const container = mapWith({ width: 800, height: 600 }).getContainer();
    const map = L.map(container, { center: [0, 0], zoom: 2, maxZoom: 18, zoomAnimation: false });
    // The bottom padding of every fit, as it was when the fit ran.
    const bottoms: number[] = [];
    const fit = () => {
      const padding = pinFitPadding(0, 60, coveredEdges(map));

      bottoms.push(padding.paddingBottomRight[1]);
      map.fitBounds(pins, { ...padding, animate: false });
    };

    const lowestPinY = () => map.latLngToContainerPoint([pins.getSouth(), pins.getWest()]).y;

    return { container, map, fit, bottoms, lowestPinY };
  }

  async function barShowsUp(container: HTMLElement) {
    container.style.setProperty('--playback-bar-clearance', '96px');
    // MutationObserver reports after the current task.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('fits again with room for the playback bar when the bar shows up after the fit', async () => {
    const { container, map, fit, bottoms, lowestPinY } = setUp();

    try {
      const cancel = fitClearOfPlaybackBar(map, fit);

      expect(bottoms).toEqual([60]);
      expect(lowestPinY()).toBeGreaterThan(600 - 96);

      await barShowsUp(container);

      expect(bottoms).toEqual([60, 156]);
      expect(lowestPinY()).toBeLessThanOrEqual(600 - 96);
      cancel();
    } finally {
      map.remove();
    }
  });

  it('fits again once the fit stops moving the map when the bar shows up during it', async () => {
    const { container, map, bottoms } = setUp();
    // A fit that is still animating: the map moves after the bar is up.
    const fitLater = () => {
      setTimeout(() => {
        const padding = pinFitPadding(0, 60, coveredEdges(map));

        bottoms.push(padding.paddingBottomRight[1]);
        map.fitBounds(pins, { ...padding, animate: false });
      }, 5);
    };

    try {
      fitClearOfPlaybackBar(map, fitLater);
      await barShowsUp(container);
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(bottoms).toEqual([156, 156]);
    } finally {
      map.remove();
    }
  });

  it('leaves the view alone when the person has moved the map before the bar shows up', async () => {
    const { container, map, fit, bottoms } = setUp();

    try {
      fitClearOfPlaybackBar(map, fit);
      map.setView([37.6, -122.3], 9, { animate: false });
      await barShowsUp(container);

      expect(bottoms).toEqual([60]);
      expect(map.getZoom()).toBe(9);
    } finally {
      map.remove();
    }
  });

  it('fits once when the bar is already up', async () => {
    const { container, map, fit, bottoms } = setUp();

    try {
      container.style.setProperty('--playback-bar-clearance', '96px');
      fitClearOfPlaybackBar(map, fit);
      container.style.setProperty('--playback-bar-clearance', '120px');
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(bottoms).toEqual([156]);
    } finally {
      map.remove();
    }
  });

  it('does not fit again once cancelled', async () => {
    const { container, map, fit, bottoms } = setUp();

    try {
      fitClearOfPlaybackBar(map, fit)();
      await barShowsUp(container);

      expect(bottoms).toEqual([60]);
    } finally {
      map.remove();
    }
  });
});

describe('publishTopBarClearance', () => {
  it('sets how far down the top row reaches on the map and takes it off again', () => {
    const container = mapWith({}).getContainer();
    const bar = document.createElement('div');

    // jsdom lays nothing out: a row 4 px down that wrapped onto three lines.
    Object.defineProperty(bar, 'offsetTop', { value: 4 });
    Object.defineProperty(bar, 'offsetHeight', { value: 148 });
    container.append(bar);

    const cleanup = publishTopBarClearance(bar);

    expect(container.style.getPropertyValue('--map-top-bar-clearance')).toBe('152px');

    cleanup();

    expect(container.style.getPropertyValue('--map-top-bar-clearance')).toBe('');
  });
});
