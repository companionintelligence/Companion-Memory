import { useCallback, useEffect, useRef, useState } from 'react';

import {
  checkDesktopUpdate,
  getDesktopUpdate,
  isTauriPlatform,
  onDesktopUpdate,
  setDesktopUpdateReminders,
  startDesktopUpdate,
  type DesktopUpdateStatus,
} from '@ci/common';

/** How often the page asks how a running update is going. Memory Desktop sends an event only when its phase changes. */
export const UPDATE_POLL_MS = 1000;

/** Where Settings > App updates lives in the desktop window. */
export const APP_UPDATES_PATH = '/settings/app-updates';

export interface DesktopUpdate {
  /** Null outside Memory Desktop, and in a Memory Desktop that can't update itself. */
  status: DesktopUpdateStatus | null;
  /** False until Memory Desktop has answered once (or turned out not to be there). */
  loaded: boolean;
  /** An update is running: started, not finished, not failed. */
  running: boolean;
  /** Each action resolves with what Memory Desktop refused it with, or null when it went through. */
  check: () => Promise<string | null>;
  start: () => Promise<string | null>;
  setReminders: (enabled: boolean) => Promise<string | null>;
  /** What a check, a start or the reminder setting failed with, when Memory Desktop refused. */
  actionError: string | null;
}

export function isUpdateRunning(status: DesktopUpdateStatus | null): boolean {
  return status?.progress != null && status.progress.error == null;
}

function messageOf(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }

  return error instanceof Error ? error.message : String(error);
}

/**
 * Memory Desktop's updates (`frontend/apps/desktop/src-tauri/src/app_update.rs`): what the last check found, a
 * running update's progress, and the actions. Reads what Memory Desktop already knows when it mounts, follows the
 * `companion-desktop-update` event it sends on every change, and polls once a second while an update runs.
 * `onOpenSettings` is called when the person chose "Update to" in the tray.
 */
export function useDesktopUpdate({ onOpenSettings }: { onOpenSettings?: () => void } = {}): DesktopUpdate {
  const [status, setStatus] = useState<DesktopUpdateStatus | null>(null);
  const [loaded, setLoaded] = useState(!isTauriPlatform());
  const [actionError, setActionError] = useState<string | null>(null);
  const running = isUpdateRunning(status);
  // A ref, so a caller that makes a new callback on each render (one that reads the location) doesn't resubscribe.
  const openSettingsRef = useRef(onOpenSettings);
  openSettingsRef.current = onOpenSettings;

  useEffect(() => {
    if (!isTauriPlatform()) {
      return;
    }

    let cancelled = false;

    void getDesktopUpdate().then((next) => {
      if (!cancelled) {
        setStatus(next);
        setLoaded(true);
      }
    });

    const unsubscribe = onDesktopUpdate((next, openSettings) => {
      setStatus(next);
      setLoaded(true);

      if (openSettings) {
        openSettingsRef.current?.();
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!running) {
      return;
    }

    const timer = window.setInterval(() => {
      void getDesktopUpdate().then((next) => {
        if (next) {
          setStatus(next);
        }
      });
    }, UPDATE_POLL_MS);

    return () => window.clearInterval(timer);
  }, [running]);

  const act = useCallback(async (action: () => Promise<DesktopUpdateStatus>): Promise<string | null> => {
    setActionError(null);

    try {
      setStatus(await action());

      return null;
    } catch (error) {
      const message = messageOf(error);
      setActionError(message);

      return message;
    }
  }, []);

  const check = useCallback(() => act(checkDesktopUpdate), [act]);
  const start = useCallback(() => act(startDesktopUpdate), [act]);
  const setReminders = useCallback(
    (enabled: boolean) => act(() => setDesktopUpdateReminders(enabled)),
    [act],
  );

  return { status, loaded, running, check, start, setReminders, actionError };
}
