import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import L from 'leaflet';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAP_IMAGERY_ATTRIBUTION, Map } from './Map';
import { MapAttribution } from './MapAttribution';
import { isTilePath, saveImagery } from './mapImagery';

const key = 'memory.map.imagery.v1';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(key);
});

function map() {
  return (
    <>
      <Map center={[1, 2]} attributionControl={false}>
        <Map.Marker position={[1, 2]} />
      </Map>
      <MapAttribution />
    </>
  );
}

describe('MapAttribution', () => {
  it('renders pins without creating any tile layers before consent and credits Esri only when used', async () => {
    const onAdd = vi.spyOn(L.TileLayer.prototype, 'onAdd');
    const { unmount } = render(map());
    const credit = screen.getByTestId('map-attribution');
    expect(credit).toHaveClass('shrink-0', 'text-[8px]');
    expect(credit).toHaveTextContent('Imagery off');
    expect(credit).not.toHaveTextContent(MAP_IMAGERY_ATTRIBUTION);
    expect(screen.getByRole('link', { name: 'Leaflet' })).toHaveAttribute('href', 'https://leafletjs.com');
    await waitFor(() => expect(document.querySelector('.custom-map-marker')).not.toBeNull());
    expect(onAdd).not.toHaveBeenCalled();
    expect(document.querySelector('img.leaflet-tile')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Enable Esri imagery' }));
    expect(credit).toHaveTextContent(`Leaflet | ${MAP_IMAGERY_ATTRIBUTION}`);
    expect(onAdd).toHaveBeenCalledOnce();
    expect(document.querySelector('img.leaflet-tile')).toHaveAttribute(
      'src',
      expect.stringContaining('https://server.arcgisonline.com/'),
    );
    unmount();

    render(map());
    expect(onAdd).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Turn imagery off' }));
    expect(document.querySelector('img.leaflet-tile')).toBeNull();
    expect(document.querySelector('.custom-map-marker')).not.toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('switches to a same-origin service without contacting Esri, then honors another tab turning it off', () => {
    render(map());
    act(() => {
      saveImagery('/tiles/world');
    });
    const images = document.querySelectorAll('img.leaflet-tile');
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) {
      expect(image.getAttribute('src')).toMatch(/^\/tiles\/world\/\d+\/\d+\/\d+\.png$/);
    }

    expect(screen.getByTestId('map-attribution')).toHaveTextContent('Imagery from this site');
    localStorage.removeItem(key);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    expect(document.querySelector('img.leaflet-tile')).toBeNull();
  });

  it('fails closed with invalid storage or when browser storage is blocked', () => {
    localStorage.setItem(key, '//external.example');
    const onAdd = vi.spyOn(L.TileLayer.prototype, 'onAdd');
    render(map());
    expect(onAdd).not.toHaveBeenCalled();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('unavailable');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Enable Esri imagery' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save');
    expect(onAdd).not.toHaveBeenCalled();
  });

  it.each([
    '//example.org',
    '/\\example.org',
    'https://example.org',
    '/path/../other',
    '/x?token=1',
    '/x%2fy',
    '/x/{s}',
  ])('rejects unsafe XYZ path %s', (path) => {
    expect(isTilePath(path)).toBe(false);
  });
});
