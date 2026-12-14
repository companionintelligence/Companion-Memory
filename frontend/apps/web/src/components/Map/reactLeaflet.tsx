/**
 * The react-leaflet API this app uses, built on Leaflet directly.
 *
 * react-leaflet 5 is under the Hippocratic License 2.1, which this project
 * cannot ship. These components keep its names, props and lifecycle, so the map
 * code reads as it did. Each Leaflet object is made once, from the first
 * render's props. Later prop changes are applied to it in place, for the props
 * react-leaflet updated. A layer is added to the map with its component and
 * removed with it, and a layer's children render inside it, so a popup or
 * tooltip receives its content once Leaflet has built it.
 */
import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';

import L from 'leaflet';
import { createPortal } from 'react-dom';

type EventHandlers = L.LeafletEventHandlerFnMap;

interface EventedProps {
  eventHandlers?: EventHandlers;
}

type LayerProps = EventedProps & { attribution?: string };

export interface MarkerProps extends L.MarkerOptions, EventedProps {
  children?: ReactNode;
  position: L.LatLngExpression;
}

interface PopupProps extends L.PopupOptions, EventedProps {
  children?: ReactNode;
  position?: L.LatLngExpression;
}

interface TooltipProps extends L.TooltipOptions, EventedProps {
  children?: ReactNode;
  position?: L.LatLngExpression;
}

interface TileLayerProps extends L.TileLayerOptions, EventedProps {
  url: string;
}

interface PathProps extends L.InteractiveLayerOptions, EventedProps {
  pathOptions?: L.PathOptions;
}

interface CircleMarkerProps extends L.CircleMarkerOptions, PathProps {
  center: L.LatLngExpression;
  children?: ReactNode;
}

interface PolylineProps extends L.PolylineOptions, PathProps {
  children?: ReactNode;
  positions: L.LatLngExpression[] | L.LatLngExpression[][];
}

interface RectangleProps extends L.PathOptions, PathProps {
  bounds: L.LatLngBoundsExpression;
  children?: ReactNode;
}

interface MapContainerProps extends L.MapOptions {
  bounds?: L.LatLngBoundsExpression;
  boundsOptions?: L.FitBoundsOptions;
  children?: ReactNode;
  className?: string;
  id?: string;
  placeholder?: ReactNode;
  style?: CSSProperties;
  whenReady?: () => void;
}

interface LeafletContextValue {
  readonly map: L.Map;
  readonly overlayContainer?: L.Layer;
}

interface LeafletElement<T> {
  readonly instance: T;
  /** What the element's children render under: a layer with children becomes their `overlayContainer`. */
  readonly context: LeafletContextValue;
}

type Create<T, P> = (props: P, context: LeafletContextValue) => LeafletElement<T>;
type Update<T, P> = (instance: T, props: P, prevProps: P) => void;

const LeafletContext = createContext<LeafletContextValue | null>(null);

function useLeafletContext(): LeafletContextValue {
  const context = useContext(LeafletContext);

  if (context == null) {
    throw new Error('No context provided: useMap() can only be used in a descendant of <MapContainer>');
  }

  return context;
}

/**
 * `center`, `zoom`, `bounds` and the map options apply once, when the map is
 * made, as they did under react-leaflet. Move the map afterwards through the
 * instance from `useMap()`.
 */
export function MapContainer({
  bounds,
  boundsOptions,
  center,
  children,
  className,
  id,
  placeholder,
  style,
  whenReady,
  zoom,
  ...options
}: MapContainerProps) {
  const [context, setContext] = useState<LeafletContextValue | null>(null);
  const mapRef = useRef<L.Map | null>(null);

  const attachMap = (node: HTMLDivElement | null) => {
    if (node === null || mapRef.current !== null) {
      return;
    }

    const map = new L.Map(node, options);

    mapRef.current = map;

    if (center != null && zoom != null) {
      map.setView(center, zoom);
    } else if (bounds != null) {
      map.fitBounds(bounds, boundsOptions);
    }

    if (whenReady != null) {
      map.whenReady(whenReady);
    }

    setContext({ map });
  };

  useEffect(() => {
    return () => {
      context?.map.remove();
    };
  }, [context]);

  return (
    <div className={className} id={id} style={style} ref={attachMap}>
      {context ? <LeafletContext value={context}>{children}</LeafletContext> : (placeholder ?? null)}
    </div>
  );
}

export function useMap(): L.Map {
  return useLeafletContext().map;
}

export function useMapEvents(handlers: EventHandlers): L.Map {
  const map = useMap();

  useEffect(() => {
    map.on(handlers);

    return () => {
      map.off(handlers);
    };
  }, [map, handlers]);

  return map;
}

function useLeafletElement<T, P>(
  props: P,
  context: LeafletContextValue,
  create: Create<T, P>,
  update?: Update<T, P>,
): LeafletElement<T> {
  const [element] = useState(() => create(props, context));
  const previousProps = useRef(props);

  useEffect(() => {
    if (previousProps.current !== props) {
      update?.(element.instance, props, previousProps.current);
      previousProps.current = props;
    }
  });

  return element;
}

function useAttribution(map: L.Map, attribution: string | null | undefined) {
  const attributionRef = useRef(attribution);

  useEffect(() => {
    if (attribution !== attributionRef.current && map.attributionControl != null) {
      if (attributionRef.current != null) {
        map.attributionControl.removeAttribution(attributionRef.current);
      }

      if (attribution != null) {
        map.attributionControl.addAttribution(attribution);
      }
    }

    attributionRef.current = attribution;
  }, [map, attribution]);
}

function useEventHandlers(instance: L.Evented, handlers: EventHandlers | null | undefined) {
  const handlersRef = useRef<EventHandlers | null | undefined>(undefined);

  useEffect(() => {
    if (handlers != null) {
      instance.on(handlers);
    }

    handlersRef.current = handlers;

    return () => {
      if (handlersRef.current != null) {
        instance.off(handlersRef.current);
      }

      handlersRef.current = null;
    };
  }, [instance, handlers]);
}

function useLayerLifecycle(layer: L.Layer, context: LeafletContextValue) {
  useEffect(() => {
    context.map.addLayer(layer);

    return () => {
      context.map.removeLayer(layer);
    };
  }, [context, layer]);
}

function usePathOptions(path: L.Path, pathOptions: L.PathOptions | undefined) {
  const optionsRef = useRef<L.PathOptions | undefined>(undefined);

  useEffect(() => {
    if (pathOptions !== optionsRef.current) {
      const options = pathOptions ?? {};

      path.setStyle(options);
      optionsRef.current = options;
    }
  }, [path, pathOptions]);
}

function useLayer<T extends L.Layer, P extends LayerProps>(
  props: P,
  create: Create<T, P>,
  update?: Update<T, P>,
) {
  const context = useLeafletContext();
  const element = useLeafletElement(props, context, create, update);

  useAttribution(context.map, props.attribution);
  useEventHandlers(element.instance, props.eventHandlers);
  useLayerLifecycle(element.instance, context);

  return element;
}

function usePath<T extends L.Path, P extends PathProps>(
  props: P,
  create: Create<T, P>,
  update?: Update<T, P>,
) {
  const context = useLeafletContext();
  const element = useLeafletElement(props, context, create, update);

  useEventHandlers(element.instance, props.eventHandlers);
  useLayerLifecycle(element.instance, context);
  usePathOptions(element.instance, props.pathOptions);

  return element;
}

function renderChildren(children: ReactNode, context: LeafletContextValue) {
  return children == null ? null : <LeafletContext value={context}>{children}</LeafletContext>;
}

function createMarker(
  { position, ...options }: MarkerProps,
  context: LeafletContextValue,
): LeafletElement<L.Marker> {
  const marker = new L.Marker(position, options);

  return { instance: marker, context: { ...context, overlayContainer: marker } };
}

function updateMarker(marker: L.Marker, props: MarkerProps, prevProps: MarkerProps) {
  if (props.position !== prevProps.position) {
    marker.setLatLng(props.position);
  }

  if (props.icon != null && props.icon !== prevProps.icon) {
    marker.setIcon(props.icon);
  }

  if (props.zIndexOffset != null && props.zIndexOffset !== prevProps.zIndexOffset) {
    marker.setZIndexOffset(props.zIndexOffset);
  }

  if (props.opacity != null && props.opacity !== prevProps.opacity) {
    marker.setOpacity(props.opacity);
  }

  if (marker.dragging != null && props.draggable !== prevProps.draggable) {
    if (props.draggable === true) {
      marker.dragging.enable();
    } else {
      marker.dragging.disable();
    }
  }
}

function createCircleMarker(
  { center, ...options }: CircleMarkerProps,
  context: LeafletContextValue,
): LeafletElement<L.CircleMarker> {
  const marker = new L.CircleMarker(center, options);

  return { instance: marker, context: { ...context, overlayContainer: marker } };
}

function updateCircleMarker(marker: L.CircleMarker, props: CircleMarkerProps, prevProps: CircleMarkerProps) {
  if (props.center !== prevProps.center) {
    marker.setLatLng(props.center);
  }

  if (props.radius != null && props.radius !== prevProps.radius) {
    marker.setRadius(props.radius);
  }
}

function createPolyline(
  { positions, ...options }: PolylineProps,
  context: LeafletContextValue,
): LeafletElement<L.Polyline> {
  const polyline = new L.Polyline(positions, options);

  return { instance: polyline, context: { ...context, overlayContainer: polyline } };
}

function updatePolyline(polyline: L.Polyline, props: PolylineProps, prevProps: PolylineProps) {
  if (props.positions !== prevProps.positions) {
    polyline.setLatLngs(props.positions);
  }
}

function createRectangle(
  { bounds, ...options }: RectangleProps,
  context: LeafletContextValue,
): LeafletElement<L.Rectangle> {
  const rectangle = new L.Rectangle(bounds, options);

  return { instance: rectangle, context: { ...context, overlayContainer: rectangle } };
}

function updateRectangle(rectangle: L.Rectangle, props: RectangleProps, prevProps: RectangleProps) {
  if (props.bounds !== prevProps.bounds) {
    rectangle.setBounds(props.bounds);
  }
}

function createTileLayer(
  { url, ...options }: TileLayerProps,
  context: LeafletContextValue,
): LeafletElement<L.TileLayer> {
  return { instance: new L.TileLayer(url, options), context };
}

function updateTileLayer(layer: L.TileLayer, props: TileLayerProps, prevProps: TileLayerProps) {
  if (props.opacity != null && props.opacity !== prevProps.opacity) {
    layer.setOpacity(props.opacity);
  }

  if (props.zIndex != null && props.zIndex !== prevProps.zIndex) {
    layer.setZIndex(props.zIndex);
  }

  if (props.url !== prevProps.url) {
    layer.setUrl(props.url);
  }
}

function usePopupLifecycle(
  popup: L.Popup,
  context: LeafletContextValue,
  position: L.LatLngExpression | undefined,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    const { map, overlayContainer } = context;

    const onPopupOpen = (event: L.PopupEvent) => {
      if (event.popup === popup) {
        popup.update();
        setOpen(true);
      }
    };

    const onPopupClose = (event: L.PopupEvent) => {
      if (event.popup === popup) {
        setOpen(false);
      }
    };

    map.on({ popupopen: onPopupOpen, popupclose: onPopupClose });

    if (overlayContainer == null) {
      if (position != null) {
        popup.setLatLng(position);
      }

      popup.openOn(map);
    } else {
      overlayContainer.bindPopup(popup);
    }

    return () => {
      map.off({ popupopen: onPopupOpen, popupclose: onPopupClose });
      overlayContainer?.unbindPopup();
      map.removeLayer(popup);
    };
  }, [context, popup, position, setOpen]);
}

function useTooltipLifecycle(
  tooltip: L.Tooltip,
  context: LeafletContextValue,
  position: L.LatLngExpression | undefined,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    const container = context.overlayContainer;

    if (container == null) {
      return;
    }

    const onTooltipOpen = (event: L.TooltipEvent) => {
      if (event.tooltip === tooltip) {
        if (position != null) {
          tooltip.setLatLng(position);
        }

        tooltip.update();
        setOpen(true);
      }
    };

    const onTooltipClose = (event: L.TooltipEvent) => {
      if (event.tooltip === tooltip) {
        setOpen(false);
      }
    };

    container.on({ tooltipopen: onTooltipOpen, tooltipclose: onTooltipClose });
    container.bindTooltip(tooltip);

    return () => {
      container.off({ tooltipopen: onTooltipOpen, tooltipclose: onTooltipClose });

      // `_map` is private to Leaflet: unbinding is only valid while the layer is on a map.
      if ((container as unknown as { _map?: L.Map })._map != null) {
        container.unbindTooltip();
      }
    };
  }, [context, tooltip, position, setOpen]);
}

/**
 * Leaflet builds an overlay's content node when the overlay is added to the
 * map, so children render here only once it has opened and re-rendered.
 */
function renderOverlayContent(overlay: L.DivOverlay, children: ReactNode) {
  const node = (overlay as unknown as { _contentNode?: HTMLElement })._contentNode;

  return node ? createPortal(children, node) : null;
}

export const Marker = forwardRef<L.Marker, MarkerProps>(function Marker(props, ref) {
  const { instance, context } = useLayer(props, createMarker, updateMarker);

  useImperativeHandle(ref, () => instance);

  return renderChildren(props.children, context);
});

export const CircleMarker = forwardRef<L.CircleMarker, CircleMarkerProps>(function CircleMarker(props, ref) {
  const { instance, context } = usePath(props, createCircleMarker, updateCircleMarker);

  useImperativeHandle(ref, () => instance);

  return renderChildren(props.children, context);
});

export const Polyline = forwardRef<L.Polyline, PolylineProps>(function Polyline(props, ref) {
  const { instance, context } = usePath(props, createPolyline, updatePolyline);

  useImperativeHandle(ref, () => instance);

  return renderChildren(props.children, context);
});

export const Rectangle = forwardRef<L.Rectangle, RectangleProps>(function Rectangle(props, ref) {
  const { instance, context } = usePath(props, createRectangle, updateRectangle);

  useImperativeHandle(ref, () => instance);

  return renderChildren(props.children, context);
});

export const TileLayer = forwardRef<L.TileLayer, TileLayerProps>(function TileLayer(props, ref) {
  const { instance } = useLayer(props, createTileLayer, updateTileLayer);

  useImperativeHandle(ref, () => instance);

  return null;
});

export const Popup = forwardRef<L.Popup, PopupProps>(function Popup(props, ref) {
  const context = useLeafletContext();
  const [isOpen, setOpen] = useState(false);
  const [popup] = useState(() => new L.Popup(props, context.overlayContainer));

  useEventHandlers(popup, props.eventHandlers);
  usePopupLifecycle(popup, context, props.position, setOpen);
  useImperativeHandle(ref, () => popup);

  useEffect(() => {
    if (isOpen) {
      popup.update();
    }
  }, [popup, isOpen, props.children]);

  return renderOverlayContent(popup, props.children);
});

export const Tooltip = forwardRef<L.Tooltip, TooltipProps>(function Tooltip(props, ref) {
  const context = useLeafletContext();
  const [isOpen, setOpen] = useState(false);
  const [tooltip] = useState(() => new L.Tooltip(props, context.overlayContainer));

  useEventHandlers(tooltip, props.eventHandlers);
  useTooltipLifecycle(tooltip, context, props.position, setOpen);
  useImperativeHandle(ref, () => tooltip);

  useEffect(() => {
    if (isOpen) {
      tooltip.update();
    }
  }, [tooltip, isOpen, props.children]);

  return renderOverlayContent(tooltip, props.children);
});
