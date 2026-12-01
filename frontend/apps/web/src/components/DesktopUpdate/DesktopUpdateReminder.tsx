import { useCallback, useEffect, useRef } from 'react';

import { useDeviceLayout } from '@ci/common';
import { toast } from '@ci/shadcn';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { APP_UPDATES_PATH, useDesktopUpdate } from '@/hooks/useDesktopUpdate';
import { useForegroundLocation } from '@/hooks/useForegroundLocation';
import { settingsSectionTarget } from '@/layouts/Main/SecondaryNavigation/selfSections';

import { DesktopUpdateProgressCard, DesktopUpdateReminderCard } from './DesktopUpdateCards';

export const REMINDER_TOAST_ID = 'desktop-update-reminder';
export const PROGRESS_TOAST_ID = 'desktop-update-progress';

/** The version the reminder was last shown for. Kept in this window's storage: once per version, not per open. */
export const REMINDED_VERSION_KEY = 'memory.desktopUpdate.remindedVersion';

function remindedVersion(): string | null {
  try {
    return window.localStorage.getItem(REMINDED_VERSION_KEY);
  } catch {
    return null;
  }
}

/** Whether a reminder is up, whichever mount of the component raised it. Only this component raises one. */
function reminderOnScreen(): boolean {
  return toast.getToasts().some((shown) => shown.id === REMINDER_TOAST_ID);
}

function rememberReminded(version: string): void {
  try {
    window.localStorage.setItem(REMINDED_VERSION_KEY, version);
  } catch {
    // Storage unavailable: the reminder may show again next time, which is harmless.
  }
}

/**
 * Memory Desktop's update, outside Settings: a reminder once per version when one is ready ("Later" or "Update
 * now"), the progress card while it gets ready, and a message when it fails. Also takes the window to Settings > App
 * updates when the person chose "Update to" in the tray. Renders nothing itself: it raises toasts, and does nothing
 * outside Memory Desktop.
 *
 * Settings > App updates shows the same things, so none of them shows over that page: a reminder already up when the
 * person opens it goes away, as it does once the update is no longer on offer.
 */
export function DesktopUpdateReminder() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Not useLocation(): Main, where this is mounted, is the page Settings opens over and is routed with that page's
  // location. Settings > App updates would never be the page it saw.
  const location = useForegroundLocation();
  const { isMobile } = useDeviceLayout();
  const openSettings = useCallback(() => {
    // Already in Settings: switch section and keep the page behind it, as the section links do.
    if (location.pathname.startsWith('/settings')) {
      navigate(APP_UPDATES_PATH, { state: location.state });

      return;
    }

    const target = settingsSectionTarget('app-updates', isMobile, location) ?? { to: APP_UPDATES_PATH };
    navigate(target.to, { state: target.state });
  }, [navigate, location, isMobile]);
  const { status, running, start } = useDesktopUpdate({ onOpenSettings: openSettings });
  const onSettingsPage = location.pathname.endsWith(APP_UPDATES_PATH);
  const wasRunning = useRef(false);
  // The reminder toast outlives the render that raised it, so it reaches the current location through this.
  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;

  const update = status?.update;
  const remind =
    update != null &&
    update.canInstall &&
    status?.reminders === true &&
    status.progress == null &&
    !onSettingsPage;

  // Until the status has arrived, nothing says the reminder stopped applying.
  const statusKnown = status != null;

  useEffect(() => {
    // Raised on another page, it outlived the moment it stopped applying: over Settings > App updates (which says
    // the same) and after a later check took the update off offer. Sonner's store says whether one is up, not a ref.
    // Main mounts this component again when the window crosses the phone width. The toast outlives that.
    if (!remind) {
      if (statusKnown && reminderOnScreen()) {
        toast.dismiss(REMINDER_TOAST_ID);
      }

      return;
    }

    if (!update || remindedVersion() === update.version) {
      return;
    }

    rememberReminded(update.version);
    toast.custom(
      (id) => (
        <DesktopUpdateReminderCard
          version={update.version}
          onLater={() => toast.dismiss(id)}
          onUpdate={() => {
            toast.dismiss(id);
            // The reminder is gone by now, so a refusal (another update already running, a Memory Desktop
            // that can't be reached) needs a toast of its own or the click looks like it did nothing.
            void start().then((error) => {
              if (error) {
                toast.error(t('DESKTOP_UPDATE_FAILED_TOAST'), {
                  description: error,
                  action: {
                    label: t('DESKTOP_UPDATE_OPEN_SETTINGS'),
                    onClick: () => openSettingsRef.current(),
                  },
                });
              }
            });
          }}
        />
      ),
      { id: REMINDER_TOAST_ID, duration: Infinity },
    );
  }, [remind, statusKnown, update, start, t]);

  const progress = status?.progress;
  const asksForPassword = update?.asksForPassword ?? false;

  // Whether the progress card on screen is this component's. Only then does it take it away: a dismiss on mount,
  // before the status has arrived, could otherwise race the card the status raises a moment later.
  const progressShown = useRef(false);

  useEffect(() => {
    if (running && progress && !onSettingsPage) {
      progressShown.current = true;
      toast.custom(
        () => <DesktopUpdateProgressCard progress={progress} asksForPassword={asksForPassword} />,
        {
          id: PROGRESS_TOAST_ID,
          duration: Infinity,
        },
      );
    } else if (progressShown.current) {
      progressShown.current = false;
      toast.dismiss(PROGRESS_TOAST_ID);
    }
  }, [running, progress, asksForPassword, onSettingsPage]);

  // Only a failure this window watched happen: an older one stays in the status until the next check, and saying
  // it again on every page load would be noise. Settings > App updates keeps showing it.
  const error = progress?.error ?? null;
  // A failure at the restart comes after the install: the new version is on disk.
  const installedNotRestarted = progress?.phase === 'restart';
  useEffect(() => {
    if (running) {
      wasRunning.current = true;

      return;
    }

    if (wasRunning.current && error && !onSettingsPage) {
      toast.error(
        t(installedNotRestarted ? 'DESKTOP_UPDATE_NOT_RESTARTED_TITLE' : 'DESKTOP_UPDATE_FAILED_TOAST'),
        {
          description: error,
          action: { label: t('DESKTOP_UPDATE_OPEN_SETTINGS'), onClick: openSettings },
        },
      );
    }

    wasRunning.current = false;
  }, [running, error, installedNotRestarted, onSettingsPage, openSettings, t]);

  useEffect(
    () => () => {
      if (progressShown.current) {
        progressShown.current = false;
        toast.dismiss(PROGRESS_TOAST_ID);
      }
    },
    [],
  );

  return null;
}
