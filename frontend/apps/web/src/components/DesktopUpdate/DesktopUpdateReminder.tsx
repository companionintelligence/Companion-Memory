import { useCallback, useEffect, useRef } from 'react';

import { useDeviceLayout } from '@ci/common';
import { toast } from '@ci/shadcn';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { APP_UPDATES_PATH, useDesktopUpdate } from '@/hooks/useDesktopUpdate';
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
 * Settings > App updates shows the same things, so none of them shows over that page.
 */
export function DesktopUpdateReminder() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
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

  const update = status?.update;
  const remind =
    update != null &&
    update.canInstall &&
    status?.reminders === true &&
    status.progress == null &&
    !onSettingsPage;

  useEffect(() => {
    if (!remind || !update || remindedVersion() === update.version) {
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
            void start();
          }}
        />
      ),
      { id: REMINDER_TOAST_ID, duration: Infinity },
    );
  }, [remind, update, start]);

  const progress = status?.progress;
  const asksForPassword = update?.asksForPassword ?? false;

  useEffect(() => {
    if (running && progress && !onSettingsPage) {
      toast.custom(
        () => <DesktopUpdateProgressCard progress={progress} asksForPassword={asksForPassword} />,
        {
          id: PROGRESS_TOAST_ID,
          duration: Infinity,
        },
      );
    } else {
      toast.dismiss(PROGRESS_TOAST_ID);
    }
  }, [running, progress, asksForPassword, onSettingsPage]);

  // Only a failure this window watched happen: an older one stays in the status until the next check, and saying
  // it again on every page load would be noise. Settings > App updates keeps showing it.
  const error = progress?.error ?? null;
  useEffect(() => {
    if (running) {
      wasRunning.current = true;

      return;
    }

    if (wasRunning.current && error && !onSettingsPage) {
      toast.error(t('DESKTOP_UPDATE_FAILED_TOAST'), {
        description: error,
        action: { label: t('DESKTOP_UPDATE_OPEN_SETTINGS'), onClick: openSettings },
      });
    }

    wasRunning.current = false;
  }, [running, error, onSettingsPage, openSettings, t]);

  useEffect(
    () => () => {
      toast.dismiss(PROGRESS_TOAST_ID);
    },
    [],
  );

  return null;
}
