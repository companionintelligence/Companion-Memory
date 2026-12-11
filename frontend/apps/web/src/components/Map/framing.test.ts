import { afterEach, describe, expect, it } from 'vitest';

import { coveredEdges } from './framing';

/** A map container at y 100 holding what MapView puts over it. jsdom lays nothing out, so rects are given. */
function mapWith({ topBarBottom, clearance }: { topBarBottom?: number; clearance?: string }) {
  const container = document.createElement('div');
  container.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 100, width: 1100, height: 600 });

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
    expect(coveredEdges(mapWith({ topBarBottom: 156, clearance: '74px' }))).toEqual({ top: 56, bottom: 74 });
  });

  it('counts nothing for a map without them', () => {
    expect(coveredEdges(mapWith({}))).toEqual({ top: 0, bottom: 0 });
  });
});
