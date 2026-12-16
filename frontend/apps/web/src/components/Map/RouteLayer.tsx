import { useEffect, useMemo } from 'react';

import L, { type LatLngExpression } from 'leaflet';

import { useSessionAuth } from '@/hooks/useSessionAuth';

import { loadGoogleMaps, resolveGoogleMapsApiKey, type MapsSession } from './googleMaps';
import { useMap as useLeafletMap } from './reactLeaflet';
import { useMap } from './useMap';

class RouteEngine extends L.LayerGroup {
  // Monotonic generation token. update() is async (it awaits the Google
  // Directions API per segment), so without a guard two overlapping calls would
  // interleave their clearLayers()/addLayer() and leave orphaned routes from the
  // stale call. Each update() captures the generation it started in; any async
  // continuation bails the moment a newer update() has bumped it.
  private generation = 0;

  private session: MapsSession | null = null;

  cancel() {
    // An issued request cannot be retracted. Ignore its result and stop
    // before issuing the next request for this route.
    this.generation++;
    this.clearLayers();
    this.session = null;
  }

  async update(locations: L.LatLng[], session: MapsSession): Promise<void> {
    this.session = session;
    const generation = ++this.generation;

    this.clearLayers();

    if (locations.length < 2) {
      return;
    }

    // `locations` arrives already ordered by visit time, so connect consecutive
    // points as-is — no re-sorting by latitude (which scrambled the path order).
    for (let i = 0; i < locations.length - 1; i++) {
      if (generation !== this.generation) {
        return;
      }

      await this.createRoadRoute(locations[i], locations[i + 1], generation);
    }
  }

  private async createRoadRoute(start: L.LatLng, end: L.LatLng, generation: number): Promise<void> {
    try {
      await loadGoogleMaps(this.session);
    } catch (error) {
      console.warn('Google Maps Directions API failed, creating fallback route.', error);

      if (generation !== this.generation) {
        return;
      }

      this.createFallbackRoute(start, end);

      return;
    }

    if (generation !== this.generation) {
      return;
    }

    try {
      const directionsService = new window.google.maps.DirectionsService();

      const request: google.maps.DirectionsRequest = {
        origin: new window.google.maps.LatLng(start.lat, start.lng),
        destination: new window.google.maps.LatLng(end.lat, end.lng),
        travelMode: window.google.maps.TravelMode.DRIVING,
      };

      const result = await directionsService.route(request);

      if (generation !== this.generation) {
        return;
      }

      if (result.routes && result.routes.length > 0) {
        const waypoints = result.routes[0].overview_path.map(
          (p: google.maps.LatLng) => new L.LatLng(p.lat(), p.lng()),
        );

        const polyline = L.polyline(waypoints, {
          color: 'rgb(21, 93, 252)',
          weight: 5,
          opacity: 1,
          interactive: false,
        });

        this.addLayer(polyline);
      } else {
        this.createFallbackRoute(start, end);
      }
    } catch (error) {
      console.warn('Google Maps Directions API failed, creating fallback route.', error);

      if (generation !== this.generation) {
        return;
      }

      this.createFallbackRoute(start, end);
    }
  }

  private createFallbackRoute(start: L.LatLng, end: L.LatLng): void {
    const waypoints: L.LatLng[] = [start, end];

    const polyline = L.polyline(waypoints, {
      color: 'rgb(21, 93, 252)',
      weight: 5,
      opacity: 0.8,
      interactive: false,
      dashArray: '15, 10',
    });

    this.addLayer(polyline);
  }
}

export function RouteLayer({ locations = [] }: { locations?: LatLngExpression[] }) {
  const map = useLeafletMap();
  const [{ displayRoutes }] = useMap();
  // `ready`, not the web JWT: the native shell never has one — its credential is a keystore API key —
  // and gating on the token left the phone's map without its route layer.
  const { ready, headers } = useSessionAuth();
  const session = useMemo<MapsSession>(() => ({ ready, headers }), [ready, headers]);
  const engine = useMemo(() => new RouteEngine(), []);

  useEffect(() => {
    // Both the configuration lookup and the billed Directions requests wait
    // for the user to turn routes on. Removing the layer alone used to hide
    // the lines but still sent up to 49 pairs of coordinates to Google.
    if (!displayRoutes || !session.ready) {
      return;
    }

    let cancelled = false;
    let added = false;

    void resolveGoogleMapsApiKey(session).then((key) => {
      if (cancelled || !key) {
        return;
      }

      map.addLayer(engine);
      added = true;
      void engine.update(
        locations.map((loc) => L.latLng(loc)),
        session,
      );
    });

    return () => {
      cancelled = true;

      if (added) {
        engine.cancel();
        map.removeLayer(engine);
      }
    };
  }, [displayRoutes, engine, locations, map, session]);

  return null;
}
