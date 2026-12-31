import type { DesktopUpdateStatus } from '@ci/common';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppUpdatesSection } from './AppUpdatesSection';

const h = vi.hoisted(() => ({ openLinkOutsideApp: vi.fn(async (_url: string) => {}) }));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  openLinkOutsideApp: h.openLinkOutsideApp,
}));

const MB = 1024 * 1024;
const GB = 1024 * MB;

type Invoke = (command: string, args?: unknown) => Promise<unknown>;

/** Memory Desktop's IPC as this page sees it: `window.__TAURI_INTERNALS__.invoke`. */
function installDesktop(invoke: Invoke) {
  const spy = vi.fn(invoke);
  (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__ = { invoke: spy };

  return spy;
}

function status(overrides: Partial<DesktopUpdateStatus> = {}): DesktopUpdateStatus {
  return {
    currentVersion: '2026.11.19',
    lastChecked: new Date().toISOString(),
    checking: false,
    checkError: null,
    update: null,
    progress: null,
    reminders: true,
    releasesPage: 'https://github.com/companionintelligence/Companion-Memory/releases',
    ...overrides,
  };
}

const READY = {
  version: '2026.11.26',
  appSize: 4 * MB,
  serverSize: 3.1 * GB,
  imageCount: 9,
  canInstall: true,
  asksForPassword: true,
  releasePage: 'https://github.com/companionintelligence/Companion-Memory/releases/tag/desktop-v2026.11.26',
};

/** A desktop that answers get_desktop_update_command with `current` and the other commands as given. */
function desktop(current: DesktopUpdateStatus, others: Record<string, (args?: unknown) => unknown> = {}) {
  return installDesktop(async (command, args) => {
    if (command === 'get_desktop_update_command') {
      return current;
    }

    const handler = others[command];

    if (!handler) {
      throw new Error(`command ${command} not found`);
    }

    return handler(args);
  });
}

beforeEach(() => {
  h.openLinkOutsideApp.mockClear();
});

afterEach(() => {
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.useRealTimers();
});

describe('AppUpdatesSection', () => {
  it('says which version runs and when it last checked', async () => {
    desktop(status());
    render(<AppUpdatesSection />);

    expect(await screen.findByText('Memory Desktop 2026.11.19')).toBeInTheDocument();
    expect(screen.getByText(/Last checked today at/)).toBeInTheDocument();
    expect(screen.getByText('This is the newest version.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'App updates' })).toBeInTheDocument();
  });

  it('offers a ready update with its sizes, what is new and Update and restart', async () => {
    const start = vi.fn(() =>
      status({
        update: READY,
        progress: { version: '2026.11.26', phase: 'preparing', doneBytes: 0, totalBytes: null, error: null },
      }),
    );
    const invoke = desktop(status({ update: READY }), { start_desktop_update_command: start });
    render(<AppUpdatesSection />);

    expect(await screen.findByText('Version 2026.11.26 is ready')).toBeInTheDocument();
    expect(
      screen.getByText(/The app is 4 MB\. The new Memory parts, 3\.1 GB, download first/),
    ).toBeInTheDocument();
    expect(screen.getByText('Your computer may ask for your password to install it.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: "What's new" }));
    expect(h.openLinkOutsideApp).toHaveBeenCalledWith(READY.releasePage);

    fireEvent.click(screen.getByRole('button', { name: 'Update and restart' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('start_desktop_update_command', undefined));
    // Started: the progress card takes the ready card's place.
    expect(await screen.findByText('Getting 2026.11.26 ready')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update and restart' })).not.toBeInTheDocument();
  });

  it('says nothing has to download when every Memory part is here already', async () => {
    desktop(status({ update: { ...READY, serverSize: 0 } }));
    render(<AppUpdatesSection />);

    expect(
      await screen.findByText('The app is 4 MB. The Memory parts it needs are already on this computer.', {
        exact: false,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/download first/)).not.toBeInTheDocument();
  });

  it('leaves out the password line where installing asks for none', async () => {
    desktop(status({ update: { ...READY, asksForPassword: false } }));
    render(<AppUpdatesSection />);

    expect(await screen.findByText('Version 2026.11.26 is ready')).toBeInTheDocument();
    expect(screen.queryByText(/ask for your password/)).not.toBeInTheDocument();
  });

  it('says that an update makes no backup and what an export can do instead', async () => {
    const hint =
      "Memory Desktop doesn't back up your data before an update. You can export it in Settings > Your data, but that file can only be imported into this same account, not into a new installation.";
    desktop(status({ update: READY }));
    const ready = render(<AppUpdatesSection />);
    expect(await screen.findByText(hint)).toBeInTheDocument();
    ready.unmount();

    // Installing by hand changes the same data.
    desktop(status({ update: { ...READY, canInstall: false } }));
    const byHand = render(<AppUpdatesSection />);
    expect(await screen.findByText(hint)).toBeInTheDocument();
    byHand.unmount();

    desktop(status());
    render(<AppUpdatesSection />);
    expect(await screen.findByText('This is the newest version.')).toBeInTheDocument();
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
  });

  it('links to the download when this copy cannot install the update itself', async () => {
    desktop(status({ update: { ...READY, canInstall: false, appSize: null } }));
    render(<AppUpdatesSection />);

    expect(await screen.findByText(/can't install it by itself/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update and restart' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Download Memory Desktop 2026.11.26' }));
    expect(h.openLinkOutsideApp).toHaveBeenCalledWith(READY.releasePage);
  });

  it('shows the progress and follows it until it ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let current = status({
      update: READY,
      progress: {
        version: '2026.11.26',
        phase: 'images',
        doneBytes: 1.9 * GB,
        totalBytes: 3.1 * GB,
        error: null,
      },
    });
    installDesktop(async () => current);
    render(<AppUpdatesSection />);

    const card = await screen.findByTestId('desktop-update-progress');
    expect(within(card).getByText('Getting 2026.11.26 ready')).toBeInTheDocument();
    expect(within(card).getByText(/Memory keeps working until the new version is ready/)).toBeInTheDocument();
    expect(within(card).getByRole('status')).toHaveTextContent(
      'Downloading the new Memory parts · 1.9 GB of 3.1 GB',
    );
    expect(within(card).getByRole('progressbar')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check now' })).toBeDisabled();

    current = status({
      update: READY,
      progress: {
        version: '2026.11.26',
        phase: 'install',
        doneBytes: 3.1 * GB,
        totalBytes: 3.1 * GB,
        error: null,
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(within(screen.getByTestId('desktop-update-progress')).getByRole('status')).toHaveTextContent(
      'Installing. Your computer may ask for your password.',
    );
  });

  it('says plainly when an update failed, with the download to install by hand and Try again', async () => {
    const start = vi.fn(() => status({ update: READY }));
    const invoke = desktop(
      status({
        update: READY,
        progress: {
          version: '2026.11.26',
          phase: 'images',
          doneBytes: 0,
          totalBytes: null,
          error:
            "Docker isn't running, so the new Memory parts can't be downloaded. Start Docker and try again.",
        },
      }),
      { start_desktop_update_command: start },
    );
    render(<AppUpdatesSection />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("The update didn't install. This version keeps running.");
    expect(alert).toHaveTextContent("Docker isn't running");
    fireEvent.click(within(alert).getByRole('link', { name: 'Download it by hand' }));
    expect(h.openLinkOutsideApp).toHaveBeenCalledWith(READY.releasePage);

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('start_desktop_update_command', undefined));
  });

  it('says the update is installed, without Try again, when only the restart failed', async () => {
    const invoke = desktop(
      status({
        update: READY,
        progress: {
          version: '2026.11.26',
          phase: 'restart',
          doneBytes: 1,
          totalBytes: 1,
          error:
            'Failed to start the new version: no such file. The update is installed: quit Companion Memory from its tray icon and open it again.',
        },
      }),
    );
    render(<AppUpdatesSection />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("The update is installed. Memory Desktop didn't restart.");
    expect(alert).not.toHaveTextContent("The update didn't install");
    expect(within(alert).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith('start_desktop_update_command', undefined);
  });

  it('checks now and says what the check failed with', async () => {
    const check = vi.fn(() => status({ checkError: 'The update feed returned HTTP 503' }));
    const invoke = desktop(status({ lastChecked: null }), { check_desktop_update_command: check });
    render(<AppUpdatesSection />);

    expect(await screen.findByText(/Not checked yet\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('check_desktop_update_command', undefined));
    expect(
      await screen.findByText('The update check failed: The update feed returned HTTP 503', { exact: false }),
    ).toBeInTheDocument();
    expect(screen.queryByText('This is the newest version.')).not.toBeInTheDocument();

    // A failed check offers no update, so the releases are linked from the error.
    fireEvent.click(screen.getByRole('link', { name: 'Download it by hand' }));
    expect(h.openLinkOutsideApp).toHaveBeenCalledWith(status().releasesPage);
  });

  it('turns the reminder off and on through Memory Desktop, which keeps it for the tray too', async () => {
    const set = vi.fn((args?: unknown) => status({ reminders: (args as { enabled: boolean }).enabled }));
    const invoke = desktop(status(), { set_desktop_update_reminders_command: set });
    render(<AppUpdatesSection />);

    const toggle = await screen.findByRole('switch', { name: 'Tell me when an update is ready' });
    expect(toggle).toBeChecked();
    expect(screen.getByText('Shows a reminder in the app and in the tray menu.')).toBeInTheDocument();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('set_desktop_update_reminders_command', { enabled: false }),
    );
    await waitFor(() => expect(toggle).not.toBeChecked());
  });

  it('follows the status Memory Desktop sends, such as a check that found a new version', async () => {
    desktop(status());
    render(<AppUpdatesSection />);
    await screen.findByText('This is the newest version.');

    act(() => {
      window.dispatchEvent(
        new CustomEvent('companion-desktop-update', { detail: { status: status({ update: READY }) } }),
      );
    });

    expect(await screen.findByText('Version 2026.11.26 is ready')).toBeInTheDocument();
  });

  it('points a Memory Desktop that cannot update itself to the releases', async () => {
    installDesktop(() => Promise.reject(new Error('command get_desktop_update_command not found')));
    render(<AppUpdatesSection />);

    expect(await screen.findByText(/can't update itself/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Memory Desktop releases' }));
    expect(h.openLinkOutsideApp).toHaveBeenCalledWith(
      'https://github.com/companionintelligence/Companion-Memory/releases',
    );
  });
});
