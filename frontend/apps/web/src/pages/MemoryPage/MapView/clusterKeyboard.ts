import type L from 'leaflet';

/** Bridge Leaflet's two sibling panes. Keep normal Tab order and pointer behavior. */
export function attachClusterKeyboard(marker: L.Marker, count: number) {
  let icon: HTMLElement | undefined;
  let popup: HTMLElement | undefined;
  let keyboardOpen = false;
  const label = `${count.toLocaleString()} pins`;

  function onIconKey(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || (event.key !== 'Enter' && event.key !== ' ')) {
      return;
    }

    // Suppress Leaflet's Enter keypress and Space's default page scroll.
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) {
      keyboardOpen = true;
      if (!marker.isPopupOpen()) {
        marker.openPopup();
      }

      popup?.focus({ preventScroll: true });
    }
  }

  function onPopupKey(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      marker.closePopup();
      icon?.focus({ preventScroll: true });
    }
  }

  function detachPopup() {
    popup?.removeEventListener('keydown', onPopupKey);
    popup = undefined;
    icon?.setAttribute('aria-expanded', 'false');
  }

  function onOpen() {
    detachPopup();
    popup = marker.getPopup()?.getElement();
    if (!popup) {
      return;
    }

    popup.tabIndex = -1;
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', label);
    popup.addEventListener('keydown', onPopupKey);
    icon?.setAttribute('aria-expanded', 'true');
  }

  function onClose() {
    const restore = keyboardOpen && popup?.contains(document.activeElement);
    keyboardOpen = false;
    detachPopup();
    if (restore) {
      icon?.focus({ preventScroll: true });
    }
  }

  function detachIcon() {
    icon?.removeEventListener('keydown', onIconKey);
    icon = undefined;
  }

  function onAdd() {
    detachIcon();
    icon = marker.getElement();
    icon?.setAttribute('aria-label', label);
    icon?.setAttribute('aria-haspopup', 'dialog');
    icon?.setAttribute('aria-expanded', String(marker.isPopupOpen()));
    icon?.addEventListener('keydown', onIconKey);
    if (marker.isPopupOpen()) {
      onOpen();
    }
  }

  marker.on('add', onAdd);
  marker.on('remove', detachIcon);
  marker.on('popupopen', onOpen);
  marker.on('popupclose', onClose);
  onAdd();

  return () => {
    marker.off('add', onAdd);
    marker.off('remove', detachIcon);
    marker.off('popupopen', onOpen);
    marker.off('popupclose', onClose);
    detachPopup();
    detachIcon();
  };
}
