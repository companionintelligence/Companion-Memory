import { createContext, useContext, type ReactNode } from 'react';

import { useLocation, type Location } from 'react-router-dom';

const ForegroundLocationContext = createContext<Location | null>(null);

/** Set once, in App, to the location the router is on. */
export function ForegroundLocationProvider({
  location,
  children,
}: {
  location: Location;
  children: ReactNode;
}) {
  return <ForegroundLocationContext.Provider value={location}>{children}</ForegroundLocationContext.Provider>;
}

/**
 * Where the app really is. Settings opens over the page it was opened from (`backgroundLocation`). App renders that
 * page with the page's own location, so `useLocation()` inside it answers `/home` while Settings > App updates is on
 * screen. Outside App (tests, stories) it is `useLocation()`.
 */
export function useForegroundLocation(): Location {
  const routed = useLocation();

  return useContext(ForegroundLocationContext) ?? routed;
}
