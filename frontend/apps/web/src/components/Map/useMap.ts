import { useCallback, useEffect, useMemo, useState } from 'react';

import { createHookContext } from '@ci/common';
import L, { type LatLngExpression } from 'leaflet';

import { centerBesidePanel, coveredEdges, framedPoints, pinFitPadding } from './framing';
import { useMap as useLeafletMap } from './reactLeaflet';

/**
 * The closest "Center visible pins" zooms in from a wider view. A group whose
 * pins lie a few metres apart is still one group at the map's last zoom, so
 * fitting its pins alone flew there with nothing new to see. Zoom to group
 * stops at the same level.
 */
const CENTER_MAX_ZOOM = 17;

type ReturnType = [
  {
    locations: LatLngExpression[];
    displayRoutes: boolean;
  },
  {
    toggleRoutes: () => void;
    zoomIn: () => void;
    zoomOut: () => void;
    /** `panelInset`: px of the map's left edge a panel covers; the pins are framed right of it. */
    centerVisibleMarkers: (panelInset?: number) => void;
  },
];

interface MapOptions {
  /** Let the generic map choose a marker centroid before a specialized view applies its own camera. */
  autoCenterMarkers?: boolean;
}

function useMap({ autoCenterMarkers = true }: MapOptions = {}): ReturnType {
  const map = useLeafletMap();

  const [markers, setMarkers] = useState<L.Marker[]>([]);
  const [displayRoutes, setDisplayRoutes] = useState<boolean>(false);
  const [hasInitialCentered, setHasInitialCentered] = useState<boolean>(false);

  const zoomIn = useCallback(() => {
    map.zoomIn();
  }, [map]);

  const zoomOut = useCallback(() => {
    map.zoomOut();
  }, [map]);

  const toggleRoutes = useCallback(() => {
    setDisplayRoutes((prev) => !prev);
  }, []);

  const centerVisibleMarkers = useCallback(
    (panelInset = 0) => {
      const mapBounds = map.getBounds();
      const visibleMarkers = markers.filter((marker) => mapBounds.contains(marker.getLatLng()));
      // A group marker stands for several pins, which a fit that zooms in
      // spreads apart again: frame the pins, not the group's middle.
      const points = visibleMarkers.flatMap(framedPoints);

      if (points.length === 0) {
        return;
      }

      const bounds = L.latLngBounds(points);

      if (bounds.getNorthEast().equals(bounds.getSouthWest())) {
        map.panTo(centerBesidePanel(map, points[0], map.getZoom(), panelInset));

        return;
      }

      // Never past CENTER_MAX_ZOOM, unless the map is already closer than that.
      map.fitBounds(bounds, {
        ...pinFitPadding(panelInset, 50, coveredEdges(map)),
        maxZoom: Math.max(map.getZoom(), CENTER_MAX_ZOOM),
      });
    },
    [map, markers],
  );

  useEffect(() => {
    if (!map) {
      return;
    }

    const initialMarkers: L.Marker[] = [];

    map.eachLayer((layer) => {
      if (layer instanceof L.Marker) {
        initialMarkers.push(layer);
      }
    });

    setMarkers(initialMarkers);

    const handleAdd = (e: L.LayerEvent) => {
      if (e.layer instanceof L.Marker) {
        setMarkers((prevMarkers) => [...prevMarkers, e.layer as L.Marker]);
      }
    };

    const handleRemove = (e: L.LayerEvent) => {
      if (e.layer instanceof L.Marker) {
        setMarkers((prevMarkers) => prevMarkers.filter((marker) => marker !== e.layer));
      }
    };

    map.on('layeradd', handleAdd);
    map.on('layerremove', handleRemove);

    return () => {
      map.off('layeradd', handleAdd);
      map.off('layerremove', handleRemove);
    };
  }, [map]);

  const locations = useMemo(() => {
    return markers.map((marker) => {
      const latLng = marker.getLatLng();

      return [latLng.lat, latLng.lng] as LatLngExpression;
    });
  }, [markers]);

  const weightedMarkerCentroid = useMemo<LatLngExpression | undefined>(() => {
    if (!locations.length) {
      return;
    }

    if (locations.length === 1) {
      return locations[0];
    }

    // Calculate cluster-weighted centroid
    const clusterRadius = 0.1;
    let totalWeight = 0;
    let weightedLatSum = 0;
    let weightedLngSum = 0;

    locations.forEach((location) => {
      const [lat, lng] = location as [number, number];

      // Count nearby markers to determine cluster density
      const nearbyCount = locations.filter((otherLocation) => {
        const [otherLat, otherLng] = otherLocation as [number, number];
        const distance = Math.sqrt(Math.pow(lat - otherLat, 2) + Math.pow(lng - otherLng, 2));

        return distance <= clusterRadius;
      }).length;

      // Weight is the square root of cluster density to avoid over-weighting
      const weight = Math.sqrt(nearbyCount);

      totalWeight += weight;
      weightedLatSum += lat * weight;
      weightedLngSum += lng * weight;
    });

    return [weightedLatSum / totalWeight, weightedLngSum / totalWeight];
  }, [locations]);

  // Center map on marker centroid when map is ready and markers are available
  useEffect(() => {
    if (!autoCenterMarkers || !map || !weightedMarkerCentroid || hasInitialCentered) {
      return;
    }

    map.whenReady(() => {
      if (map.getContainer() && weightedMarkerCentroid) {
        map.setView(weightedMarkerCentroid as [number, number], map.getZoom());
        setHasInitialCentered(true);
      }
    });
  }, [autoCenterMarkers, map, weightedMarkerCentroid, hasInitialCentered]);

  return [
    {
      locations,
      displayRoutes,
    },
    {
      toggleRoutes,
      zoomIn,
      zoomOut,
      centerVisibleMarkers,
    },
  ];
}

const { Provider, useHookContext } = createHookContext(useMap);

export { Provider as MapProvider, useHookContext as useMap };
