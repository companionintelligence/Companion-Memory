import { useSyncExternalStore } from 'react';

export const MAP_IMAGERY_ATTRIBUTION =
  'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community';

const KEY = 'memory.map.imagery.v1';
const CHANGE = 'memory-map-imagery-changed';

export type ImagerySource = 'off' | 'esri' | `/${string}`;

// Allow an owner-provided XYZ service behind the same origin as Memory.
// No credentials, protocol-relative URLs, dot segments, tokens or templates.
export function isTilePath(path: string): path is `/${string}` {
  return path.length <= 256 && /^(?:\/[a-zA-Z0-9_-]+)+$/.test(path);
}

export function tileOptions(source: ImagerySource) {
  if (source === 'esri') {
    return {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      attribution: MAP_IMAGERY_ATTRIBUTION,
    };
  }

  if (isTilePath(source)) {
    return { url: `${source}/{z}/{x}/{y}.png`, attribution: 'Imagery from this site' };
  }

  return null;
}

function readSource(): ImagerySource {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw && (raw === 'esri' || isTilePath(raw))) {
      return raw;
    }
  } catch {
    // Storage unavailable. Keep the pins and routes without a tile layer.
  }

  return 'off';
}

export function saveImagery(source: ImagerySource): boolean {
  try {
    if (source === 'off') {
      localStorage.removeItem(KEY);
    } else if (source === 'esri' || isTilePath(source)) {
      localStorage.setItem(KEY, source);
    } else {
      return false;
    }
  } catch {
    return false;
  } finally {
    window.dispatchEvent(new Event(CHANGE));
  }

  return readSource() === source;
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE, onChange);
  window.addEventListener('storage', onChange);

  return () => {
    window.removeEventListener(CHANGE, onChange);
    window.removeEventListener('storage', onChange);
  };
}

export function useMapImagery(): ImagerySource {
  return useSyncExternalStore(subscribe, readSource, () => 'off');
}
