import { Suspense } from 'react';

import { LoadingPage, Portal, useDeviceLayout } from '@ci/common';
import { Outlet } from 'react-router-dom';

import { AnimatedBackground } from '@/components/AnimatedBackground';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { AppToaster } from '@/components/AppToaster';
import { DesktopAppClosedBanner } from '@/components/DesktopAppClosed/DesktopAppClosedBanner';
import { DesktopUpdateReminder } from '@/components/DesktopUpdate/DesktopUpdateReminder';
import { GettingStartedBanner } from '@/components/GettingStarted/GettingStartedBanner';
import { MemoryContractStrip } from '@/components/MemoryContractStrip/MemoryContractStrip';
import { MemorySignInEndedBanner } from '@/components/MemorySignInEnded/MemorySignInEndedBanner';
import { OutboxCapacityBanner } from '@/components/OutboxCapacity/OutboxCapacityBanner';
import { useBackground } from '@/components/ThemePicker';
import { UnsyncedImportsBanner } from '@/components/UnsyncedImports/UnsyncedImportsBanner';
import { useCurrentUser } from '@/hooks';
import { isGettingStartedActive } from '@/lib/gettingStarted';

import { MobileNavigation } from './MobileNavigation/MobileNavigation';
import { MobileTopBar } from './MobileNavigation/MobileTopBar';
import { PowerRailProvider } from './PowerRailContext';
import { PowerRailToggle } from './PowerRailToggle';
import { PrimaryNavigation } from './PrimaryNavigation';
import { SecondaryNavigation } from './SecondaryNavigation';

export function Main() {
  const { isMobile } = useDeviceLayout();
  const { glowEnabled } = useBackground();
  const { user } = useCurrentUser();
  const gettingStartedActive = isGettingStartedActive(user?.id);

  const notices = (
    <>
      <MemoryContractStrip />
      <MemorySignInEndedBanner />
      <OutboxCapacityBanner />
      <DesktopAppClosedBanner />
      <GettingStartedBanner />
      <UnsyncedImportsBanner suppressed={gettingStartedActive} />
    </>
  );
  const overlay = (
    <Portal id="overlay-modal" className="pointer-events-none fixed inset-0 z-50 empty:hidden" />
  );

  // Keep the same route ancestry when a rotation changes the navigation.
  // Unmounting Places ends its private Scan review, just as leaving the route
  // should. On a phone the desktop grid and column produce no layout boxes.
  return (
    <PowerRailProvider variant={isMobile ? 'overlay' : 'dock'}>
      {!isMobile && (
        <>
          {/* First focusable desktop control. Fixed when focused so it never moves the grid. */}
          <a
            href="#main-content"
            className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-lg focus:ring-2 focus:ring-ring"
          >
            Skip to content
          </a>
          {glowEnabled ? <AnimatedBackground /> : null}
        </>
      )}
      {/* Keep notifications above portaled desktop sheets and outside the
          column the mobile drawer makes inert. */}
      <AppToaster />
      <DesktopUpdateReminder />
      <div
        className={
          isMobile ? 'contents' : 'relative z-10 grid h-lvh min-h-0 grid-cols-[auto_1fr] grid-rows-[auto_1fr]'
        }
      >
        {!isMobile && (
          <>
            {/* Align the mark with the drawer's own inset and center it in the header row. */}
            <div className="flex items-center bg-secondary">
              <PowerRailToggle />
            </div>
            <div className="bg-secondary/20 border-b border-b-secondary/90">
              <PrimaryNavigation />
            </div>
            <SecondaryNavigation />
          </>
        )}
        <div className={isMobile ? 'contents' : 'overflow-hidden min-w-0 min-h-0 flex flex-col'}>
          {!isMobile && notices}
          {/* The phone's top padding is the status-bar tap target. The drawer
              makes each sibling in this column inert, including the notices. */}
          <div
            className={
              isMobile
                ? 'flex h-[var(--vv-height,100dvh)] max-h-[var(--vv-height,100dvh)] flex-col pt-[var(--safe-area-top)]'
                : 'flex flex-row h-full min-h-0'
            }
          >
            {isMobile ? (
              <>
                <MobileTopBar />
                {notices}
              </>
            ) : (
              <Portal id="tertiary-navigation" className="h-full" />
            )}
            <main
              id="main-content"
              tabIndex={-1}
              className={
                isMobile ? 'flex-1 min-w-0 overflow-hidden min-h-0 relative' : 'flex-1 min-w-0 relative'
              }
            >
              {/* Only the page can suspend or fail. Navigation and the overlay stay usable. */}
              <Suspense fallback={<LoadingPage />}>
                <AppErrorBoundary>
                  <Outlet />
                </AppErrorBoundary>
                <Portal id="content-modal" className="absolute inset-0 empty:hidden" />
              </Suspense>
            </main>
            {isMobile && <MobileNavigation />}
            {isMobile && overlay}
          </div>
        </div>
        {!isMobile && overlay}
      </div>
    </PowerRailProvider>
  );
}
