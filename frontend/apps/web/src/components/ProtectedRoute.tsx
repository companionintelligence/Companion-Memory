import { Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { deviceAppOutdated, isNativePlatform, LoadingPage, subscribeApiKey } from '@ci/common';
import { Navigate, useLocation } from 'react-router-dom';

import { DeviceAppOutdated } from '@/components/DeviceAppOutdated';
import { MemoryUnreachable } from '@/components/MemoryUnreachable';
import { useAuth, useCurrentUser } from '@/hooks';

export function ProtectedRoute({
  children,
  fallback = <LoadingPage />,
}: {
  children: ReactNode;
  /**
   * What shows while the page's own code downloads. Routes are lazy and the
   * router runs without transitions (see App.tsx), so a first visit always
   * shows this. The Memory hub passes the section's skeleton, so a tab does
   * not flash a spinner under its strip first (MemoryHubRoute).
   */
  fallback?: ReactNode;
}) {
  const location = useLocation();
  const [
    { expired, loading: authLoading, authToken, authenticated, unreachable: sessionUnreachable },
    { refresh },
  ] = useAuth();
  const { user, loading: userLoading, unreachable: profileUnreachable, refetch } = useCurrentUser();
  const [triedRecover, setTriedRecover] = useState(false);
  // Once the signed-in app has been shown, a later `me` refetch must not swap
  // this route for the loader or the login redirect. That unmounts onboarding
  // and the welcome typing starts over when the profile comes back.
  const shown = useRef(false);
  const canRecover = typeof refresh === 'function';
  // A previously-seen access token means this browser HAD a session that then
  // aged out — worth one silent `refresh()` attempt. A plain visitor who never
  // authenticated (authToken always null) must not trigger it: a failed
  // refresh() writes the 401 into useAuth's `error`, which LoginPage renders as
  // a destructive alert, turning an ordinary "please sign in" into a spurious
  // failure message.
  const hadSession = authToken != null;

  useEffect(() => {
    if (!expired) {
      setTriedRecover(false);
    }
  }, [expired]);

  useEffect(() => {
    if (authLoading || userLoading || !expired || !canRecover || !hadSession || triedRecover) {
      return;
    }

    let cancelled = false;

    void refresh().finally(() => {
      if (!cancelled) {
        setTriedRecover(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [expired, canRecover, hadSession, triedRecover, refresh, authLoading, userLoading]);

  // Signed in with a key nothing can be sent for (Memory or this app is too old for tokens). Ahead
  // of the loader and the sign-in redirect: the profile cannot load without a credential, and
  // signing in again would only mint another key the same Memory cannot trade.
  const outdated = useSyncExternalStore(subscribeApiKey, deviceAppOutdated, deviceAppOutdated);

  const recovering = expired && canRecover && hadSession && !triedRecover;
  const blocking = (authLoading || userLoading) && !user;

  if (!blocking && !recovering && user && !expired) {
    shown.current = true;
  }

  if (outdated) {
    return <DeviceAppOutdated outdated={outdated} />;
  }

  if (!shown.current && (blocking || recovering)) {
    return <LoadingPage />;
  }

  // A phone session stays valid when `me` blips to empty (no JWT to expire).
  // Sending that through the signed-out redirect reloads onboarding.
  if ((expired || !user) && !(shown.current && !expired)) {
    // Memory did not answer for the session or the profile. That is an outage, not a
    // sign-out: say so, and let the retries in useAuth and useCurrentUser bring the page
    // back, instead of sending a signed-in person to Log In. Checked here, after the
    // `shown` guard, so a page already on screen stays mounted through a `me` blip. It
    // includes a token that ran out while the session check went unanswered: Log In
    // would send a known user straight back here, and round again.
    if (sessionUnreachable || (profileUnreachable && !user)) {
      return (
        <MemoryUnreachable
          // `authenticated` is a token or, on a phone, the API key that leaves `authToken` empty.
          signedIn={authenticated || user != null}
          onRetry={() => {
            // The session first: a profile asked for with an expired token fails again.
            if (sessionUnreachable) {
              if (canRecover) {
                void refresh();
              }
            } else {
              void refetch?.();
            }
          }}
        />
      );
    }

    return (
      <Navigate
        to={isNativePlatform() ? '/device-connect' : '/login'}
        state={{
          // Preserve only the fixed, data-free activity entry point. Do not
          // forward arbitrary location fragments through a sign-in redirect.
          from:
            location.pathname === '/memory/places' && location.hash === '#activities'
              ? '/memory/places#activities'
              : location.pathname + location.search,
        }}
        replace
      />
    );
  }

  return <Suspense fallback={fallback}>{children}</Suspense>;
}
