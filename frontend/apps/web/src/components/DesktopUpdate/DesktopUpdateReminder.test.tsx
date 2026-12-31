import type { DesktopUpdateStatus } from '@ci/common';
import { toast, Toaster } from '@ci/shadcn';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, type Location } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForegroundLocationProvider } from '@/hooks/useForegroundLocation';

import {
  DesktopUpdateReminder,
  PROGRESS_TOAST_ID,
  REMINDED_VERSION_KEY,
  REMINDER_TOAST_ID,
} from './DesktopUpdateReminder';

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  // The desktop window's layout; the real hook needs the app's layout provider.
  useDeviceLayout: () => ({ isMobile: false }),
}));

const GB = 1024 * 1024 * 1024;

type Invoke = (command: string, args?: unknown) => Promise<unknown>;

function installDesktop(invoke: Invoke) {
  const spy = vi.fn(invoke);
  (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__ = { invoke: spy };

  return spy;
}

const READY = {
  version: '2026.11.26',
  appSize: 4 * 1024 * 1024,
  serverSize: 3.1 * GB,
  imageCount: 9,
  canInstall: true,
  asksForPassword: false,
  releasePage: 'https://github.com/companionintelligence/Companion-Memory/releases/tag/desktop-v2026.11.26',
};

function status(overrides: Partial<DesktopUpdateStatus> = {}): DesktopUpdateStatus {
  return {
    currentVersion: '2026.11.19',
    lastChecked: '2026-11-30T09:14:00Z',
    checking: false,
    checkError: null,
    update: READY,
    progress: null,
    reminders: true,
    releasesPage: 'https://github.com/companionintelligence/Companion-Memory/releases',
    ...overrides,
  };
}

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderAt(path = '/home') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Toaster />
      <DesktopUpdateReminder />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Shaped like App: Settings opens over the page. That page keeps its own location. */
function ModalApp() {
  const location = useLocation();
  const background = (location.state as { backgroundLocation?: Location } | null)?.backgroundLocation;

  return (
    <ForegroundLocationProvider location={location}>
      <Routes location={background ?? location}>
        <Route path="*" element={<DesktopUpdateReminder />} />
      </Routes>
    </ForegroundLocationProvider>
  );
}

function send(next: DesktopUpdateStatus, openSettings = false) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent('companion-desktop-update', { detail: { status: next, openSettings } }),
    );
  });
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  // Sonner keeps its toasts in one store for the whole file, and the next test's Toaster would show them.
  toast.dismiss();
});

describe('DesktopUpdateReminder', () => {
  it('does nothing outside Memory Desktop', async () => {
    renderAt();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument();
  });

  it('reminds once per version and Later puts it away', async () => {
    installDesktop(async () => status());
    const { unmount } = renderAt();

    const reminder = await screen.findByTestId('desktop-update-reminder');
    expect(reminder).toHaveTextContent('Memory Desktop 2026.11.26 is ready');
    expect(reminder).toHaveTextContent(
      "It restarts the app when it's done. Your memories stay where they are, but no backup is made first.",
    );
    expect(window.localStorage.getItem(REMINDED_VERSION_KEY)).toBe('2026.11.26');

    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    await waitFor(() => expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument());
    unmount();

    // Opened again: the same version doesn't remind twice.
    renderAt();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument();

    // A newer one does.
    send(status({ update: { ...READY, version: '2026.12.3' } }));
    expect(await screen.findByText('Memory Desktop 2026.12.3 is ready')).toBeInTheDocument();
  });

  it('starts the update from Update now and shows the progress card while it gets ready', async () => {
    let current = status();
    const invoke = installDesktop(async (command) => {
      if (command === 'start_desktop_update_command') {
        current = status({
          progress: {
            version: '2026.11.26',
            phase: 'images',
            doneBytes: 1.9 * GB,
            totalBytes: 3.1 * GB,
            error: null,
          },
        });
      }

      return current;
    });
    renderAt();

    await screen.findByTestId('desktop-update-reminder');
    fireEvent.click(screen.getByRole('button', { name: 'Update now' }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('start_desktop_update_command', undefined));
    const progress = await screen.findByTestId('desktop-update-progress');
    expect(progress).toHaveTextContent('Getting 2026.11.26 ready');
    expect(progress).toHaveTextContent('1.9 GB of 3.1 GB');
    await waitFor(() => expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument());

    // It failed: the progress goes and a message says so.
    send(
      status({
        progress: {
          version: '2026.11.26',
          phase: 'download',
          doneBytes: 0,
          totalBytes: null,
          error: 'Download returned HTTP 404',
        },
      }),
    );
    expect(await screen.findByText("Memory Desktop didn't update")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('desktop-update-progress')).not.toBeInTheDocument());
  });

  it('keeps the progress card of an update already running when the window opens', async () => {
    // The status arrives in the frame the window mounts in. A dismiss from that mount (sonner runs it on the next
    // frame) used to take the card it had just raised away again, until the next poll a second later.
    installDesktop(async () =>
      status({
        progress: {
          version: '2026.11.26',
          phase: 'images',
          doneBytes: 1 * GB,
          totalBytes: 3 * GB,
          error: null,
        },
      }),
    );
    renderAt();

    expect(await screen.findByTestId('desktop-update-progress')).toHaveTextContent(
      'Getting 2026.11.26 ready',
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(screen.getByTestId('desktop-update-progress')).toBeInTheDocument();
  });

  it('takes away only a progress card it showed', async () => {
    const dismiss = vi.spyOn(toast, 'dismiss');
    let current = status({ update: null });
    installDesktop(async () => current);
    const { unmount } = renderAt();
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/home'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Nothing ran, so nothing of its own to dismiss: not on mount, not on later renders.
    expect(dismiss).not.toHaveBeenCalledWith(PROGRESS_TOAST_ID);

    current = status({
      progress: { version: '2026.11.26', phase: 'images', doneBytes: 1, totalBytes: 2, error: null },
    });
    send(current);
    await screen.findByTestId('desktop-update-progress');
    send(status({ progress: { ...current.progress!, error: 'docker pull failed' } }));
    await waitFor(() => expect(dismiss).toHaveBeenCalledWith(PROGRESS_TOAST_ID));
    expect(dismiss.mock.calls.filter(([id]) => id === PROGRESS_TOAST_ID)).toHaveLength(1);

    unmount();
    // Already taken away: unmounting doesn't dismiss it again.
    expect(dismiss.mock.calls.filter(([id]) => id === PROGRESS_TOAST_ID)).toHaveLength(1);
    dismiss.mockRestore();
  });

  it('says so when Update now is refused, since the reminder is gone by then', async () => {
    installDesktop(async (command) => {
      if (command === 'start_desktop_update_command') {
        throw 'An update is already running.';
      }

      return status();
    });
    renderAt();

    await screen.findByTestId('desktop-update-reminder');
    fireEvent.click(screen.getByRole('button', { name: 'Update now' }));

    expect(await screen.findByText("Memory Desktop didn't update")).toBeInTheDocument();
    expect(await screen.findByText('An update is already running.')).toBeInTheDocument();
  });

  it('stays quiet when reminders are off, when it cannot install and over Settings > App updates', async () => {
    for (const [current, path] of [
      [status({ reminders: false }), '/home'],
      [status({ update: { ...READY, canInstall: false } }), '/home'],
      [status(), '/settings/app-updates'],
    ] as const) {
      installDesktop(async () => current);
      const { unmount } = renderAt(path);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument();
      unmount();
    }

    expect(window.localStorage.getItem(REMINDED_VERSION_KEY)).toBeNull();
  });

  it('takes the reminder away when Settings > App updates opens', async () => {
    installDesktop(async () => status());
    renderAt('/home');
    await screen.findByTestId('desktop-update-reminder');

    // The tray's Update to is one way there; the sidebar is another.
    send(status(), true);

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/app-updates'));
    await waitFor(() => expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument());
  });

  // As in the app: the page behind Settings is routed with its own location, so useLocation() there never said
  // App updates was open.
  it('takes the reminder away when Settings > App updates opens over the page', async () => {
    installDesktop(async () => status());
    render(
      <MemoryRouter initialEntries={['/home']}>
        <Toaster />
        <ModalApp />
      </MemoryRouter>,
    );
    await screen.findByTestId('desktop-update-reminder');

    // The tray's Update to opens Settings > App updates over /home.
    send(status(), true);

    await waitFor(() => expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument());
  });

  it('takes the reminder away once a later check no longer offers the update', async () => {
    installDesktop(async () => status());
    renderAt('/home');
    await screen.findByTestId('desktop-update-reminder');

    send(
      status({
        update: null,
        checkError:
          'The release manifest is not signed by Companion Intelligence, so the update was refused.',
      }),
    );

    await waitFor(() => expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument());
  });

  it('takes away a reminder raised before the layout mounted it again', async () => {
    installDesktop(async () => status());
    const { unmount } = renderAt('/home');
    await screen.findByTestId('desktop-update-reminder');

    // The window crossed the phone width: Main swaps trees. The toast stays in sonner's store.
    unmount();
    renderAt('/home');
    await screen.findByTestId('desktop-update-reminder');

    send(status({ update: null, checkError: 'offline' }));

    await waitFor(() => expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument());
  });

  it('takes away only a reminder it showed', async () => {
    const dismiss = vi.spyOn(toast, 'dismiss');

    try {
      const invoke = installDesktop(async () => status({ reminders: false }));
      renderAt('/home');
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_desktop_update_command', undefined));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(dismiss).not.toHaveBeenCalledWith(REMINDER_TOAST_ID);
    } finally {
      dismiss.mockRestore();
    }
  });

  it("opens Settings > App updates when the tray's Update to asks", async () => {
    installDesktop(async () => status({ update: null }));
    renderAt('/home');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/home'));

    send(status({ update: null }), true);

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/app-updates'));
  });
});
