import L from 'leaflet';
import { expect, it } from 'vitest';

import { attachClusterPopupPane, CLUSTER_POPUP_PANE } from './clusterPopupPane';

it('keeps an open cluster above sibling controls and aligned after panning before or during a visit', () => {
  const container = document.createElement('div');
  Object.defineProperty(container, 'clientWidth', { value: 320 });
  Object.defineProperty(container, 'clientHeight', { value: 420 });
  const map = L.map(container, { center: [0, 0], zoom: 8, zoomAnimation: false, fadeAnimation: false });

  try {
    const detach = attachClusterPopupPane(map);
    const pane = map.getPane(CLUSTER_POPUP_PANE)!;
    const mapPane = map.getPane('mapPane')!;

    // Even a very high z-index cannot lift the default nested popup above controls
    // that are siblings of the transformed Leaflet map pane.
    expect(pane.parentElement).toBe(container);
    expect(mapPane.contains(pane)).toBe(false);
    map.panBy([12, 8], { animate: false });
    const popup = L.popup({ pane: CLUSTER_POPUP_PANE, autoPan: false })
      .setLatLng([0, 0])
      .setContent('Cluster')
      .openOn(map);

    expect(pane.contains(popup.getElement()!)).toBe(true);
    expect(L.DomUtil.getPosition(pane)).toEqual(L.DomUtil.getPosition(mapPane));
    map.panBy([-5, 21], { animate: false });
    expect(L.DomUtil.getPosition(pane)).toEqual(L.DomUtil.getPosition(mapPane));

    detach();
    map.panBy([10, 0], { animate: false });
    expect(L.DomUtil.getPosition(pane)).not.toEqual(L.DomUtil.getPosition(mapPane));
    const detachAgain = attachClusterPopupPane(map);

    expect(map.getPane(CLUSTER_POPUP_PANE)).toBe(pane);
    expect(L.DomUtil.getPosition(pane)).toEqual(L.DomUtil.getPosition(mapPane));
    detachAgain();
  } finally {
    map.remove();
  }
});

it.each(['close', 'drag', 'zoom', 'pan', 'detach'])('undoes only popup movement on %s', (action) => {
  const container = document.createElement('div');
  Object.defineProperty(container, 'clientWidth', { value: 1042 });
  Object.defineProperty(container, 'clientHeight', { value: 414 });
  const map = L.map(container, { center: [0, 0], zoom: 3, zoomAnimation: false, fadeAnimation: false });

  try {
    const detach = attachClusterPopupPane(map);
    const home = map.getCenter();
    const popup = L.popup({ pane: CLUSTER_POPUP_PANE, autoPan: false })
      .setLatLng([0, 0])
      .setContent('Cluster')
      .openOn(map);

    // A popup can be measured twice, as its list loads.
    for (const amount of [90, 70]) {
      map.fire('autopanstart');
      map.panBy([0, amount], { animate: false });
    }

    if (action === 'drag') {
      map.fire('dragstart');
    }

    if (action === 'zoom') {
      map.zoomIn();
    }

    if (action === 'pan') {
      map.panBy([30, 0], { animate: false });
    }

    if (action === 'detach') {
      detach();
    }

    const beforeClose = map.getCenter();

    if (action === 'pan') {
      // A second layout after a deliberate pan can trigger another popup adjustment.
      map.fire('autopanstart');
      map.panBy([0, 40], { animate: false });
    }

    expect(beforeClose.equals(home)).toBe(false);
    popup.close();
    expect(map.getCenter().equals(action === 'close' ? home : beforeClose)).toBe(true);
    detach();
  } finally {
    map.remove();
  }
});
