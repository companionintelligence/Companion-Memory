import L from 'leaflet';

export const CLUSTER_POPUP_PANE = 'memory-cluster';

/**
 * Leaflet normally nests popups inside its transformed map pane, underneath
 * the search, zoom and playback controls. Lift just the cluster popup to a
 * sibling pane, following the map's origin while open so its tip still points
 * at the marker, including during Leaflet's automatic pan to reveal the list.
 */
export function attachClusterPopupPane(map: L.Map) {
  // Leaflet owns the pane and removes it with the map. Reuse it on remount.
  const pane = map.getPane(CLUSTER_POPUP_PANE) ?? map.createPane(CLUSTER_POPUP_PANE, map.getContainer());
  const sync = () => {
    if (pane.childElementCount > 0) {
      L.DomUtil.setPosition(pane, map.layerPointToContainerPoint(L.point(0, 0)));
    }
  };

  sync();
  map.on('popupopen move', sync);

  return () => {
    map.off('popupopen move', sync);
  };
}
