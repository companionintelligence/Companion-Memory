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

  // Opening a tall list can push every pin behind playback. Leaflet signals
  // each automatic pan just before movestart. Restore the original camera
  // only if no separate movement occurred while the list was open.
  let origin: L.LatLng | undefined;
  let automatic = false;
  const remember = () => {
    if (pane.childElementCount > 0) {
      origin ??= map.getCenter();
      automatic = true;
    }
  };

  const forget = () => {
    automatic = false;
    origin = undefined;
  };

  const onMoveStart = () => {
    if (!automatic) {
      forget();
    }

    automatic = false;
  };

  const onClose = ({ popup }: L.PopupEvent) => {
    if (popup.options.pane !== CLUSTER_POPUP_PANE) {
      return;
    }

    const previous = origin;

    forget();
    if (previous) {
      map.panTo(previous, { animate: false });
    }
  };

  sync();
  map.on('popupopen move', sync);
  map.on('autopanstart', remember);
  map.on('movestart', onMoveStart);
  map.on('dragstart zoomstart resize', forget);
  map.on('popupclose', onClose);

  return () => {
    map.off('popupopen move', sync);
    map.off('autopanstart', remember);
    map.off('movestart', onMoveStart);
    map.off('dragstart zoomstart resize', forget);
    map.off('popupclose', onClose);
  };
}
