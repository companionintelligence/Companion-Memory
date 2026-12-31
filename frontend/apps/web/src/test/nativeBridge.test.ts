import {
  addAppUrlOpenListener,
  addBackButtonListener,
  AuthSessionCancelledError,
  exitApp,
  getCurrentDeviceLocation,
  hasNotificationPermission,
  hideSplashScreen,
  openAuthSession,
  openExternalUrl,
  openLinkOutsideApp,
  closeBrowser,
  getLaunchUrl as readLaunchUrl,
  requestNotificationPermission,
  addNotificationTapListener,
  canScheduleExactNotifications,
  openExactNotificationSettings,
  scheduleLocalNotification,
  secureStorageGet,
  secureStorageRemove,
  secureStorageSet,
  setStatusBarStyle,
  startSignificantLocationUpdates,
  takeNativePhoto,
} from '@ci/common/src/utils/nativeBridge';
import { afterEach, describe, expect, it, vi } from 'vitest';

type GlobalWithWindow = { window?: unknown };

function setWindow(value: unknown): void {
  (globalThis as GlobalWithWindow).window = value;
}

afterEach(() => {
  delete (globalThis as GlobalWithWindow).window;
});

describe('nativeBridge — web (no Capacitor) falls back to localStorage', () => {
  function fakeLocalStorage() {
    const store = new Map<string, string>();

    return {
      store,
      ls: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    };
  }

  it('set/get/remove use localStorage when not native', async () => {
    const { store, ls } = fakeLocalStorage();
    setWindow({ localStorage: ls });

    await secureStorageSet('k', 'v');
    expect(store.get('k')).toBe('v');
    expect(await secureStorageGet('k')).toBe('v');

    await secureStorageRemove('k');
    expect(await secureStorageGet('k')).toBeNull();
  });

  it('openExternalUrl navigates via location.assign on web', async () => {
    const assign = vi.fn();
    setWindow({ location: { assign } });

    await openExternalUrl('https://example.com/x');

    expect(assign).toHaveBeenCalledWith('https://example.com/x');
  });
});

describe('nativeBridge — desktop (Tauri) keeps secure values in the OS keychain', () => {
  /**
   * A fake Tauri window. `keychain` stands in for the plugin's store, which the `secure_*`
   * commands read and write; `store` is the webview's localStorage. `refuse` names commands the
   * keychain rejects, the way a locked or missing Secret Service does.
   */
  function fakeTauriWindow(refuse: string[] = [], options: { olderApp?: boolean } = {}) {
    const keychain = new Map<string, string>();
    const store = new Map<string, string>();

    const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (refuse.includes(command)) {
        throw new Error('secure_store_unavailable');
      }

      const key = args?.key as string;

      switch (command) {
        // The desktop app's own read, which never returns the device key. A desktop app from
        // before it does not have the command, and Tauri says so.
        case 'device_secure_get_command':
          if (options.olderApp) {
            throw new Error(`Command ${command} not found`);
          }

          return { value: key === 'memory:ci.apiKey' ? null : (keychain.get(key) ?? null) };
        case 'plugin:ci-auth|secure_get':
          return { value: keychain.get(key) ?? null };
        case 'plugin:ci-auth|secure_set':
          keychain.set(key, args?.value as string);

          return null;
        case 'plugin:ci-auth|secure_remove':
          keychain.delete(key);

          return null;
        default:
          throw new Error(`unexpected command ${command}`);
      }
    });

    const win = {
      __TAURI_INTERNALS__: { invoke },
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    };

    return { win, keychain, store, invoke };
  }

  it('set writes the keychain under the Memory namespace and never to localStorage', async () => {
    const { win, keychain, store, invoke } = fakeTauriWindow();
    setWindow(win);

    await secureStorageSet('ci.apiKey', 'device-key');

    expect(keychain.get('memory:ci.apiKey')).toBe('device-key');
    expect(keychain.has('ci.apiKey')).toBe(false);
    expect(store.has('ci.apiKey')).toBe(false);
    expect(invoke).toHaveBeenCalledWith('plugin:ci-auth|secure_set', {
      key: 'memory:ci.apiKey',
      value: 'device-key',
    });
  });

  it("get reads the keychain copy back through the app's own command", async () => {
    const { win, keychain, invoke } = fakeTauriWindow();
    keychain.set('memory:ci.apiKeyId', 'key-id-1');
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBe('key-id-1');
    expect(invoke).toHaveBeenCalledWith('device_secure_get_command', { key: 'memory:ci.apiKeyId' });
    expect(invoke).not.toHaveBeenCalledWith('plugin:ci-auth|secure_get', expect.anything());
  });

  it('never reads the device key back, even though the keychain holds it', async () => {
    const { win, keychain, invoke } = fakeTauriWindow();
    keychain.set('memory:ci.apiKey', 'device-key');
    setWindow(win);

    expect(await secureStorageGet('ci.apiKey')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('a desktop app from before its own read command still reads through the plugin', async () => {
    const { win, keychain } = fakeTauriWindow([], { olderApp: true });
    keychain.set('memory:ci.apiKeyId', 'key-id-1');
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBe('key-id-1');
  });

  it('remove clears the keychain copy and any legacy localStorage copy', async () => {
    const { win, keychain, store } = fakeTauriWindow();
    keychain.set('memory:ci.apiKey', 'device-key');
    store.set('ci.apiKey', 'old-key');
    setWindow(win);

    await secureStorageRemove('ci.apiKey');

    expect(keychain.has('memory:ci.apiKey')).toBe(false);
    expect(store.has('ci.apiKey')).toBe(false);
    expect(await secureStorageGet('ci.apiKey')).toBeNull();
  });

  it('moves a localStorage value from an earlier build into the keychain on first read', async () => {
    const { win, keychain, store } = fakeTauriWindow();
    store.set('ci.apiKeyId', 'legacy-id');
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBe('legacy-id');

    expect(keychain.get('memory:ci.apiKeyId')).toBe('legacy-id');
    expect(store.has('ci.apiKeyId')).toBe(false);
  });

  it('a keychain that refuses the read reads as no value and never hands back the legacy copy', async () => {
    const { win, keychain, store } = fakeTauriWindow(['device_secure_get_command']);
    store.set('ci.apiKeyId', 'legacy-id');
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBeNull();

    expect(keychain.size).toBe(0);
    expect(store.get('ci.apiKeyId')).toBe('legacy-id');
  });

  it('a failed migration write returns no value and leaves the legacy copy for the next launch', async () => {
    const { win, keychain, store } = fakeTauriWindow(['plugin:ci-auth|secure_set']);
    store.set('ci.apiKeyId', 'legacy-id');
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBeNull();

    expect(keychain.size).toBe(0);
    expect(store.get('ci.apiKeyId')).toBe('legacy-id');
  });

  it('a refused write rejects and stores the value nowhere else', async () => {
    const { win, keychain, store } = fakeTauriWindow(['plugin:ci-auth|secure_set']);
    setWindow(win);

    await expect(secureStorageSet('ci.apiKey', 'device-key')).rejects.toThrow('secure_store_unavailable');

    expect(keychain.size).toBe(0);
    expect(store.size).toBe(0);
  });

  it('a refused delete does not throw, and the legacy localStorage copy is still cleared', async () => {
    const { win, keychain, store } = fakeTauriWindow(['plugin:ci-auth|secure_remove']);
    keychain.set('memory:ci.apiKey', 'device-key');
    store.set('ci.apiKey', 'old-key');
    setWindow(win);

    await expect(secureStorageRemove('ci.apiKey')).resolves.toBeUndefined();

    expect(store.has('ci.apiKey')).toBe(false);
  });
});

describe('nativeBridge — native uses the Capacitor plugins', () => {
  function fakeNativeWindow() {
    const secureStore = new Map<string, string>();
    const browserOpen = vi.fn(async () => {});
    const browserClose = vi.fn(async () => {});
    const getLaunchUrl = vi.fn(async () => ({ url: 'companion://auth/callback?code=x' }));

    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          SecureStoragePlugin: {
            get: vi.fn(async ({ key }: { key: string }) => {
              if (!secureStore.has(key)) {
                throw new Error('not found');
              }

              return { value: secureStore.get(key)! };
            }),
            set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
              secureStore.set(key, value);

              return { value: true };
            }),
            remove: vi.fn(async ({ key }: { key: string }) => {
              secureStore.delete(key);

              return { value: true };
            }),
          },
          Browser: { open: browserOpen, close: browserClose },
          App: { getLaunchUrl },
        },
      },
    };

    return { win, secureStore, browserOpen, browserClose, getLaunchUrl };
  }

  it('falls back to the legacy SecureStoragePlugin on a shell without LocalHub', async () => {
    // An older native shell that predates the Local Hub plugin. The credential such an
    // install already holds must stay reachable rather than reading as "signed out".
    const { win, secureStore } = fakeNativeWindow();
    setWindow(win);

    await secureStorageSet('apiKey', 'secret');
    expect(secureStore.get('apiKey')).toBe('secret');
    expect(await secureStorageGet('apiKey')).toBe('secret');

    await secureStorageRemove('apiKey');
    // The plugin throws on a missing key — the bridge maps that to null.
    expect(await secureStorageGet('apiKey')).toBeNull();
  });

  it('openExternalUrl opens Safari via LocalHub, never Capacitor Browser', async () => {
    const hubOpenUrl = vi.fn(async () => {});
    const { win, browserOpen } = fakeNativeWindow();
    (win as { Capacitor: { Plugins: Record<string, unknown> } }).Capacitor.Plugins.LocalHub = {
      openUrl: hubOpenUrl,
    };
    setWindow(win);

    await openExternalUrl('https://idp.example.com/auth');

    expect(hubOpenUrl).toHaveBeenCalledWith({ url: 'https://idp.example.com/auth' });
    expect(browserOpen).not.toHaveBeenCalled();
  });

  it('openLinkOutsideApp marks the link external, so Android skips the sign-in Auth Tab', async () => {
    const hubOpenUrl = vi.fn(async () => {});
    const { win, browserOpen } = fakeNativeWindow();
    (win as { Capacitor: { Plugins: Record<string, unknown> } }).Capacitor.Plugins.LocalHub = {
      openUrl: hubOpenUrl,
    };
    setWindow(win);

    await openLinkOutsideApp('https://www.youtube.com/watch?v=abc123');

    expect(hubOpenUrl).toHaveBeenCalledWith({
      url: 'https://www.youtube.com/watch?v=abc123',
      external: true,
    });
    expect(browserOpen).not.toHaveBeenCalled();
  });

  it('openExternalUrl prefers LocalHub.openUrl (system Safari) over Capacitor Browser', async () => {
    const hubOpenUrl = vi.fn(async () => {});
    const { win, browserOpen } = fakeNativeWindow();
    (win as { Capacitor: { Plugins: Record<string, unknown> } }).Capacitor.Plugins.LocalHub = {
      openUrl: hubOpenUrl,
    };
    setWindow(win);

    await openExternalUrl('https://hub.companionintelligence.com/api/auth/oauth2/authorize');

    expect(hubOpenUrl).toHaveBeenCalledWith({
      url: 'https://hub.companionintelligence.com/api/auth/oauth2/authorize',
    });
    expect(browserOpen).not.toHaveBeenCalled();
  });

  it('openAuthSession on iOS uses the in-app sheet and not system Safari', async () => {
    const startAuthSession = vi.fn(async () => {});
    const hubOpenUrl = vi.fn(async () => {});
    const { win, browserOpen } = fakeNativeWindow();
    (win.Capacitor as unknown as { getPlatform: () => string }).getPlatform = () => 'ios';
    (win as { Capacitor: { Plugins: Record<string, unknown> } }).Capacitor.Plugins.LocalHub = {
      openUrl: hubOpenUrl,
      startAuthSession,
    };
    setWindow(win);

    await openAuthSession('https://idp.example.com/auth');

    expect(startAuthSession).toHaveBeenCalledWith({
      url: 'https://idp.example.com/auth',
      callbackScheme: 'companion',
    });
    expect(hubOpenUrl).not.toHaveBeenCalled();
    expect(browserOpen).not.toHaveBeenCalled();
  });

  it('openAuthSession maps a dismissed iOS sheet to AuthSessionCancelledError', async () => {
    const startAuthSession = vi.fn(async () => {
      throw Object.assign(new Error('Sign-in cancelled'), { code: 'CANCELLED' });
    });
    const { win } = fakeNativeWindow();
    (win.Capacitor as unknown as { getPlatform: () => string }).getPlatform = () => 'ios';
    (win as { Capacitor: { Plugins: Record<string, unknown> } }).Capacitor.Plugins.LocalHub = {
      openUrl: vi.fn(async () => {}),
      startAuthSession,
    };
    setWindow(win);

    await expect(openAuthSession('https://idp.example.com/auth')).rejects.toBeInstanceOf(
      AuthSessionCancelledError,
    );
  });

  it('openAuthSession on Android uses LocalHub.openUrl, where Chrome Auth Tab lives', async () => {
    const startAuthSession = vi.fn(async () => {});
    const hubOpenUrl = vi.fn(async () => {});
    const { win } = fakeNativeWindow();
    (win.Capacitor as unknown as { getPlatform: () => string }).getPlatform = () => 'android';
    (win as { Capacitor: { Plugins: Record<string, unknown> } }).Capacitor.Plugins.LocalHub = {
      openUrl: hubOpenUrl,
      startAuthSession,
    };
    setWindow(win);

    await openAuthSession('https://idp.example.com/auth');

    expect(hubOpenUrl).toHaveBeenCalledWith({ url: 'https://idp.example.com/auth' });
    expect(startAuthSession).not.toHaveBeenCalled();
  });

  it('openExternalUrl never falls back to in-app Capacitor Browser', async () => {
    const { win, browserOpen } = fakeNativeWindow();
    setWindow(win);

    await expect(openExternalUrl('https://idp.example.com/auth')).rejects.toThrow(/system browser/);
    expect(browserOpen).not.toHaveBeenCalled();
  });

  it('closeBrowser and getLaunchUrl call the plugins', async () => {
    const { win, browserClose, getLaunchUrl } = fakeNativeWindow();
    setWindow(win);

    await closeBrowser();
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(await readLaunchUrl()).toBe('companion://auth/callback?code=x');
    expect(getLaunchUrl).toHaveBeenCalledTimes(1);
  });
});

/**
 * The appliance API key moved out of `capacitor-secure-storage-plugin` — which silently
 * degrades to unencrypted Base64 on Android when Keystore init fails, and on iOS writes with
 * a keychain class that rides along in encrypted device backups — into the Local Hub plugin's
 * keystore-backed store.
 *
 * These cover the bridge half of that move. The native halves have their own on-device
 * coverage in `frontend/packages/capacitor-local-hub/android/src/androidTest/`.
 */
describe('nativeBridge — LocalHub secure storage and the migration off the legacy plugin', () => {
  function fakeHubWindow(options: { legacy?: Record<string, string>; hub?: Record<string, string> } = {}) {
    const legacyStore = new Map(Object.entries(options.legacy ?? {}));
    const hubStore = new Map(Object.entries(options.hub ?? {}));

    const legacy = {
      get: vi.fn(async ({ key }: { key: string }) => {
        if (!legacyStore.has(key)) {
          throw new Error('not found');
        }

        return { value: legacyStore.get(key)! };
      }),
      set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        legacyStore.set(key, value);

        return { value: true };
      }),
      remove: vi.fn(async ({ key }: { key: string }) => {
        legacyStore.delete(key);

        return { value: true };
      }),
    };

    const hub = {
      secureGet: vi.fn(async ({ key }: { key: string }) => ({ value: hubStore.get(key) ?? null })),
      secureSet: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        hubStore.set(key, value);
      }),
      secureRemove: vi.fn(async ({ key }: { key: string }) => {
        hubStore.delete(key);
      }),
    };

    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: { LocalHub: hub, SecureStoragePlugin: legacy },
      },
    };

    return { win, hub, legacy, hubStore, legacyStore };
  }

  it('prefers LocalHub for reads and never consults the legacy plugin when it has a value', async () => {
    const { win, legacy } = fakeHubWindow({ hub: { 'ci.apiKeyId': 'from-keystore' } });
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBe('from-keystore');
    expect(legacy.get).not.toHaveBeenCalled();
  });

  it('never reads the device key back, from LocalHub or from the legacy plugin', async () => {
    const { win, hub, legacy } = fakeHubWindow({
      hub: { 'ci.apiKey': 'from-keystore' },
      legacy: { 'ci.apiKey': 'from-legacy' },
    });
    setWindow(win);

    expect(await secureStorageGet('ci.apiKey')).toBeNull();
    expect(hub.secureGet).not.toHaveBeenCalled();
    expect(legacy.get).not.toHaveBeenCalled();
  });

  it('writes go to LocalHub and clear any stale legacy copy', async () => {
    const { win, hub, legacy, hubStore, legacyStore } = fakeHubWindow({ legacy: { 'ci.apiKey': 'old' } });
    setWindow(win);

    await secureStorageSet('ci.apiKey', 'new');

    expect(hub.secureSet).toHaveBeenCalledWith({ key: 'ci.apiKey', value: 'new' });
    expect(hubStore.get('ci.apiKey')).toBe('new');
    expect(legacy.set).not.toHaveBeenCalled();
    expect(legacyStore.has('ci.apiKey')).toBe(false);
  });

  it('migrates an existing install: reads through, rewrites into the keystore, then drops the old copy', async () => {
    const { win, hub, legacyStore, hubStore } = fakeHubWindow({
      legacy: { 'ci.apiKeyId': 'pre-existing-id' },
    });
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBe('pre-existing-id');
    expect(hub.secureSet).toHaveBeenCalledWith({ key: 'ci.apiKeyId', value: 'pre-existing-id' });
    expect(hubStore.get('ci.apiKeyId')).toBe('pre-existing-id');
    expect(legacyStore.has('ci.apiKeyId')).toBe(false);

    // Second read is served from the keystore; nothing is migrated twice.
    hub.secureSet.mockClear();
    expect(await secureStorageGet('ci.apiKeyId')).toBe('pre-existing-id');
    expect(hub.secureSet).not.toHaveBeenCalled();
  });

  /**
   * The load-bearing ordering property. If the keystore write fails, the old copy must stay
   * exactly where it was so the next launch can retry — the value existing in two places is a
   * cosmetic problem, the value existing in none forces a full re-login against an appliance
   * URL the user may no longer remember.
   */
  it('keeps the legacy copy when the keystore write fails mid-migration', async () => {
    const { win, hub, legacy, legacyStore } = fakeHubWindow({ legacy: { 'ci.apiKeyId': 'pre-existing-id' } });
    hub.secureSet.mockRejectedValueOnce(new Error('keystore unavailable'));
    setWindow(win);

    expect(await secureStorageGet('ci.apiKeyId')).toBeNull();
    expect(legacy.remove).not.toHaveBeenCalled();
    expect(legacyStore.get('ci.apiKeyId')).toBe('pre-existing-id');
  });

  it('reports no value — rather than reading the weaker store — when the keystore is unusable', async () => {
    const { win, hub, legacy } = fakeHubWindow({ legacy: { 'ci.apiKeyId': 'pre-existing-id' } });
    hub.secureGet.mockRejectedValueOnce(new Error('keystore unavailable'));
    setWindow(win);

    // "Signed out" is recoverable and writes nothing weaker; silently falling back to the
    // plugin whose storage guarantees we just rejected would not be.
    expect(await secureStorageGet('ci.apiKeyId')).toBeNull();
    expect(legacy.get).not.toHaveBeenCalled();
  });

  it('propagates a failed write instead of pretending the credential was stored', async () => {
    const { win, hub } = fakeHubWindow();
    hub.secureSet.mockRejectedValueOnce(new Error('keystore unavailable'));
    setWindow(win);

    await expect(secureStorageSet('ci.apiKey', 'secret')).rejects.toThrow('keystore unavailable');
  });

  it('removal clears both stores, so sign-out cannot leave a copy in the weaker one', async () => {
    const { win, hub, legacy, hubStore, legacyStore } = fakeHubWindow({
      hub: { 'ci.apiKey': 'a' },
      legacy: { 'ci.apiKey': 'b' },
    });
    setWindow(win);

    await secureStorageRemove('ci.apiKey');

    expect(hub.secureRemove).toHaveBeenCalledWith({ key: 'ci.apiKey' });
    expect(legacy.remove).toHaveBeenCalledWith({ key: 'ci.apiKey' });
    expect(hubStore.has('ci.apiKey')).toBe(false);
    expect(legacyStore.has('ci.apiKey')).toBe(false);
  });

  it('returns null for a key neither store has, without writing anything', async () => {
    const { win, hub } = fakeHubWindow();
    setWindow(win);

    expect(await secureStorageGet('ci.apiKey')).toBeNull();
    expect(hub.secureSet).not.toHaveBeenCalled();
  });
});

describe('nativeBridge — app lifecycle (back button, exit, splash)', () => {
  function fakeShellWindow() {
    const remove = vi.fn();
    let backHandler: ((e: { canGoBack?: boolean }) => void) | undefined;
    const addListener = vi.fn(async (_event: string, listener: (e: { canGoBack?: boolean }) => void) => {
      backHandler = listener;

      return { remove };
    });
    const exit = vi.fn(async () => {});
    const splashHide = vi.fn(async () => {});

    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          App: { addListener, exitApp: exit },
          SplashScreen: { hide: splashHide },
        },
      },
    };

    return { win, remove, exit, splashHide, fireBack: (canGoBack: boolean) => backHandler?.({ canGoBack }) };
  }

  it('registers the back button, forwards canGoBack, and unsubscribes', async () => {
    const { win, remove, fireBack } = fakeShellWindow();
    setWindow(win);

    const seen: boolean[] = [];
    const unsubscribe = await addBackButtonListener((canGoBack) => seen.push(canGoBack));

    fireBack(true);
    fireBack(false);
    expect(seen).toEqual([true, false]);

    unsubscribe();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('exitApp and hideSplashScreen call the plugins', async () => {
    const { win, exit, splashHide } = fakeShellWindow();
    setWindow(win);

    await exitApp();
    await hideSplashScreen();

    expect(exit).toHaveBeenCalledTimes(1);
    expect(splashHide).toHaveBeenCalledTimes(1);
  });

  it('is inert on web: back listener is a no-op and exit/splash do not throw', async () => {
    setWindow({});

    const handler = vi.fn();
    const unsubscribe = await addBackButtonListener(handler);
    unsubscribe();

    await expect(exitApp()).resolves.toBeUndefined();
    await expect(hideSplashScreen()).resolves.toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('nativeBridge — deep links (appUrlOpen)', () => {
  function fakeUrlOpenWindow() {
    const remove = vi.fn();
    let urlHandler: ((e: { url?: string }) => void) | undefined;
    const addListener = vi.fn(async (_event: string, listener: (e: { url?: string }) => void) => {
      urlHandler = listener;

      return { remove };
    });

    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          App: { addListener },
        },
      },
    };

    return { win, remove, fireUrl: (url?: string) => urlHandler?.({ url }) };
  }

  it('forwards the opened URL and unsubscribes', async () => {
    const { win, remove, fireUrl } = fakeUrlOpenWindow();
    setWindow(win);

    const seen: string[] = [];
    const unsubscribe = await addAppUrlOpenListener((url) => seen.push(url));

    fireUrl('companion://oidc/callback?code=abc123');
    expect(seen).toEqual(['companion://oidc/callback?code=abc123']);

    unsubscribe();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('ignores events with no url', async () => {
    const { win, fireUrl } = fakeUrlOpenWindow();
    setWindow(win);

    const handler = vi.fn();
    await addAppUrlOpenListener(handler);

    fireUrl(undefined);
    expect(handler).not.toHaveBeenCalled();
  });

  it('is inert on web: returns a no-op unsubscribe and never fires', async () => {
    setWindow({});

    const handler = vi.fn();
    const unsubscribe = await addAppUrlOpenListener(handler);
    unsubscribe();

    expect(handler).not.toHaveBeenCalled();
  });
});

describe('nativeBridge — status bar', () => {
  it('sets glyph style and Android background color via the plugin', async () => {
    const setStyle = vi.fn(async () => {});
    const setBackgroundColor = vi.fn(async () => {});
    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: { StatusBar: { setStyle, setBackgroundColor } },
      },
    });

    await setStatusBarStyle('DARK', '#ffffff');

    expect(setStyle).toHaveBeenCalledWith({ style: 'DARK' });
    expect(setBackgroundColor).toHaveBeenCalledWith({ color: '#ffffff' });
  });

  it('skips setBackgroundColor when no color is given', async () => {
    const setStyle = vi.fn(async () => {});
    const setBackgroundColor = vi.fn(async () => {});
    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: { StatusBar: { setStyle, setBackgroundColor } },
      },
    });

    await setStatusBarStyle('LIGHT');

    expect(setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
    expect(setBackgroundColor).not.toHaveBeenCalled();
  });

  it('is inert on web (no plugin)', async () => {
    setWindow({});

    await expect(setStatusBarStyle('DARK', '#ffffff')).resolves.toBeUndefined();
  });
});

describe('nativeBridge — local notifications', () => {
  function fakeNotificationsWindow(initialDisplay: string) {
    let display = initialDisplay;
    const checkPermissions = vi.fn(async () => ({ display }));
    const requestPermissions = vi.fn(async () => {
      display = 'granted';

      return { display };
    });
    const schedule = vi.fn(async () => ({}));

    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: { LocalNotifications: { checkPermissions, requestPermissions, schedule } },
      },
    };

    return { win, checkPermissions, requestPermissions, schedule };
  }

  it('hasNotificationPermission reflects the granted state', async () => {
    const { win } = fakeNotificationsWindow('granted');
    setWindow(win);

    expect(await hasNotificationPermission()).toBe(true);
  });

  it('requestNotificationPermission prompts only when undecided', async () => {
    const { win, requestPermissions } = fakeNotificationsWindow('prompt');
    setWindow(win);

    expect(await requestNotificationPermission()).toBe(true);
    expect(requestPermissions).toHaveBeenCalledTimes(1);
  });

  it('requestNotificationPermission does not re-prompt when already granted', async () => {
    const { win, requestPermissions } = fakeNotificationsWindow('granted');
    setWindow(win);

    expect(await requestNotificationPermission()).toBe(true);
    expect(requestPermissions).not.toHaveBeenCalled();
  });

  it('scheduleLocalNotification schedules after ensuring permission', async () => {
    const { win, schedule } = fakeNotificationsWindow('granted');
    setWindow(win);

    const ok = await scheduleLocalNotification('Hello', 'World', { id: 7 });

    expect(ok).toBe(true);
    // Without `isExactNotification: false` the plugin opens a system settings page for it.
    expect(schedule).toHaveBeenCalledWith({
      notifications: [{ id: 7, title: 'Hello', body: 'World', isExactNotification: false }],
    });
  });

  it.each([
    { setting: 'denied', exact: false },
    { setting: 'granted', exact: true },
  ])(
    'a reminder also comes while the phone sleeps, exact only if Android allows it ($setting)',
    async ({ setting, exact }) => {
      const { win, schedule } = fakeNotificationsWindow('granted');
      const checkExactNotificationSetting = vi.fn(async () => ({ exact_alarm: setting }));
      Object.assign(win.Capacitor, { getPlatform: () => 'android' });
      Object.assign(win.Capacitor.Plugins.LocalNotifications, { checkExactNotificationSetting });
      setWindow(win);
      const at = new Date(Date.now() + 60_000);

      expect(await scheduleLocalNotification('Task', 'Water', { id: 7, at, path: '/plan' })).toBe(true);
      expect(schedule).toHaveBeenCalledWith({
        notifications: [
          {
            id: 7,
            title: 'Task',
            body: 'Water',
            isExactNotification: exact,
            schedule: { at, allowWhileIdle: true },
            extra: { path: '/plan' },
          },
        ],
      });
    },
  );

  it('treats an unknown answer about exact alarms as not allowed, on Android only', async () => {
    const { win } = fakeNotificationsWindow('granted');
    setWindow(win);
    expect(await canScheduleExactNotifications()).toBe(true);

    Object.assign(win.Capacitor, { getPlatform: () => 'android' });
    expect(await canScheduleExactNotifications()).toBe(false);
  });

  it('asks again after the settings page, whatever that page answered', async () => {
    const { win } = fakeNotificationsWindow('granted');
    let setting = 'denied';
    const changeExactNotificationSetting = vi.fn(async () => {
      setting = 'granted';
      throw new Error('no answer');
    });
    Object.assign(win.Capacitor, { getPlatform: () => 'android' });
    Object.assign(win.Capacitor.Plugins.LocalNotifications, {
      checkExactNotificationSetting: async () => ({ exact_alarm: setting }),
      changeExactNotificationSetting,
    });
    setWindow(win);

    expect(await openExactNotificationSettings()).toBe(true);
    expect(changeExactNotificationSetting).toHaveBeenCalledTimes(1);
  });

  it('hands over the page of a tapped notification and ignores one without a page', async () => {
    const { win } = fakeNotificationsWindow('granted');
    const remove = vi.fn();
    const addListener = vi.fn(async (_name: string, _listener: (event: unknown) => void) => ({ remove }));
    Object.assign(win.Capacitor.Plugins.LocalNotifications, { addListener });
    setWindow(win);
    const handler = vi.fn();

    const unsubscribe = await addNotificationTapListener(handler);
    const [name, tapped] = addListener.mock.calls[0];
    tapped({ notification: {} });
    tapped({ notification: { extra: { path: '/plan' } } });

    expect(name).toBe('localNotificationActionPerformed');
    expect(handler.mock.calls).toEqual([['/plan']]);
    unsubscribe();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('scheduleLocalNotification bails when permission is denied', async () => {
    const { win, schedule } = fakeNotificationsWindow('denied');
    setWindow(win);

    expect(await scheduleLocalNotification('Hi', 'There')).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('is inert on web: returns false and never throws', async () => {
    setWindow({});

    expect(await hasNotificationPermission()).toBe(false);
    expect(await requestNotificationPermission()).toBe(false);
    expect(await scheduleLocalNotification('a', 'b')).toBe(false);
  });
});

describe('nativeBridge — takeNativePhoto', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns null on web', async () => {
    setWindow({});

    expect(await takeNativePhoto()).toBeNull();
  });

  it('returns a File from the Camera plugin webPath', async () => {
    const getPhoto = vi.fn(async () => ({ webPath: 'capacitor://localhost/photo.jpg', format: 'jpeg' }));
    const requestPermissions = vi.fn(async () => ({ camera: 'granted' }));

    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: { Camera: { getPhoto, requestPermissions } },
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        blob: async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
      })),
    );

    const file = await takeNativePhoto();

    expect(getPhoto).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'CAMERA', resultType: 'uri', saveToGallery: false }),
    );
    expect(requestPermissions).toHaveBeenCalledWith({ permissions: ['camera'] });
    expect(file).toBeInstanceOf(File);
    expect(file?.type).toBe('image/jpeg');
    expect(file?.name).toMatch(/^IMG_\d+\.jpg$/);
  });

  it('returns null when the user cancels', async () => {
    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          Camera: {
            getPhoto: vi.fn(async () => {
              throw new Error('User cancelled photos app');
            }),
          },
        },
      },
    });

    expect(await takeNativePhoto()).toBeNull();
  });
});

describe('nativeBridge — current device location', () => {
  it('uses LocalHub on iOS', async () => {
    const getCurrentLocation = vi.fn(async () => ({
      latitude: 37.7823,
      longitude: -122.4076,
      accuracy: 8,
    }));

    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: { LocalHub: { getCurrentLocation } },
      },
    });

    await expect(getCurrentDeviceLocation()).resolves.toEqual({
      latitude: 37.7823,
      longitude: -122.4076,
      accuracy: 8,
    });
    expect(getCurrentLocation).toHaveBeenCalledTimes(1);
  });

  it('maps a denied native error so the form can open Settings', async () => {
    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          LocalHub: {
            getCurrentLocation: vi.fn(async () => {
              throw new Error('Location permission was denied');
            }),
          },
        },
      },
    });

    await expect(getCurrentDeviceLocation()).rejects.toMatchObject({
      name: 'DeviceLocationError',
      code: 'denied',
    });
  });

  it('falls back to the browser geolocation API off iOS', async () => {
    const getCurrentPosition = vi.fn((success: (position: GeolocationPosition) => void) => {
      success({
        coords: { latitude: 1.5, longitude: 2.5, accuracy: 12 },
      } as GeolocationPosition);
    });
    const previousNavigator = globalThis.navigator;

    setWindow({ Capacitor: { isNativePlatform: () => false } });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { geolocation: { getCurrentPosition } },
    });

    try {
      await expect(getCurrentDeviceLocation()).resolves.toEqual({
        latitude: 1.5,
        longitude: 2.5,
        accuracy: 12,
      });
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: previousNavigator,
      });
    }
  });
});

describe('nativeBridge — startSignificantLocationUpdates (Always-mode background samples)', () => {
  const options = {
    deviceKey: 'cd12ea3d-b4d5-4ba6-a1e1-b02d18653e93',
    provider: 'companion-mobile',
    owner: null,
    minDistanceMeters: 150,
    minIntervalMs: 300_000,
    maxAccuracyMeters: 200,
    geofenceRadiusMeters: 100,
    notificationTitle: 'Recording location',
    notificationText: 'moving',
  };

  function installHub(platform: 'android' | 'ios') {
    const removes: Array<ReturnType<typeof vi.fn>> = [];
    const hub = {
      addListener: vi.fn(async (_event: string, _listener: (event: { code?: string }) => void) => {
        const remove = vi.fn(async () => {});
        removes.push(remove);

        return { remove };
      }),
      startSignificantLocationUpdates: vi.fn(async () => {}),
      stopSignificantLocationUpdates: vi.fn(async () => {}),
    };
    setWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => platform,
        Plugins: { LocalHub: hub },
      },
    });

    return { hub, removes };
  }

  it('is a no-op off native', async () => {
    setWindow({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'web', Plugins: {} } });
    await expect(startSignificantLocationUpdates(options, vi.fn(), vi.fn())).resolves.toBeNull();
  });

  it('starts on Android too, handing the plugin the record-building options', async () => {
    const { hub } = installHub('android');

    const stop = await startSignificantLocationUpdates(options, vi.fn(), vi.fn());

    expect(stop).toBeTypeOf('function');
    expect(hub.startSignificantLocationUpdates).toHaveBeenCalledWith(options);
    expect(hub.addListener).toHaveBeenCalledWith('significantLocation', expect.any(Function));
    expect(hub.addListener).toHaveBeenCalledWith('significantLocationError', expect.any(Function));
  });

  it('a stop superseded by a newer start drops its listeners but leaves the native monitor running', async () => {
    // The sequence a React effect re-run produces: start, start, then the FIRST session's
    // cleanup reaching the one-per-process plugin -- which must not stop the second session.
    // Seen on a device: that sequence within 200 ms left Android's tracker disarmed.
    const { hub, removes } = installHub('android');

    const first = await startSignificantLocationUpdates(options, vi.fn(), vi.fn());
    const second = await startSignificantLocationUpdates(options, vi.fn(), vi.fn());

    await first?.();
    expect(hub.stopSignificantLocationUpdates).not.toHaveBeenCalled();
    expect(removes[0]).toHaveBeenCalled();
    expect(removes[1]).toHaveBeenCalled();
    expect(removes[2]).not.toHaveBeenCalled();

    await second?.();
    expect(hub.stopSignificantLocationUpdates).toHaveBeenCalledTimes(1);
    expect(removes[2]).toHaveBeenCalled();
    expect(removes[3]).toHaveBeenCalled();
  });

  it('maps a NOT_AUTHORIZED event to the error callback', async () => {
    const { hub } = installHub('ios');
    const onError = vi.fn();

    await startSignificantLocationUpdates(options, vi.fn(), onError);

    const errorListener = hub.addListener.mock.calls.find(
      (call) => call[0] === 'significantLocationError',
    )?.[1];
    errorListener?.({ code: 'NOT_AUTHORIZED' });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'NOT_AUTHORIZED' }));
  });
});
