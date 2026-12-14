import { createRef } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import L from 'leaflet';
import { describe, expect, it, vi } from 'vitest';

import { MapContainer, Marker, Polyline, Popup, useMap } from './reactLeaflet';

const MAP_SIZE = { height: '200px', width: '200px' };

function captureMap() {
  const captured: { map?: L.Map } = {};

  function Capture() {
    captured.map = useMap();

    return null;
  }

  return { captured, Capture };
}

describe('MapContainer', () => {
  it('applies its centre and zoom once, when the map is made', () => {
    const { captured, Capture } = captureMap();
    const { rerender } = render(
      <MapContainer center={[37.77, -122.42]} zoom={5} style={MAP_SIZE}>
        <Capture />
      </MapContainer>,
    );
    const map = captured.map as L.Map;

    expect(map.getZoom()).toBe(5);

    act(() => {
      map.setView([10, 10], 3);
    });
    rerender(
      <MapContainer center={[1, 1]} zoom={9} style={MAP_SIZE}>
        <Capture />
      </MapContainer>,
    );

    expect(captured.map).toBe(map);
    expect(map.getZoom()).toBe(3);
  });

  it('throws when useMap is read outside a MapContainer', () => {
    const { Capture } = captureMap();

    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() => render(<Capture />)).toThrow('No context provided');
  });
});

describe('Marker', () => {
  it('renders its popup into the popup once the marker is clicked', () => {
    const onClick = vi.fn();

    const { container } = render(
      <MapContainer center={[37.77, -122.42]} zoom={13} style={MAP_SIZE}>
        <Marker
          position={[37.77, -122.42]}
          icon={L.divIcon({ className: 'pin-under-test' })}
          eventHandlers={{ click: onClick }}
        >
          <Popup>
            <span>Popup body</span>
          </Popup>
        </Marker>
      </MapContainer>,
    );

    expect(screen.queryByText('Popup body')).toBeNull();

    fireEvent.click(container.querySelector('.pin-under-test') as Element);

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Popup body')).toBeInTheDocument();
  });
});

describe('Polyline', () => {
  it('moves in place when its positions change', () => {
    const polyline = createRef<L.Polyline>();
    const { rerender } = render(
      <MapContainer center={[0, 0]} zoom={1} style={MAP_SIZE}>
        <Polyline
          ref={polyline}
          positions={[
            [0, 0],
            [1, 1],
          ]}
        />
      </MapContainer>,
    );
    const instance = polyline.current;

    rerender(
      <MapContainer center={[0, 0]} zoom={1} style={MAP_SIZE}>
        <Polyline
          ref={polyline}
          positions={[
            [0, 0],
            [2, 2],
          ]}
        />
      </MapContainer>,
    );

    expect(polyline.current).toBe(instance);
    expect(instance?.getLatLngs()).toEqual([L.latLng(0, 0), L.latLng(2, 2)]);
  });
});
