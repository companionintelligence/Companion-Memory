import { isTauriPlatform } from '@ci/common/src/utils/apiBase';
import {
  addAppUrlOpenListener,
  checkDesktopUpdate,
  getDesktopUpdate,
  onDesktopUpdate,
  openExternalUrl,
  setDesktopUpdateReminders,
  startDesktopUpdate,
} from '@ci/common/src/utils/nativeBridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Tauri (desktop) is detected via `window.__TAURI_INTERNALS__`, the same runtime-only
// bridge `main.rs`'s bundled bootstrap page already calls directly — see
// isTauriPlatform's doc comment for why this isn't folded into isNativePlatform().
declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke: (cmd: string, args?: unknown) => Promise<unknown>;
      metadata?: { currentWindow: { label: string }; currentWebview: { label: string } };
    };
  }
}

afterEach(() => {
  delete window.__TAURI_INTERNALS__;
});

describe('isTauriPlatform', () => {
  it('is false with no __TAURI_INTERNALS__ bridge (plain web/jsdom)', () => {
    expect(isTauriPlatform()).toBe(false);
  });

  it('is true once __TAURI_INTERNALS__ is present', () => {
    window.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    expect(isTauriPlatform()).toBe(true);
  });
});

describe('openExternalUrl — Tauri branch', () => {
  it('invokes open_external_url_command with the url', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    window.__TAURI_INTERNALS__ = { invoke };

    await openExternalUrl('https://portal.ci.computer/oidc/authorize?x=1');

    // The function returns immediately after this branch (see nativeBridge.ts) — a
    // single call proves the web-fallback `window.location.assign` path below it was
    // never reached, without needing to spy on `window.location` itself (jsdom does
    // not allow redefining `location.assign`).
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('open_external_url_command', {
      url: 'https://portal.ci.computer/oidc/authorize?x=1',
    });
  });
});

describe('addAppUrlOpenListener — Tauri branch', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('delivers a deep link already pending at mount, drained via take_pending_deep_link_command', async () => {
    const invoke = vi.fn().mockResolvedValue('companion://oidc/callback?code=pending-one');
    window.__TAURI_INTERNALS__ = { invoke };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);

    expect(invoke).toHaveBeenCalledWith('take_pending_deep_link_command', undefined);
    expect(handler).toHaveBeenCalledWith('companion://oidc/callback?code=pending-one');

    unsubscribe();
  });

  it('hands a link that started the app to every listener, not only the one that asked first', async () => {
    // The widget router and the sign-in callback both listen. When the widget router asked
    // first, the sign-in link went to it and the sign-in never finished.
    const invoke = vi
      .fn()
      .mockResolvedValueOnce('companion://oidc/callback?code=cold-start')
      .mockResolvedValue(null);
    window.__TAURI_INTERNALS__ = { invoke };

    // Both subscribe in the same commit's effects, without waiting for each other.
    const widgetRouter = vi.fn();
    const signIn = vi.fn();
    const [unsubscribeWidget, unsubscribeSignIn] = await Promise.all([
      addAppUrlOpenListener(widgetRouter),
      addAppUrlOpenListener(signIn),
    ]);

    expect(widgetRouter).toHaveBeenCalledTimes(1);
    expect(widgetRouter).toHaveBeenCalledWith('companion://oidc/callback?code=cold-start');
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(signIn).toHaveBeenCalledWith('companion://oidc/callback?code=cold-start');
    expect(invoke).toHaveBeenCalledTimes(1);

    unsubscribeWidget();
    unsubscribeSignIn();
  });

  it('does not hand the link that started the app again to a listener that subscribes later', async () => {
    // The widget router subscribes again on every navigation. Handing it the same link each time
    // would send the person back to that link's page after every click.
    const invoke = vi.fn().mockResolvedValue('companion://widget/plan');
    window.__TAURI_INTERNALS__ = { invoke };

    const first = vi.fn();
    const unsubscribeFirst = await addAppUrlOpenListener(first);
    const later = vi.fn();
    const unsubscribeLater = await addAppUrlOpenListener(later);

    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith('companion://widget/plan');
    expect(later).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);

    unsubscribeFirst();
    unsubscribeLater();
  });

  it('does not call the handler when nothing was pending', async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    window.__TAURI_INTERNALS__ = { invoke };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);

    expect(handler).not.toHaveBeenCalled();

    unsubscribe();
  });

  it('logs (rather than silently swallowing) a real take_pending_deep_link_command rejection, and still mounts', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const invoke = vi.fn().mockRejectedValue(new Error('ACL denied'));
    window.__TAURI_INTERNALS__ = { invoke };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);

    expect(handler).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith('take_pending_deep_link_command failed', expect.any(Error));

    // The rejection must not stop the listener from being wired up — a live deep link
    // dispatched after mount still reaches the handler.
    window.dispatchEvent(
      new CustomEvent('companion-deep-link', { detail: 'companion://oidc/callback?code=after-rejection' }),
    );
    expect(handler).toHaveBeenCalledWith('companion://oidc/callback?code=after-rejection');

    unsubscribe();
    consoleError.mockRestore();
  });

  it('asks again on the next subscribe after a take that failed', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error('not ready'))
      .mockResolvedValue('companion://oidc/callback?code=second-try');
    window.__TAURI_INTERNALS__ = { invoke };

    const first = vi.fn();
    const unsubscribeFirst = await addAppUrlOpenListener(first);
    const second = vi.fn();
    const unsubscribeSecond = await addAppUrlOpenListener(second);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledWith('companion://oidc/callback?code=second-try');

    unsubscribeFirst();
    unsubscribeSecond();
    consoleError.mockRestore();
  });

  it('leaves the link that started the app to the main window when the page is in a Memory window', async () => {
    // Memory Desktop opens Memory's own pages in "memory-1" and on. Those windows may not take
    // the pending link, so asking would only fail and log on every navigation.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error('take_pending_deep_link_command not allowed on window "memory-1"'));
    window.__TAURI_INTERNALS__ = {
      invoke,
      metadata: { currentWindow: { label: 'memory-1' }, currentWebview: { label: 'memory-1' } },
    };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);
    const unsubscribeAgain = await addAppUrlOpenListener(vi.fn());

    expect(invoke).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();

    // The listener is still wired up for a live link.
    window.dispatchEvent(new CustomEvent('companion-deep-link', { detail: 'companion://widget/plan' }));
    expect(handler).toHaveBeenCalledWith('companion://widget/plan');

    unsubscribe();
    unsubscribeAgain();
    consoleError.mockRestore();
  });

  it('takes the link that started the app in the main window', async () => {
    const invoke = vi.fn().mockResolvedValue('companion://oidc/callback?code=main-window');
    window.__TAURI_INTERNALS__ = {
      invoke,
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);

    expect(invoke).toHaveBeenCalledWith('take_pending_deep_link_command', undefined);
    expect(handler).toHaveBeenCalledWith('companion://oidc/callback?code=main-window');

    unsubscribe();
  });

  it("delivers a live companion-deep-link DOM event dispatched after mount (main.rs's window.eval path)", async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    window.__TAURI_INTERNALS__ = { invoke };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);

    window.dispatchEvent(
      new CustomEvent('companion-deep-link', { detail: 'companion://oidc/callback?code=live-one' }),
    );

    expect(handler).toHaveBeenCalledWith('companion://oidc/callback?code=live-one');

    unsubscribe();
  });

  it('stops delivering events after the returned unsubscribe is called', async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    window.__TAURI_INTERNALS__ = { invoke };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);
    unsubscribe();

    window.dispatchEvent(
      new CustomEvent('companion-deep-link', { detail: 'companion://oidc/callback?code=after-unsub' }),
    );

    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores a companion-deep-link event with a non-string detail', async () => {
    window.__TAURI_INTERNALS__ = { invoke: vi.fn().mockResolvedValue(null) };

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);

    window.dispatchEvent(new CustomEvent('companion-deep-link', { detail: { not: 'a string' } }));

    expect(handler).not.toHaveBeenCalled();

    unsubscribe();
  });

  it('is a no-op outside both Capacitor and Tauri (plain web)', async () => {
    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);

    window.dispatchEvent(
      new CustomEvent('companion-deep-link', { detail: 'companion://oidc/callback?code=x' }),
    );

    expect(handler).not.toHaveBeenCalled();
    expect(() => unsubscribe()).not.toThrow();
  });
});

describe('Memory Desktop updates', () => {
  const answer = { currentVersion: '2026.11.19', update: null, progress: null, reminders: true };

  it('reads nothing outside Memory Desktop, or from one that cannot update itself', async () => {
    expect(await getDesktopUpdate()).toBeNull();

    window.__TAURI_INTERNALS__ = {
      invoke: vi.fn().mockRejectedValue(new Error('command get_desktop_update_command not found')),
    };
    expect(await getDesktopUpdate()).toBeNull();
  });

  it('calls the four update commands, none of which lets the page choose what is installed', async () => {
    const invoke = vi.fn().mockResolvedValue(answer);
    window.__TAURI_INTERNALS__ = { invoke };

    expect(await getDesktopUpdate()).toEqual(answer);
    await checkDesktopUpdate();
    await startDesktopUpdate();
    await setDesktopUpdateReminders(false);

    expect(invoke.mock.calls).toEqual([
      ['get_desktop_update_command', undefined],
      ['check_desktop_update_command', undefined],
      ['start_desktop_update_command', undefined],
      ['set_desktop_update_reminders_command', { enabled: false }],
    ]);
  });

  it('passes on the status Memory Desktop sends, and stops when unsubscribed', () => {
    const handler = vi.fn();
    const unsubscribe = onDesktopUpdate(handler);

    window.dispatchEvent(
      new CustomEvent('companion-desktop-update', { detail: { status: answer, openSettings: true } }),
    );
    window.dispatchEvent(new CustomEvent('companion-desktop-update', { detail: { status: answer } }));
    // Not a status: ignored.
    window.dispatchEvent(new CustomEvent('companion-desktop-update', { detail: 'garbage' }));
    unsubscribe();
    window.dispatchEvent(new CustomEvent('companion-desktop-update', { detail: { status: answer } }));

    expect(handler.mock.calls).toEqual([
      [answer, true],
      [answer, false],
    ]);
  });
});
