import L from 'leaflet';
import { afterEach, describe, expect, it } from 'vitest';

import { attachClusterKeyboard } from './clusterKeyboard';

function fixture() {
  const container = document.body.appendChild(document.createElement('div'));
  const map = L.map(container, { center: [0, 0], zoom: 3, zoomAnimation: false, fadeAnimation: false });
  const marker = L.marker([0, 0], { icon: L.divIcon(), autoPanOnFocus: false });
  const content = document.createElement('button');
  content.textContent = 'First event';
  marker.bindPopup(content, { autoPan: false });
  const detach = attachClusterKeyboard(marker, 9045);
  marker.addTo(map);

  return { map, marker, content, detach };
}

function press(element: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  element.dispatchEvent(event);

  return event.defaultPrevented;
}

describe('cluster keyboard navigation', () => {
  afterEach(() => document.body.replaceChildren());

  it.each(['Enter', ' '])('opens with %j and returns to the trigger on Escape', (key) => {
    const { map, marker, content, detach } = fixture();

    try {
      const icon = marker.getElement()!;
      icon.focus();
      expect(icon).toHaveAccessibleName(`${(9045).toLocaleString()} pins`);
      expect(icon).toHaveAttribute('aria-haspopup', 'dialog');
      expect(icon).toHaveAttribute('aria-expanded', 'false');
      expect(press(icon, key)).toBe(true);
      const popup = marker.getPopup()!.getElement()!;
      expect(popup).toHaveFocus();
      expect(popup).toHaveAttribute('role', 'dialog');
      expect(icon).toHaveAttribute('aria-expanded', 'true');
      content.focus();
      expect(press(content, 'Escape')).toBe(true);
      expect(marker.isPopupOpen()).toBe(false);
      expect(icon).toHaveFocus();
      expect(icon).toHaveAttribute('aria-expanded', 'false');
    } finally {
      detach();
      map.remove();
    }
  });

  it('ignores modified and repeated keys, rebinds on re-add, and detaches without leaving listeners', () => {
    const { map, marker, detach } = fixture();

    try {
      const old = marker.getElement()!;
      expect(press(old, 'Enter', { ctrlKey: true })).toBe(false);
      press(old, ' ', { repeat: true });
      expect(marker.isPopupOpen()).toBe(false);
      marker.remove();
      marker.addTo(map);
      expect(press(old, ' ')).toBe(false);
      const icon = marker.getElement()!;
      press(icon, ' ');
      expect(marker.isPopupOpen()).toBe(true);
      detach();
      marker.closePopup();
      expect(press(icon, ' ')).toBe(false);
      expect(marker.isPopupOpen()).toBe(false);
    } finally {
      map.remove();
    }
  });

  it('does not take focus when a pointer or script opens a group', () => {
    const { map, marker, detach } = fixture();
    try {
      const outside = document.body.appendChild(document.createElement('button'));
      outside.focus();
      marker.openPopup();
      expect(outside).toHaveFocus();
      marker.closePopup();
      expect(outside).toHaveFocus();
    } finally {
      detach();
      map.remove();
    }
  });
});
