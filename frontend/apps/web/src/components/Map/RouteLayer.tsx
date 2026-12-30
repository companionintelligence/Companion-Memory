import { useEffect } from 'react';

import L, { type LatLngExpression } from 'leaflet';

import { useMap as useLeafletMap } from './reactLeaflet';
import { useMap } from './useMap';

/**
 * Joins places in the order they were visited, when the user turns routes on.
 *
 * The line is drawn here, straight from one place to the next, so no coordinate leaves the browser.
 * It shows the order of the visits, not the road taken, and is dashed to say so.
 */
export function RouteLayer({ locations = [] }: { locations?: LatLngExpression[] }) {
  const map = useLeafletMap();
  const [{ displayRoutes }] = useMap();

  useEffect(() => {
    if (!displayRoutes || locations.length < 2) {
      return;
    }

    // `locations` arrives already ordered by visit time, so it is drawn as given.
    const route = L.polyline(locations, {
      color: 'rgb(21, 93, 252)',
      weight: 5,
      opacity: 0.8,
      interactive: false,
      dashArray: '15, 10',
    });

    map.addLayer(route);

    return () => {
      map.removeLayer(route);
    };
  }, [displayRoutes, locations, map]);

  return null;
}
