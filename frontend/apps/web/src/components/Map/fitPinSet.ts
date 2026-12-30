import L from 'leaflet';

import { coveredEdges, pinFitPadding } from './framing';

/** Pick the most populated interval along one axis without scanning every pair. */
function crowdedInterval(points: L.Point[], axis: 'x' | 'y', extent: number): L.Point[] {
  points.sort((a, b) => a[axis] - b[axis]);
  let start = 0;
  let best = 0;
  let count = 0;

  for (let end = 0; end < points.length; end += 1) {
    while (points[end][axis] - points[start][axis] > extent) {
      start += 1;
    }

    if (end - start + 1 > count) {
      best = start;
      count = end - start + 1;
    }
  }

  return points.slice(best, best + count);
}

/**
 * A desktop timeline can hide the largest group when the pins span continents.
 * Leaflet clamps fitBounds to the minimum zoom but still centres on the extremes.
 * In that case keep the full world scale, aiming the usable part of the map at
 * a dense set of pins. This is a camera choice only. No pins are filtered out.
 */
export function fitPinSet(
  map: L.Map,
  points: L.LatLngExpression[],
  panelInset: number,
  edge: number,
  maxZoom: number,
) {
  if (points.length === 0) {
    return;
  }

  const bounds = L.latLngBounds(points);
  const padding = pinFitPadding(panelInset, edge, coveredEdges(map));

  if (panelInset > 0) {
    // The desktop route and zoom buttons reach below the top bar.
    const host = map.getContainer();
    const tools = host.querySelector<HTMLElement>('[data-map-controls="top-right"]')?.getBoundingClientRect();

    if (tools && tools.width > 0) {
      padding.paddingBottomRight[0] += Math.max(0, host.getBoundingClientRect().right - tools.left);
    }

    const zoom = map.getMinZoom();
    const size = map.getSize();
    const topLeft = L.point(padding.paddingTopLeft);
    const bottomRight = L.point(padding.paddingBottomRight);
    const room = size.subtract(topLeft).subtract(bottomRight);
    const span = map.project(bounds.getSouthEast(), zoom).subtract(map.project(bounds.getNorthWest(), zoom));

    if (room.x > 0 && room.y > 0 && (span.x > room.x || span.y > room.y)) {
      const pixels = points.map((point) => map.project(point, zoom));
      // Tiles repeat horizontally. Include the western edge on the next
      // copy so a group split across ±180° can compete as one interval.
      // A window narrower than the world cannot count the same pin twice.
      const world = map.getPixelWorldBounds(zoom).getSize().x;

      if (room.x < world && span.x + room.x >= world) {
        const east = map.project(bounds.getNorthEast(), zoom).x;

        for (const pixel of pixels.slice()) {
          if (pixel.x + world <= east + room.x) {
            pixels.push(pixel.add([world, 0]));
          }
        }
      }

      const across = crowdedInterval(pixels, 'x', room.x);
      const visible = crowdedInterval(across, 'y', room.y);
      const focus = L.bounds(visible).getCenter();
      const offset = topLeft.subtract(bottomRight).divideBy(2);

      map.setView(map.unproject(focus.subtract(offset), zoom), zoom);

      return;
    }
  }

  map.fitBounds(bounds, { ...padding, maxZoom });
}
