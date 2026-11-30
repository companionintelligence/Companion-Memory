import type { DesktopUpdateStatus } from '@ci/common';
import { Toaster } from '@ci/shadcn';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DesktopUpdateReminder, REMINDED_VERSION_KEY } from './DesktopUpdateReminder';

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
  releasePage: 'https://github.com/companionintelligence/CI-Server/releases/tag/desktop-v2026.11.26',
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
    releasesPage: 'https://github.com/companionintelligence/CI-Server/releases',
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
});

describe('DesktopUpdateReminder', () => {
  it('does nothing outside Memory Desktop', async () => {
    renderAt();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('desktop-update-reminder')).not.toBeInTheDocument();
  });

  it('reminds once per version, and Later puts it away', async () => {
    installDesktop(async () => status());
    const { unmount } = renderAt();

    const reminder = await screen.findByTestId('desktop-update-reminder');
    expect(reminder).toHaveTextContent('Memory Desktop 2026.11.26 is ready');
    expect(reminder).toHaveTextContent(
      "It restarts the app when it's done. Your memories stay where they are.",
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

  it('stays quiet when reminders are off, when it cannot install, and over Settings > App updates', async () => {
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

  it("opens Settings > App updates when the tray's Update to asks", async () => {
    installDesktop(async () => status({ update: null }));
    renderAt('/home');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/home'));

    send(status({ update: null }), true);

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/app-updates'));
  });
});
