import type { LatLng, LatLngExpression, Map as LeafletMap, Marker as LeafletMarker } from 'leaflet';

/** Room, in px, that framing leaves between the pins and the edge of the map. */
export const FIT_PADDING_PX = 60;

/** Marks the row of buttons along the map's top edge (MapView's top bar), so framing can find it. */
export const MAP_TOP_BAR_ATTRIBUTE = 'data-map-top-bar';

/** Set on the map container by the playback bar: how far up from the bottom edge it reaches. */
export const PLAYBACK_CLEARANCE_VAR = '--playback-bar-clearance';

/** Set on the map container by the top bar: how far down from the top edge it reaches. */
export const MAP_TOP_BAR_CLEARANCE_VAR = '--map-top-bar-clearance';

/** How far, in px, the map's own controls reach in from its top and bottom edges. */
export interface CoveredEdges {
  top: number;
  bottom: number;
  /** The map's height, in px, when it was measured: the padding has to leave room inside it. */
  mapHeight?: number;
}

const NOTHING_COVERED: CoveredEdges = { top: 0, bottom: 0 };

/**
 * The least height, in px, a fit leaves between its top and bottom padding.
 * With no height left, Leaflet's `fitBounds` takes the pins to fit at any
 * zoom and flies to the closest one, often with none of them in view. On a
 * short window the top row of buttons and the playback bar together can be
 * taller than the map.
 */
const MIN_FRAME_PX = 64;

/**
 * How much of the map's top and bottom the controls lying over it cover: the
 * row of buttons along the top and the playback bar along the bottom. Measured
 * when asked, because both change size. The top row wraps on a phone. The bar
 * grows with an error or a date label that wraps. A map without them covers
 * nothing.
 */
export function coveredEdges(map: Pick<LeafletMap, 'getContainer'>): CoveredEdges {
  const container = map.getContainer();
  const box = container.getBoundingClientRect();
  const topBar = container.querySelector<HTMLElement>(`[${MAP_TOP_BAR_ATTRIBUTE}]`);
  const notice = container.querySelector<HTMLElement>('[data-map-pin-notice]')?.getBoundingClientRect();
  const noticeDepth = notice && notice.height > 0 ? box.bottom - notice.top : 0;
  const top = topBar ? topBar.getBoundingClientRect().bottom - box.top : 0;

  return {
    top: Number.isFinite(top) && top > 0 ? top : 0,
    bottom: Math.max(playbackClearance(container), noticeDepth),
    ...(box.height > 0 ? { mapHeight: box.height } : {}),
  };
}

/** What the playback bar says it covers of the map's bottom edge, in px: 0 while there is no bar. */
function playbackClearance(container: HTMLElement): number {
  const bottom = Number.parseFloat(container.style.getPropertyValue(PLAYBACK_CLEARANCE_VAR));

  return Number.isFinite(bottom) && bottom > 0 ? bottom : 0;
}

/**
 * Runs `fit`, then runs it once more when the playback bar first shows up on
 * the map, if the map still shows what `fit` left. The bar only appears once
 * the pins it steps through have arrived, after the fit to those pins. When an
 * account has no location history or the history's extent answers late, that
 * fit left no room for the bar and the bar could cover the lowest pins.
 * Someone who has panned or zoomed since keeps their view.
 *
 * `fit` has to measure `coveredEdges` when it runs. Returns a cancel.
 */
export function fitClearOfPlaybackBar(map: LeafletMap, fit: () => void): () => void {
  const container = map.getContainer();

  if (playbackClearance(container) > 0 || typeof MutationObserver === 'undefined') {
    fit();

    return () => {};
  }

  let fitted: { center: LatLng; zoom: number } | null = null;
  const onFitEnd = () => {
    fitted = { center: map.getCenter(), zoom: map.getZoom() };
  };

  const refit = () => fit();
  const observer = new MutationObserver(() => {
    if (playbackClearance(container) <= 0) {
      return;
    }

    observer.disconnect();

    if (fitted == null) {
      // The bar came up while the fit was still moving the map: fit again where it stops.
      map.off('moveend', onFitEnd);
      map.once('moveend', refit);

      return;
    }

    const zoom = map.getZoom();
    const moved = map.project(map.getCenter(), zoom).distanceTo(map.project(fitted.center, zoom));

    if (zoom === fitted.zoom && moved < 1) {
      fit();
    }
  });

  map.once('moveend', onFitEnd);
  fit();
  observer.observe(container, { attributes: true, attributeFilter: ['style'] });

  return () => {
    observer.disconnect();
    map.off('moveend', onFitEnd);
    map.off('moveend', refit);
  };
}

/**
 * Keeps {@link MAP_TOP_BAR_CLEARANCE_VAR} on the top bar's map container at
 * how far down the bar reaches, for what has to sit below it. On a phone the
 * row wraps onto a second or third line when the area tools are out. The
 * location history's caption sat at a fixed height and covered the last line.
 * Returns the cleanup that takes the property off again.
 */
export function publishTopBarClearance(bar: HTMLElement): () => void {
  const host = bar.parentElement;

  if (host == null) {
    return () => {};
  }

  const update = () => {
    host.style.setProperty(MAP_TOP_BAR_CLEARANCE_VAR, `${bar.offsetTop + bar.offsetHeight}px`);
  };

  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);

  observer?.observe(bar);
  update();

  return () => {
    observer?.disconnect();
    host.style.removeProperty(MAP_TOP_BAR_CLEARANCE_VAR);
  };
}

/**
 * Padding for Leaflet's `fitBounds` that frames pins in the part of the map
 * you can see: `edge` px all round, plus `panelInset` on the left for a panel
 * lying over the map's left edge (the desktop timeline), plus what `covered`
 * says the controls along the top and bottom take. Even `padding` framed pins
 * against the whole map and put some of them under the panel, the top row of
 * buttons or the playback bar.
 *
 * When `covered` knows the map's height and the top and bottom would leave
 * less than {@link MIN_FRAME_PX} of it, both shrink in proportion until they
 * leave that much. A pin may then sit partly under a control, which beats
 * a fit that loses every pin.
 */
export function fitPadding(
  panelInset = 0,
  edge = FIT_PADDING_PX,
  covered: CoveredEdges = NOTHING_COVERED,
  topEdge = edge,
): {
  paddingTopLeft: [number, number];
  paddingBottomRight: [number, number];
} {
  let top = topEdge + covered.top;
  let bottom = edge + covered.bottom;
  const room = covered.mapHeight == null ? Infinity : Math.max(covered.mapHeight - MIN_FRAME_PX, 0);

  if (top + bottom > room) {
    const scale = room / (top + bottom);

    top = Math.floor(top * scale);
    bottom = Math.floor(bottom * scale);
  }

  return {
    paddingTopLeft: [edge + panelInset, top],
    paddingBottomRight: [edge, bottom],
  };
}

/** Diameter, in px, of a pin's round head (`Marker`). */
export const PIN_HEAD_DIAMETER_PX = 48;

/** Height, in px, of the pointer under a pin's head (`Marker`). */
export const PIN_POINTER_HEIGHT_PX = 38;

/**
 * How far, in px, a pin's icon rises above the point it marks: `Marker`
 * overlaps the pointer with the lower half of the head. The pointer's tip is
 * the point.
 */
export const PIN_RISE_PX = PIN_HEAD_DIAMETER_PX / 2 + PIN_POINTER_HEIGHT_PX;

/** Room kept between the head of the highest pin and the edge or control above it. */
const PIN_HEADROOM_PX = 12;

/**
 * `fitPadding` for framing pins. Leaflet fits the points the pins stand on,
 * and each pin's head rises {@link PIN_RISE_PX} above its point, so the top
 * needs room for the highest head too. With `edge` alone a pin framed at the
 * top edge had its head cut off or tucked under the top row of buttons.
 */
export function pinFitPadding(
  panelInset = 0,
  edge = FIT_PADDING_PX,
  covered: CoveredEdges = NOTHING_COVERED,
): ReturnType<typeof fitPadding> {
  return fitPadding(panelInset, edge, covered, Math.max(edge, PIN_RISE_PX + PIN_HEADROOM_PX));
}

const groupedPoints = new WeakMap<object, LatLngExpression[]>();

/**
 * Records the points of the pins a group marker stands for. The marker sits
 * at their middle. They spread apart again when a fit zooms in, so framing
 * the visible pins has to frame these points rather than the marker.
 */
export function setGroupedPoints(marker: object, points: LatLngExpression[]): void {
  groupedPoints.set(marker, points);
}

/** The points framing counts for a marker: the pins of a group or else the marker's own point. */
export function framedPoints(marker: Pick<LeafletMarker, 'getLatLng'>): LatLngExpression[] {
  return groupedPoints.get(marker) ?? [marker.getLatLng()];
}

/**
 * The map centre, at `zoom`, that puts `latLng` in the middle of what a panel
 * `panelInset` px wide over the map's left edge leaves uncovered. Centring on
 * `latLng` itself puts it in the middle of the whole map, which on a narrow
 * desktop window is the panel's right edge.
 */
export function centerBesidePanel(
  map: Pick<LeafletMap, 'project' | 'unproject'>,
  latLng: LatLngExpression,
  zoom: number,
  panelInset = 0,
): LatLngExpression {
  if (panelInset <= 0) {
    return latLng;
  }

  return map.unproject(map.project(latLng, zoom).subtract([panelInset / 2, 0]), zoom);
}
