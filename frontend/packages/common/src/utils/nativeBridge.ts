/**
 * Thin access layer over the native Capacitor plugins, used by the web app when it
 * runs inside the native shell. Plugins are reached through the runtime
 * `window.Capacitor.Plugins` bridge that Capacitor injects — deliberately NOT via
 * `@capacitor/*` imports — so the web bundle never pulls in native dependencies.
 * The native shells (`frontend/apps/ios` and `frontend/apps/android`) declare the
 * actual plugin packages so they are present at runtime.
 *
 * Every function degrades gracefully on web (no `window.Capacitor`): secure storage
 * falls back to `localStorage`, and external links fall back to a normal navigation.
 * The desktop shell (Tauri) keeps secure storage in the OS keychain instead; see
 * {@link desktopSecureGet}.
 */

import type { DeviceAccessTokenResult } from './apiAuth';
import { isAndroidPlatform, isIosPlatform, isNativePlatform, isTauriPlatform } from './apiBase';
import { streamingFetch } from './fetchJson';
import type { NativeLocationEvent } from './deviceSources/location';

/**
 * `capacitor-secure-storage-plugin`. **Legacy — read-only, for migration.** It used to hold
 * the appliance API key and has two defects that made it unfit for that:
 *
 * - iOS writes with `kSecAttrAccessibleAfterFirstUnlock` (not `…ThisDeviceOnly`), so the
 *   credential is included in encrypted iTunes/Finder backups and restores onto new
 *   hardware — the long-lived appliance key silently migrates with a backup.
 * - Android falls back from AndroidKeyStore RSA wrapping to plain Base64 in the same
 *   `MODE_PRIVATE` SharedPreferences file if Keystore init throws for any reason, logging
 *   one line and reporting success.
 *
 * New writes go to {@link LocalHubPlugin}'s keystore-backed store instead; this interface
 * survives only so an existing install's value can be read once and moved across.
 */
interface SecureStoragePlugin {
  get(options: { key: string }): Promise<{ value: string }>;
  set(options: { key: string; value: string }): Promise<{ value: boolean }>;
  remove(options: { key: string }): Promise<{ value: boolean }>;
}

/**
 * Local Hub sidecar (see `frontend/packages/capacitor-local-hub`). Declared locally rather
 * than imported from that package for the same reason as every other plugin interface here:
 * it keeps the web bundle free of `@capacitor/*` deps.
 *
 * Only the secure-storage surface is declared — the sidecar's HTTP lifecycle is reached
 * through `apiBase`, not from this module.
 */
interface LocalHubPlugin {
  shareTextFile?(options: { filename: string; content: string; mimeType: string }): Promise<void>;
  secureGet(options: { key: string }): Promise<{ value: string | null }>;
  /** Absent on a native build from before device access tokens (a dev build served live). */
  deviceAccessToken?(options: { refresh?: boolean }): Promise<DeviceAccessTokenResult>;
  secureSet(options: { key: string; value: string }): Promise<void>;
  secureRemove(options: { key: string }): Promise<void>;
  /** `external`: not a sign-in, so Android skips the Auth Tab (see the plugin's definitions). */
  openUrl(options: { url: string; external?: boolean }): Promise<void>;
  /**
   * iOS only. In-app Safari authentication sheet. Resolves when the sheet
   * finishes and rejects with `code: 'CANCELLED'` if the user dismisses it.
   */
  startAuthSession?(options: { url: string; callbackScheme?: string }): Promise<void>;
  /**
   * iOS only. One high-accuracy fix for placing a pin — does not write the
   * tracking outbox. Rejects when permission is denied or a fix times out.
   */
  getCurrentLocation?(): Promise<NativeCurrentLocation>;
  openAppSettings?(): Promise<void>;
  getLocationAuthorization?(): Promise<{ status: NativeLocationAuthorization }>;
  requestLocationAuthorization?(options: {
    always: boolean;
  }): Promise<{ status: NativeLocationAuthorization }>;
  /**
   * Background samples for Always. iOS: significant-change monitoring, which fires when
   * the phone moves, without the blue background indicator. Android: the plugin's
   * motion-gated tracker (GPS only while moving; fixes queued natively; an exit geofence
   * restarts it). `addListener` is the Capacitor bridge, not a custom method.
   */
  addListener?(
    eventName: 'significantLocation' | 'significantLocationError',
    listener: (event: NativeLocationEvent & { code?: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  startSignificantLocationUpdates?(options?: SignificantLocationOptions): Promise<void>;
  stopSignificantLocationUpdates?(): Promise<void>;
  getBackgroundUpload?(): Promise<BackgroundUploadState>;
  setBackgroundUpload?(options: { enabled: boolean }): Promise<BackgroundUploadState>;
  configureBackgroundSync?(options: NativeReplicaSyncOptions): Promise<void>;
  claimReplica?(): Promise<{ free: boolean }>;
  releaseReplica?(): Promise<void>;
  clearBackgroundSync?(): Promise<void>;
}

/** What the phone apps' background replica sync needs to do what the app's PowerSync client does. */
export interface NativeReplicaSyncOptions {
  apiBaseUrl: string;
  /** The replica's file name on disk (`<name>SQLite.db`). */
  databaseFile: string;
  lookbackDays: number;
  /** JSON of the options the app's client passes `powersync_control('start')`. */
  startOptions: string;
}

/**
 * Mirror of `SignificantLocationOptions` in `@ci/capacitor-local-hub`'s definitions.ts,
 * declared locally for the same reason every plugin interface here is. Both platforms build
 * the wire record from these in a process that may have no JavaScript; the geofence radius
 * and the notification text are Android's and iOS ignores them.
 */
export interface SignificantLocationOptions {
  deviceKey: string;
  provider?: string;
  owner?: string | null;
  minDistanceMeters?: number;
  minIntervalMs?: number;
  maxAccuracyMeters?: number;
  /** Radius of the exit geofence Android sets where the phone came to rest. */
  geofenceRadiusMeters?: number;
  notificationTitle?: string;
  notificationText?: string;
  /** The appliance origin (`getApiBaseUrl()`) the Android background uploader sends to. */
  apiBaseUrl?: string;
}

/**
 * Whether fixes recorded in the background upload without an app open. `supported` is false
 * where there is no background uploader (a browser), and the setting is hidden there.
 */
export interface BackgroundUploadState {
  enabled: boolean;
  supported: boolean;
}

const BACKGROUND_UPLOAD_UNSUPPORTED: BackgroundUploadState = { enabled: false, supported: false };

/** Why a native location session stopped; `NOT_AUTHORIZED` is the one the UI acts on. */
export interface NativeLocationError {
  code: string;
  message: string;
}

/** One-shot fix from {@link getCurrentDeviceLocation} — placing a pin, not tracking. */
export interface NativeCurrentLocation {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

/** Core Location authorization — iOS Always two-step. `unsupported` on web/Android. */
export type NativeLocationAuthorization =
  'notDetermined' | 'denied' | 'restricted' | 'whenInUse' | 'always' | 'unsupported';

export type DeviceLocationErrorCode = 'denied' | 'unavailable' | 'timeout';

/** One-shot GPS failure from {@link getCurrentDeviceLocation}. */
export class DeviceLocationError extends Error {
  readonly code: DeviceLocationErrorCode;

  constructor(message: string, code: DeviceLocationErrorCode) {
    super(message);
    this.name = 'DeviceLocationError';
    this.code = code;
  }
}

export function isDeviceLocationError(error: unknown): error is DeviceLocationError {
  return error instanceof Error && error.name === 'DeviceLocationError' && 'code' in error;
}

interface BrowserPlugin {
  open(options: { url: string }): Promise<void>;
  close(): Promise<void>;
}

interface PluginListenerHandle {
  remove(): Promise<void> | void;
}

interface AppPlugin {
  addListener(
    eventName: 'backButton',
    listener: (event: { canGoBack?: boolean }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'appStateChange',
    listener: (event: { isActive: boolean }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'appUrlOpen',
    listener: (event: { url?: string }) => void,
  ): Promise<PluginListenerHandle>;
  getLaunchUrl(): Promise<{ url?: string } | undefined>;
  exitApp(): Promise<void>;
}

interface SplashScreenPlugin {
  hide(): Promise<void>;
}

interface StatusBarPlugin {
  setStyle(options: { style: 'DARK' | 'LIGHT' | 'DEFAULT' }): Promise<void>;
  setBackgroundColor(options: { color: string }): Promise<void>;
  show(): Promise<void>;
  hide(): Promise<void>;
}

interface LocalNotificationsPlugin {
  checkPermissions(): Promise<{ display: string }>;
  requestPermissions(): Promise<{ display: string }>;
  /** Android only: whether the person allows this app alarms at the exact minute. */
  checkExactNotificationSetting?(): Promise<{ exact_alarm: string }>;
  /** Android only: opens the system page "Alarms & reminders" and settles when the person is back. */
  changeExactNotificationSetting?(): Promise<{ exact_alarm: string }>;
  schedule(options: { notifications: LocalNotification[] }): Promise<unknown>;
  cancel?(options: { notifications: Array<{ id: number }> }): Promise<unknown>;
  addListener?(
    eventName: 'localNotificationActionPerformed',
    listener: (event: { notification?: { extra?: { path?: unknown } } }) => void,
  ): Promise<PluginListenerHandle>;
}

/**
 * On-device LLM plugin (Android + iOS; see `frontend/packages/capacitor-local-llm`).
 * Declared locally rather than imported from that package — same reason every other
 * plugin interface here is: it keeps the web bundle free of `@capacitor/*` deps.
 */
interface LocalLlmPlugin {
  isAvailable(): Promise<{ available: boolean; reason?: string }>;
  /** Absent on a native build older than the model-management contract; treated as "loaded". */
  getLoadedModel?(): Promise<{ loaded: boolean }>;
  generate(options: { prompt: string }): Promise<{ text: string }>;
  generateStream(options: { prompt: string }): Promise<void>;
  addListener(
    eventName: 'llmToken',
    listener: (event: { partial: string; done: boolean }) => void,
  ): Promise<PluginListenerHandle>;
}

/**
 * `@capacitor/camera`. Stills only — video goes through the system camera via a
 * file input `capture` attribute. `getPhoto` with `source: CAMERA` uses the OS
 * camera UI and does not need PhotoKit / `NSPhotoLibraryUsageDescription`.
 * Do not call `pickImages` / photos permission from here (picker-first library
 * ingest stays on `<input type="file">` / PHPicker).
 */
interface CameraPlugin {
  getPhoto(options: {
    quality?: number;
    allowEditing?: boolean;
    resultType: 'uri' | 'base64' | 'dataUrl';
    source?: 'PROMPT' | 'CAMERA' | 'PHOTOS';
    saveToGallery?: boolean;
  }): Promise<{
    dataUrl?: string;
    webPath?: string;
    format?: string;
  }>;
  requestPermissions?(options?: { permissions?: Array<'camera' | 'photos'> }): Promise<unknown>;
}

type BarcodeScannerPermissionState = 'prompt' | 'prompt-with-rationale' | 'granted' | 'denied' | 'limited';

/**
 * `@capacitor-mlkit/barcode-scanning`. Declared locally, not imported from the plugin
 * package, for the same reason every other plugin interface here is: it keeps the web
 * bundle free of `@capacitor/*`-family native deps.
 *
 * Only the ready-to-use `scan()` surface is used — a full-screen native scanner UI, not
 * the WebView-overlaid `startScan()`/`stopScan()` pair (which needs its own camera-preview
 * layout work this app doesn't have). On Android, `scan()` launches Google Play Services'
 * own scanner activity and resolves the on-demand ML Kit barcode model itself; it does not
 * consult `checkPermissions`/`requestPermissions` the way iOS does.
 */
interface BarcodeScannerPlugin {
  checkPermissions(): Promise<{ camera: BarcodeScannerPermissionState }>;
  requestPermissions(): Promise<{ camera: BarcodeScannerPermissionState }>;
  scan(options?: { formats?: string[] }): Promise<{ barcodes: Array<{ rawValue: string }> }>;
}

/**
 * The Android shell's own `SystemBarsPlugin` (frontend/apps/android). The shell insets the
 * WebView by the system bars there (`WebViewInsets`), which leaves a strip above and
 * below showing the *window* background; this paints it with the app's colour.
 */
interface SystemBarsPlugin {
  setBackgroundColor(options: { color: string }): Promise<void>;
}

interface DocumentScannerPlugin {
  isAvailable(): Promise<{ available: boolean }>;
  scan(): Promise<
    | { cancelled: true }
    | { id: string; webPath: string; bytes: number; pageCount: number; recognizedPages: number }
  >;
  releaseScan(options: { id: string }): Promise<void>;
}

interface CapacitorPlugins {
  DocumentScanner?: DocumentScannerPlugin;
  SecureStoragePlugin?: SecureStoragePlugin;
  SystemBars?: SystemBarsPlugin;
  LocalHub?: LocalHubPlugin;
  Browser?: BrowserPlugin;
  App?: AppPlugin;
  SplashScreen?: SplashScreenPlugin;
  StatusBar?: StatusBarPlugin;
  LocalNotifications?: LocalNotificationsPlugin;
  LocalLLM?: LocalLlmPlugin;
  Camera?: CameraPlugin;
  BarcodeScanner?: BarcodeScannerPlugin;
}

export interface LocalNotification {
  id: number;
  title: string;
  body: string;
  /** Optional fire time; omit to deliver immediately. */
  schedule?: { at: Date; allowWhileIdle?: boolean };
  /**
   * Android only. The plugin takes a missing value as `true`, and then opens the system page
   * "Alarms & reminders" when the app may not set exact alarms, even for a notification without a time.
   */
  isExactNotification?: boolean;
  /** Handed back when the person taps the notification. */
  extra?: { path: string };
}

const noop = () => {};

function capacitorBridge():
  | {
      Plugins?: CapacitorPlugins;
      registerPlugin?: (name: string) => unknown;
    }
  | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }

  return (
    window as unknown as {
      Capacitor?: { Plugins?: CapacitorPlugins; registerPlugin?: (name: string) => unknown };
    }
  ).Capacitor;
}

function plugins(): CapacitorPlugins | undefined {
  return capacitorBridge()?.Plugins;
}

/**
 * LocalHub may live on `Plugins` already, or only after `registerPlugin` (same
 * pattern as CapacitorHttp). `openUrl` must go through this plugin — Capacitor
 * Browser is in-app Safari and breaks `companion://` OIDC handoff.
 */
function resolveLocalHub(): LocalHubPlugin | undefined {
  const cap = capacitorBridge();
  const existing = cap?.Plugins?.LocalHub;

  if (existing?.openUrl) {
    return existing;
  }

  try {
    const registered = cap?.registerPlugin?.('LocalHub') as LocalHubPlugin | undefined;

    if (registered?.openUrl) {
      return registered;
    }
  } catch {
    /* native binary does not expose the plugin */
  }

  return existing;
}

/**
 * Reads through to the legacy `capacitor-secure-storage-plugin` and moves whatever it finds
 * into the Local Hub's keystore-backed store, so an existing install is never asked to log in
 * again just because the credential moved house.
 *
 * **Order of operations is the safety property.** The old copy is removed only after the new
 * write has resolved. If the new write fails, the old copy stays exactly where it was and the
 * next launch tries again; the failure mode is "the value briefly exists in two places", never
 * "the value exists in none". Losing it would force a full re-login against an appliance whose
 * URL the user may no longer remember, so a duplicate is by far the cheaper mistake.
 *
 * Returns the migrated value, or null when there was nothing to migrate.
 */
async function migrateLegacySecureValue(hub: LocalHubPlugin, key: string): Promise<string | null> {
  const legacy = plugins()?.SecureStoragePlugin;

  if (!legacy) {
    return null;
  }

  let legacyValue: string | null;

  try {
    const { value } = await legacy.get({ key });

    legacyValue = value ?? null;
  } catch {
    // The legacy plugin throws when the key does not exist — the overwhelmingly common case
    // on a fresh install. Nothing to migrate.
    return null;
  }

  if (legacyValue === null) {
    return null;
  }

  await hub.secureSet({ key, value: legacyValue });

  try {
    await legacy.remove({ key });
  } catch {
    // The new copy is already durable, so a failed cleanup is cosmetic: every later read
    // finds the keystore copy first and never consults the legacy plugin again.
  }

  return legacyValue;
}

/**
 * Every key the app writes to the native credential store: the device API key, its id and
 * capability, and the paired Memory origin mirrored for native consumers. The LocalHub
 * plugin's `secureSet` accepts these and nothing else on both platforms, so a new key has to
 * be added there too (`capacitorPluginContract.test.ts` checks the three lists agree).
 */
/** The device API key's name in the credential store. Written once at sign-in, never read back. */
export const DEVICE_KEY_STORAGE_KEY = 'ci.apiKey';

export const SECURE_STORE_KEYS = [
  'ci.apiKey',
  'ci.apiKeyId',
  'ci.apiKeyCapability',
  'ci.apiBaseUrl',
] as const;

/**
 * Read a value from the OS keystore (iOS Keychain / Android Keystore) on native, the OS
 * keychain on desktop, or `localStorage` on web. Returns null when absent.
 *
 * On native this is the Local Hub plugin's `CompanionSecureStore`, which fails closed rather
 * than degrading to unencrypted storage. Any native failure is collapsed to null here — the
 * app then behaves as if signed out, which is recoverable (sign in again) and never results
 * in a credential being written somewhere weaker.
 */
export async function secureStorageGet(key: string): Promise<string | null> {
  // The device key is never read back into the page: the native side keeps it and hands out
  // short-lived tokens instead (`nativeDeviceAccessToken`). Native refuses this read too.
  if (key === DEVICE_KEY_STORAGE_KEY) {
    return null;
  }

  const hub = plugins()?.LocalHub;

  if (isNativePlatform() && hub) {
    try {
      const { value } = await hub.secureGet({ key });

      if (value !== null && value !== undefined) {
        return value;
      }

      return await migrateLegacySecureValue(hub, key);
    } catch {
      // Keystore unusable, or a stored blob that no longer decrypts. Treat as "no value":
      // the recovery is re-authentication, and nothing here writes a weaker copy.
      return null;
    }
  }

  const secure = plugins()?.SecureStoragePlugin;

  if (isNativePlatform() && secure) {
    // Native shell without the Local Hub plugin (older build). Fall back rather than lose
    // access to a credential that install already has.
    try {
      const { value } = await secure.get({ key });

      return value ?? null;
    } catch {
      // The plugin throws when the key does not exist — treat as "no value".
      return null;
    }
  }

  if (isTauriPlatform()) {
    return desktopSecureGet(key);
  }

  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

/**
 * Persist a value to the OS keystore on native, the OS keychain on desktop, or `localStorage`
 * on web.
 *
 * Failures propagate on purpose: a caller that just stored an API key needs to know if it did
 * not stick, and the native and desktop sides reject rather than falling back to unprotected
 * storage.
 */
export async function secureStorageSet(key: string, value: string): Promise<void> {
  const hub = plugins()?.LocalHub;

  if (isNativePlatform() && hub) {
    await hub.secureSet({ key, value });

    // Nothing should be left in the legacy store once the keystore copy is authoritative;
    // otherwise a stale credential lingers in the weaker store indefinitely.
    const legacy = plugins()?.SecureStoragePlugin;

    if (legacy) {
      try {
        await legacy.remove({ key });
      } catch {
        // Already absent, which is the normal case after the first migration.
      }
    }

    return;
  }

  const secure = plugins()?.SecureStoragePlugin;

  if (isNativePlatform() && secure) {
    await secure.set({ key, value });

    return;
  }

  if (isTauriPlatform()) {
    await desktopSecureSet(key, value);

    return;
  }

  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable — best-effort only.
  }
}

/** Remove a value from the OS keystore on native, the OS keychain on desktop, or `localStorage` on web. */
export async function secureStorageRemove(key: string): Promise<void> {
  const hub = plugins()?.LocalHub;
  const secure = plugins()?.SecureStoragePlugin;

  if (isNativePlatform() && (hub || secure)) {
    // Both stores are cleared: a sign-out that left a copy behind in the legacy store would
    // be worse than one that throws.
    if (hub) {
      try {
        await hub.secureRemove({ key });
      } catch {
        // Already gone — nothing to do.
      }
    }

    if (secure) {
      try {
        await secure.remove({ key });
      } catch {
        // Already gone — nothing to do.
      }
    }

    return;
  }

  if (isTauriPlatform()) {
    await desktopSecureRemove(key);

    return;
  }

  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/**
 * Desktop (Tauri) keeps its secure values in the OS keychain through `tauri-plugin-ci-auth`:
 * Keychain on macOS, Credential Manager on Windows, Secret Service on Linux. The plugin's
 * `secure_*` commands take any key the caller names, and its keychain service is shared with any
 * other app built on the plugin, so every key carries Memory's namespace.
 */
const DESKTOP_SECURE_NAMESPACE = 'memory:';

function desktopSecureKey(key: string): string {
  return `${DESKTOP_SECURE_NAMESPACE}${key}`;
}

/**
 * Reads a desktop secure value from the keychain. A keychain that refuses the read is "no value",
 * and the legacy `localStorage` copy is not consulted: a failing store must never hand back the
 * weaker copy.
 */
async function desktopSecureGet(key: string): Promise<string | null> {
  try {
    const { value } = await desktopKeychainGet(desktopSecureKey(key));

    if (value !== null && value !== undefined) {
      // The keychain copy is authoritative, so a legacy copy an earlier build left is removed.
      removeLegacyLocalStorageValue(key);

      return value;
    }

    return await migrateLegacyLocalStorageValue(key);
  } catch {
    return null;
  }
}

/**
 * Moves a value that an earlier desktop build kept in `localStorage` into the keychain, once.
 * The keychain write resolves before the `localStorage` copy is removed, so a failed write leaves
 * the old copy where it is for the next launch to retry. A failed write throws, and
 * {@link desktopSecureGet} turns that into "no value" instead of returning the weaker copy.
 */
async function migrateLegacyLocalStorageValue(key: string): Promise<string | null> {
  const legacyValue = readLegacyLocalStorageValue(key);

  if (legacyValue === null) {
    return null;
  }

  await tauriInvoke('plugin:ci-auth|secure_set', { key: desktopSecureKey(key), value: legacyValue });
  removeLegacyLocalStorageValue(key);

  return legacyValue;
}

/**
 * Reads a namespaced keychain entry through the desktop app's own `device_secure_get_command`, which
 * refuses the device key. A desktop app from before it has only the plugin's `secure_get`, so the
 * page falls back to that when the command is not there.
 */
async function desktopKeychainGet(namespacedKey: string): Promise<{ value: string | null }> {
  try {
    return await tauriInvoke<{ value: string | null }>('device_secure_get_command', { key: namespacedKey });
  } catch (error) {
    if (!isUnknownTauriCommand(error)) {
      throw error;
    }

    return tauriInvoke<{ value: string | null }>('plugin:ci-auth|secure_get', { key: namespacedKey });
  }
}

/** Whether Tauri refused a command because this desktop app does not have it (an older build). */
function isUnknownTauriCommand(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return /not found|not allowed|unknown command|command .* not/i.test(message);
}

/**
 * Stores a desktop secure value in the keychain. A refused write throws, and the value is not
 * written anywhere else.
 */
async function desktopSecureSet(key: string, value: string): Promise<void> {
  await tauriInvoke('plugin:ci-auth|secure_set', { key: desktopSecureKey(key), value });
  removeLegacyLocalStorageValue(key);
}

/**
 * Removes a desktop secure value from the keychain and from any legacy `localStorage` copy. A
 * keychain that refuses the delete is swallowed, as the native branch swallows its own: sign-out
 * has already asked the server to revoke the key by the time this runs, and a throw here would
 * leave the screen signed in. The keychain keeps its copy in that case, and no weaker copy is
 * written.
 */
async function desktopSecureRemove(key: string): Promise<void> {
  try {
    await tauriInvoke('plugin:ci-auth|secure_remove', { key: desktopSecureKey(key) });
  } catch {
    // Already gone, or the keychain refused. Either way there is no weaker store to fall back to.
  }

  removeLegacyLocalStorageValue(key);
}

function readLegacyLocalStorageValue(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function removeLegacyLocalStorageValue(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Storage unavailable — nothing to clear.
  }
}

/**
 * Call a command registered on the Tauri desktop shell's Rust side
 * (`frontend/apps/desktop/src-tauri/src/main.rs`). Goes through the raw
 * `window.__TAURI_INTERNALS__` bridge rather than an `@tauri-apps/api` import, for the
 * same reason every Capacitor call in this file avoids `@capacitor/*` imports: it keeps
 * this package's — and therefore the web bundle's — dependency graph free of a
 * native-shell-only package that only ever does anything inside that shell. Callers
 * must gate on `isTauriPlatform()` first; outside Tauri this bridge doesn't exist.
 */
async function tauriInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const internals = (
    window as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<T> } }
  ).__TAURI_INTERNALS__;

  if (!internals) {
    throw new Error(`tauriInvoke('${command}') called outside the Tauri shell`);
  }

  return internals.invoke(command, args);
}

/**
 * Open a sign-in URL outside the app webview, or navigate normally on web.
 *
 * Android LocalHub.openUrl presents Chrome Auth Tab (in-app sheet, shared Chrome
 * cookies, `companion://` returned into `appUrlOpen`). iOS uses
 * `UIApplication.shared.open` — never Capacitor Browser. Browser presents
 * SFSafariViewController, which swallows `companion://` and breaks OIDC token
 * handoff (and never appears under our UIScene SceneDelegate).
 *
 * Desktop (Tauri) is a third, distinct native shell — see isTauriPlatform's doc
 * comment for why it isn't folded into the isNativePlatform() checks above. Same
 * reasoning as iOS applies here too: OAuth must run in a browser the user already
 * trusts and may already be signed into, never this app's own embedded webview.
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (isNativePlatform()) {
    const hub = resolveLocalHub();

    if (!hub?.openUrl) {
      throw new Error('Could not open the system browser for sign-in.');
    }

    await hub.openUrl({ url });

    return;
  }

  if (isTauriPlatform()) {
    await tauriInvoke('open_external_url_command', { url });

    return;
  }

  if (typeof window !== 'undefined') {
    window.location.assign(url);
  }
}

/**
 * Open a link that is not a sign-in outside the app: a provider's page, say. On Android it
 * goes to whichever app handles it (the browser, or the provider's own app) rather than the
 * sign-in Auth Tab, which hands any `companion://` address the page navigates to back to
 * the app as a sign-in result. iOS opens Safari either way. Elsewhere this is
 * {@link openExternalUrl}.
 */
export async function openLinkOutsideApp(url: string): Promise<void> {
  if (isNativePlatform()) {
    const hub = resolveLocalHub();

    if (!hub?.openUrl) {
      throw new Error('Could not open the link outside the app.');
    }

    await hub.openUrl({ url, external: true });

    return;
  }

  await openExternalUrl(url);
}

/** User dismissed the in-app sign-in sheet. Callers should stay quiet. */
export class AuthSessionCancelledError extends Error {
  constructor() {
    super('Sign-in cancelled');
    this.name = 'AuthSessionCancelledError';
  }
}

function isAuthSessionCancel(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'CANCELLED',
  );
}

/**
 * Sign-in / registration in an in-app sheet on iOS (`ASWebAuthenticationSession`).
 * The sheet returns `companion://` to the app, which the existing deep-link
 * listener finishes. Android falls through to {@link openExternalUrl}, which
 * presents Chrome Auth Tab. Desktop and web open the system browser.
 */
export async function openAuthSession(url: string, callbackScheme = 'companion'): Promise<void> {
  if (!isIosPlatform()) {
    await openExternalUrl(url);

    return;
  }

  const hub = resolveLocalHub();

  if (!hub?.startAuthSession) {
    throw new Error('Could not open the sign-in sheet.');
  }

  try {
    await hub.startAuthSession({ url, callbackScheme });
  } catch (err: unknown) {
    if (isAuthSessionCancel(err)) {
      throw new AuthSessionCancelledError();
    }

    throw err;
  }
}

/**
 * Always-mode background samples on both native platforms. Returns a stop function, or
 * `null` off native.
 *
 * iOS: significant-change monitoring, which fires when the phone moves a meaningful
 * distance and does not turn on the blue location indicator. Every event is a fix for the
 * caller to queue.
 *
 * Android: motion-gated sampling in the LocalHub plugin. GPS runs only while the phone is
 * moving, and each fix that clears the gate is queued into the outbox natively -- which is
 * what keeps working after the WebView is gone -- and then also delivered here. The caller
 * queues it again; the shared `source_id` makes that a no-op.
 *
 * This is the only recorder on either platform: there is no on-screen trail.
 * `@capacitor-community/background-geolocation`, which used to provide one, held a 1 Hz
 * high-accuracy GPS request that our own location foreground service kept alive in the
 * background, doubling every trip's trail and undoing the battery saving.
 */
export async function startSignificantLocationUpdates(
  options: SignificantLocationOptions,
  onLocation: (location: NativeLocationEvent) => void,
  onError: (error: NativeLocationError) => void,
): Promise<(() => Promise<void>) | null> {
  const hub = plugins()?.LocalHub;

  if (!isNativePlatform() || !hub?.startSignificantLocationUpdates || !hub.addListener) {
    return null;
  }

  // The native monitor is one per process, not one per caller. A React effect that re-runs
  // (every dependency change, and twice per mount in development) starts a second session
  // and then runs the first one's cleanup -- which, if it reached the plugin, would stop the
  // session the newer effect just started. So each start takes a generation number and a
  // stop only reaches the plugin while its generation is still the latest; a superseded stop
  // just drops its own listeners. Seen on a device: start, start, stop within 200 ms left
  // Android's tracker disarmed while the hook believed Always was on.
  const generation = ++significantLocationGeneration;

  const locationHandle = await hub.addListener('significantLocation', (event) => {
    onLocation(event);
  });
  const errorHandle = await hub.addListener('significantLocationError', (event) => {
    onError({ code: event.code ?? 'UNKNOWN', message: 'Significant location updates stopped.' });
  });

  try {
    await hub.startSignificantLocationUpdates(options);
  } catch (err) {
    await locationHandle.remove();
    await errorHandle.remove();
    throw err;
  }

  return async () => {
    await locationHandle.remove();
    await errorHandle.remove();

    if (generation === significantLocationGeneration) {
      await hub.stopSignificantLocationUpdates?.();
    }
  };
}

let significantLocationGeneration = 0;

/**
 * Settings -> Location's "Upload in the background". The phone apps' plugin uploads fixes its
 * tracker queued while the app was closed. In a browser, or when the plugin call fails,
 * resolves unsupported so the setting stays hidden.
 */
export async function getBackgroundUpload(): Promise<BackgroundUploadState> {
  const hub = plugins()?.LocalHub;

  if (!isNativePlatform() || !hub?.getBackgroundUpload) {
    return BACKGROUND_UPLOAD_UNSUPPORTED;
  }

  try {
    return await hub.getBackgroundUpload();
  } catch {
    return BACKGROUND_UPLOAD_UNSUPPORTED;
  }
}

/**
 * The phone apps' background replica sync (LocalHub: Android `replica/`, iOS
 * `ReplicaBackgroundSync.swift`): the app's PowerSync client hands it a config each time it
 * connects, claims the replica before connecting, and releases it once disconnected, so the two
 * never sync the same file at once. In a browser these do nothing. Failures are swallowed --
 * the app's own sync must not depend on the background one.
 */
function replicaSyncHub(): LocalHubPlugin | undefined {
  return isNativePlatform() ? plugins()?.LocalHub : undefined;
}

export async function configureNativeReplicaSync(options: NativeReplicaSyncOptions): Promise<void> {
  try {
    await replicaSyncHub()?.configureBackgroundSync?.(options);
  } catch (error) {
    console.warn('[PowerSync] Could not configure background sync', error);
  }
}

/** Resolves once no background run is syncing the replica (or after the plugin's own timeout). */
export async function claimNativeReplica(): Promise<void> {
  try {
    const result = await replicaSyncHub()?.claimReplica?.();

    if (result && !result.free) {
      console.warn('[PowerSync] A background sync did not stop in time; connecting anyway');
    }
  } catch (error) {
    console.warn('[PowerSync] Could not claim the replica from background sync', error);
  }
}

export async function releaseNativeReplica(): Promise<void> {
  try {
    await replicaSyncHub()?.releaseReplica?.();
  } catch {
    // The activity going away releases it natively too.
  }
}

export async function clearNativeReplicaSync(): Promise<void> {
  try {
    await replicaSyncHub()?.clearBackgroundSync?.();
  } catch (error) {
    console.warn('[PowerSync] Could not turn background sync off', error);
  }
}

/** Turn background upload on or off; resolves the state the plugin now holds. */
export async function setBackgroundUpload(enabled: boolean): Promise<BackgroundUploadState> {
  const hub = plugins()?.LocalHub;

  if (!isNativePlatform() || !hub?.setBackgroundUpload) {
    return BACKGROUND_UPLOAD_UNSUPPORTED;
  }

  return hub.setBackgroundUpload({ enabled });
}

/**
 * Opens this app's OS settings page so the user can raise the location grant to Always /
 * Allow all the time. No-op on web. The same screen {@link openNativeAppSettings} opens on
 * iOS; kept as its own name because the settings section means "fix the background-location
 * grant" by it, and because this one opens on Android too.
 */
export async function openNativeLocationSettings(): Promise<void> {
  const hub = plugins()?.LocalHub;

  if (!isNativePlatform() || !hub?.openAppSettings) {
    return;
  }

  try {
    await hub.openAppSettings();
  } catch {
    // Best-effort — nothing to recover into if the OS refuses.
  }
}

/**
 * iOS-only one-shot high-accuracy fix — e.g. "use my current location" when placing a
 * pin. Does not enqueue a tracking outbox record. `null` on other platforms/web, where
 * {@link getCurrentDeviceLocation} falls back to the browser Geolocation API instead.
 */
export async function getNativeCurrentLocation(): Promise<NativeCurrentLocation | null> {
  const hub = plugins()?.LocalHub;

  if (!isIosPlatform() || !hub?.getCurrentLocation) {
    return null;
  }

  return hub.getCurrentLocation();
}

const LOCATION_AUTH_STATUSES: readonly NativeLocationAuthorization[] = [
  'notDetermined',
  'denied',
  'restricted',
  'whenInUse',
  'always',
  'unsupported',
];

function asLocationAuthorization(status: string | undefined): NativeLocationAuthorization {
  if (status && (LOCATION_AUTH_STATUSES as readonly string[]).includes(status)) {
    return status as NativeLocationAuthorization;
  }

  return 'unsupported';
}

/** iOS Core Location authorization. `unsupported` on web and Android. */
export async function getNativeLocationAuthorization(): Promise<NativeLocationAuthorization> {
  const hub = plugins()?.LocalHub;

  if (!isIosPlatform() || !hub?.getLocationAuthorization) {
    return 'unsupported';
  }

  try {
    const result = await hub.getLocationAuthorization();

    return asLocationAuthorization(result.status);
  } catch {
    return 'unsupported';
  }
}

/**
 * Prompt When In Use (`always: false`) or Always (`always: true`).
 * iOS 13+ shows When In Use first when status is still not determined; call
 * again with `always: true` after that grant. `unsupported` on web/Android.
 */
export async function requestNativeLocationAuthorization(options: {
  always: boolean;
}): Promise<NativeLocationAuthorization> {
  const hub = plugins()?.LocalHub;

  if (!isIosPlatform() || !hub?.requestLocationAuthorization) {
    return 'unsupported';
  }

  try {
    const result = await hub.requestLocationAuthorization(options);

    return asLocationAuthorization(result.status);
  } catch {
    return 'unsupported';
  }
}

/**
 * Best available device fix: iOS Core Location when the native plugin is
 * present, otherwise the browser Geolocation API (Android / web).
 */
export async function getCurrentDeviceLocation(): Promise<NativeCurrentLocation> {
  if (isIosPlatform()) {
    try {
      const native = await getNativeCurrentLocation();

      if (native) {
        return native;
      }
    } catch (error) {
      throw toDeviceLocationError(error);
    }
  }

  return webCurrentLocation();
}

function toDeviceLocationError(error: unknown): DeviceLocationError {
  const message = error instanceof Error ? error.message : String(error);

  if (/denied|restricted/i.test(message)) {
    return new DeviceLocationError(message, 'denied');
  }

  if (/timed? ?out/i.test(message)) {
    return new DeviceLocationError(message, 'timeout');
  }

  return new DeviceLocationError(message || 'Location is unavailable', 'unavailable');
}

function webCurrentLocation(): Promise<NativeCurrentLocation> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    return Promise.reject(new DeviceLocationError('Geolocation is unavailable', 'unavailable'));
  }

  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: position.coords.accuracy,
        });
      },
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          reject(new DeviceLocationError(error.message || 'Location permission was denied', 'denied'));

          return;
        }

        if (error.code === error.TIMEOUT) {
          reject(new DeviceLocationError(error.message || 'Timed out waiting for a location fix', 'timeout'));

          return;
        }

        reject(new DeviceLocationError(error.message || 'Location is unavailable', 'unavailable'));
      },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 5_000 },
    );
  });
}

/**
 * Opens the OS settings screen for the one-shot "use my current location" permission
 * (`CurrentLocationField`). iOS-only — Android/web show an inline message instead. For
 * the continuous background-tracking permission, see {@link openNativeLocationSettings}.
 */
export async function openNativeAppSettings(): Promise<void> {
  const hub = plugins()?.LocalHub;

  if (isIosPlatform() && hub?.openAppSettings) {
    await hub.openAppSettings();
  }
}

/** Dismiss the in-app browser after an OIDC redirect. No-op on web or if already closed. */
export async function closeBrowser(): Promise<void> {
  const browser = plugins()?.Browser;

  if (isNativePlatform() && browser?.close) {
    try {
      await browser.close();
    } catch {
      // Already dismissed — ignore.
    }
  }
}

/**
 * URL that launched the app (custom-scheme cold start). Used to finish Portal PKCE
 * after iOS killed the webview while Safari was on the Portal. Null on web.
 */
export async function getLaunchUrl(): Promise<string | null> {
  const app = plugins()?.App;

  if (!isNativePlatform() || !app?.getLaunchUrl) {
    return null;
  }

  try {
    const result = await app.getLaunchUrl();

    return result?.url ?? null;
  } catch {
    return null;
  }
}

/**
 * Subscribe to the Android hardware back button. `handler` receives whether the
 * webview can navigate back. Returns an unsubscribe function. No-op on web/iOS (the
 * event never fires), where it returns a no-op cleanup.
 */
export async function addBackButtonListener(handler: (canGoBack: boolean) => void): Promise<() => void> {
  const app = plugins()?.App;

  if (!isNativePlatform() || !app) {
    return noop;
  }

  const handle = await app.addListener('backButton', (event) => handler(Boolean(event?.canGoBack)));

  return () => {
    void handle.remove();
  };
}

/**
 * Subscribe to foreground/background transitions. Returns an unsubscribe function.
 * No-op on web.
 */
export async function addAppStateListener(handler: (isActive: boolean) => void): Promise<() => void> {
  const app = plugins()?.App;

  if (!isNativePlatform() || !app) {
    return noop;
  }

  const handle = await app.addListener('appStateChange', (event) => handler(Boolean(event?.isActive)));

  return () => {
    void handle.remove();
  };
}

/**
 * Whether this page has asked `take_pending_deep_link_command` yet, per Tauri bridge object.
 *
 * The shell keeps one pending link and gives it to the first caller. A page mounts more than
 * one listener at once: useAuth's sign-in callback and WidgetDeepLinkRouter. When the widget
 * router asked first, a sign-in link that started the app went to a listener that ignores it and
 * the window stayed on the sign-in screen. So the page takes the link once and dispatches it as a
 * live `companion-deep-link` event, which every listener subscribed at that moment receives, each
 * ignoring what is not for it. A listener that subscribes after that does not get it again, the
 * same as a live link it missed: the widget router subscribes again on every navigation and would
 * otherwise send the person back to the same page each time. Keyed by the bridge object, so a page
 * (and a test that installs its own bridge) takes once.
 */
const pendingDeepLinkDeliveries = new WeakMap<object, Promise<void>>();

/**
 * Whether this page is in a Memory Desktop window other than the main one. The shell opens
 * Memory's own pages from a new-window link in windows labelled "memory-1" and on. It hands
 * deep links to the main window only and doesn't let those windows take one, so asking there
 * only fails and logs. Tauri puts the window's label on the bridge before the page runs, so
 * this asks the shell nothing. A bridge without a label (an older shell, a test) counts as the
 * main window.
 */
function isOtherDesktopWindow(bridge: object): boolean {
  const label = (bridge as { metadata?: { currentWindow?: { label?: unknown } } }).metadata?.currentWindow
    ?.label;

  return typeof label === 'string' && label !== 'main';
}

function deliverPendingDeepLinkOnce(): Promise<void> {
  const bridge = (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__;

  if (isOtherDesktopWindow(bridge)) {
    return Promise.resolve();
  }

  let delivery = pendingDeepLinkDeliveries.get(bridge);

  if (!delivery) {
    // `take_pending_deep_link_command` resolves with `null` (never rejects) for the
    // ordinary "nothing pending" case — its Rust impl returns Option<String>. A
    // REJECTION here is therefore always a real failure (an ACL/permission denial is
    // the one seen in practice: the capability granting this command IPC reachability
    // must list the origin the webview navigated to). Keep the same `null` fallback so
    // callers are unaffected, but log the failure instead of silently discarding it.
    // A failed take handed nothing over, so the next listener that subscribes asks again.
    delivery = tauriInvoke<string | null>('take_pending_deep_link_command')
      .catch((err: unknown) => {
        console.error('take_pending_deep_link_command failed', err);
        pendingDeepLinkDeliveries.delete(bridge);

        return null;
      })
      .then((pending) => {
        if (pending) {
          window.dispatchEvent(new CustomEvent('companion-deep-link', { detail: pending }));
        }
      });
    pendingDeepLinkDeliveries.set(bridge, delivery);
  }

  return delivery;
}

/**
 * Subscribe to deep links opened into the app (custom URL scheme / universal links).
 * `handler` receives the full URL string. Used to complete native "Sign in with CI
 * Portal": the system browser redirects to `companion://oidc/callback?...` and that
 * URL surfaces here. Returns an unsubscribe function. No-op on web, where it returns
 * a no-op cleanup.
 *
 * Two shells, two delivery mechanisms:
 * - Capacitor (iOS/Android): `@capacitor/app`'s `appUrlOpen` event, live only — a
 *   COLD start's launch URL is a separate call the caller makes itself
 *   (`getLaunchUrl`, see useAuth.ts), not this function.
 * - Tauri (desktop): the Rust side (`main.rs`) already unifies cold-start AND
 *   warm-start delivery into one place, so there is no separate getLaunchUrl-shaped
 *   call needed here — this function alone covers both. It (a) subscribes to the live
 *   `companion-deep-link` DOM event `main.rs` dispatches, then (b) has the page take
 *   the URL that arrived before any listener was up (true cold start, or a warm-start
 *   delivery that raced page load) once and dispatch it as that same event, so every
 *   listener mounted alongside this one gets it (see deliverPendingDeepLinkOnce). A
 *   plain `window.addEventListener` — no `@tauri-apps/api` import needed, matching
 *   this file's Capacitor-free-import philosophy, because `main.rs` dispatches a
 *   standard DOM CustomEvent rather than a Tauri-specific one.
 */
export async function addAppUrlOpenListener(handler: (url: string) => void): Promise<() => void> {
  const app = plugins()?.App;

  if (isNativePlatform() && app) {
    const handle = await app.addListener('appUrlOpen', (event) => {
      if (event?.url) {
        handler(event.url);
      }
    });

    return () => {
      void handle.remove();
    };
  }

  if (isTauriPlatform()) {
    const onDeepLink = (event: Event) => {
      const url = (event as CustomEvent<string>).detail;

      if (typeof url === 'string') {
        handler(url);
      }
    };

    // Subscribed before the pending link is taken, so it reaches this listener as well as the
    // others the page mounted alongside it.
    window.addEventListener('companion-deep-link', onDeepLink);
    await deliverPendingDeepLinkOnce();

    return () => {
      window.removeEventListener('companion-deep-link', onDeepLink);
    };
  }

  return noop;
}

/** Where a "Download recommended model" started in Memory Desktop has got. */
export type DesktopModelDownload =
  | { state: 'idle' }
  | { state: 'downloading'; model: string; completedBytes: number; totalBytes: number }
  | { state: 'switching'; model: string }
  | {
      state: 'done';
      downloaded: string[];
      chatModel: string;
      /** Memory was stopped from the tray when it ended, so it runs on `chatModel` only from its next start. */
      waitsForStart: boolean;
    }
  | { state: 'failed'; message: string };

/**
 * What Memory Desktop says about the models of the person's own Ollama
 * (`frontend/apps/desktop/src-tauri/src/local_model/recommended.rs`, whose field names these are).
 */
export interface DesktopRecommendedModel {
  /** The person's own Ollama serves Memory. Otherwise the app runs its own, which has the recommended models. */
  ownOllama: boolean;
  /** The chat model Memory Desktop would have downloaded for itself. */
  recommended: string;
  /** The chat model Memory runs on now for anyone who has not picked one. */
  chatModel: string | null;
  /**
   * Recommended models the person's Ollama does not have, the embedding model included. Null when it was not asked
   * (not the person's own Ollama, a download is running or one waits for Memory to start) or did not answer, which
   * says nothing about what it has.
   */
  missing: string[] | null;
  download: DesktopModelDownload;
}

/**
 * Memory Desktop's view of the recommended models, or null when there is none to ask for: not inside Memory
 * Desktop, or a Memory Desktop from before it could answer (the command is unknown to it, or not granted to this
 * page).
 */
export async function getDesktopRecommendedModel(): Promise<DesktopRecommendedModel | null> {
  if (!isTauriPlatform()) {
    return null;
  }

  try {
    return await tauriInvoke<DesktopRecommendedModel>('get_recommended_model_command');
  } catch {
    return null;
  }
}

/**
 * Has Memory Desktop download the recommended models the person's Ollama lacks and switch Memory to the
 * recommended chat model. Resolves once the download has started; follow it with
 * {@link getDesktopRecommendedModel}. Rejects with Memory Desktop's own message when it cannot start.
 */
export async function downloadDesktopRecommendedModel(): Promise<DesktopRecommendedModel> {
  return tauriInvoke<DesktopRecommendedModel>('download_recommended_model_command');
}

/** What Memory Desktop is doing to update itself (`frontend/apps/desktop/src-tauri/src/updater`). */
export type DesktopUpdatePhase = 'preparing' | 'images' | 'download' | 'verify' | 'install' | 'restart';

/** A newer Memory Desktop, as `frontend/apps/desktop/src-tauri/src/app_update.rs` describes it. */
export interface DesktopAvailableUpdate {
  version: string;
  /** The installer's size, when the release has one for this computer. */
  appSize: number | null;
  /**
   * What is left to download of the new server images for this computer's Docker, when the release says.
   * 0 when they are all here already.
   */
  serverSize: number | null;
  imageCount: number;
  /** False when the release has no installer this app can use here: then it is downloaded by hand. */
  canInstall: boolean;
  /** Installing asks for the computer's password (Linux packages, the Windows MSI). */
  asksForPassword: boolean;
  /** The GitHub release, for "What's new" and for downloading it by hand. */
  releasePage: string;
}

/** An update that is running, or the one that failed last. */
export interface DesktopUpdateProgress {
  /** Empty until Memory Desktop has checked the release again. */
  version: string;
  phase: DesktopUpdatePhase;
  doneBytes: number;
  totalBytes: number | null;
  /** Set when it failed. This version keeps running. */
  error: string | null;
}

/** Everything Settings > App updates and the update reminder show. */
export interface DesktopUpdateStatus {
  currentVersion: string;
  /** When the update feed last answered (RFC 3339). */
  lastChecked: string | null;
  checking: boolean;
  checkError: string | null;
  update: DesktopAvailableUpdate | null;
  progress: DesktopUpdateProgress | null;
  /** "Tell me when an update is ready". */
  reminders: boolean;
  /** Where every release can be downloaded by hand. */
  releasesPage: string;
}

/** The DOM event Memory Desktop sends the page whenever its update status changes. */
export const DESKTOP_UPDATE_EVENT = 'companion-desktop-update';

/**
 * Memory Desktop's update status, or null when there is none to ask for: not inside Memory Desktop,
 * or a Memory Desktop from before it could update itself (the command is unknown to it, or not
 * granted to this page). Asks nothing of the network.
 */
export async function getDesktopUpdate(): Promise<DesktopUpdateStatus | null> {
  if (!isTauriPlatform()) {
    return null;
  }

  try {
    return await tauriInvoke<DesktopUpdateStatus>('get_desktop_update_command');
  } catch {
    return null;
  }
}

/** Has Memory Desktop ask its update feed now. Resolves with what it found. */
export async function checkDesktopUpdate(): Promise<DesktopUpdateStatus> {
  return tauriInvoke<DesktopUpdateStatus>('check_desktop_update_command');
}

/**
 * Starts the update to the newest version: Memory Desktop downloads the new Memory parts and the
 * app, installs it and restarts. Resolves once it has started; follow it with
 * {@link getDesktopUpdate}. Rejects with Memory Desktop's own message when it cannot start.
 */
export async function startDesktopUpdate(): Promise<DesktopUpdateStatus> {
  return tauriInvoke<DesktopUpdateStatus>('start_desktop_update_command');
}

/** Turns "Tell me when an update is ready" on or off. Memory Desktop keeps it, for its tray too. */
export async function setDesktopUpdateReminders(enabled: boolean): Promise<DesktopUpdateStatus> {
  return tauriInvoke<DesktopUpdateStatus>('set_desktop_update_reminders_command', { enabled });
}

/**
 * Calls `handler` each time Memory Desktop says its update status changed. `openSettings` is true
 * when the person chose "Update to" in the tray, which asks the page to show Settings > App updates.
 * Returns the unsubscribe. Outside Memory Desktop nothing ever arrives.
 */
export function onDesktopUpdate(
  handler: (status: DesktopUpdateStatus, openSettings: boolean) => void,
): () => void {
  if (typeof window === 'undefined') {
    return noop;
  }

  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ status?: DesktopUpdateStatus; openSettings?: boolean }>).detail;

    if (detail?.status) {
      handler(detail.status, detail.openSettings === true);
    }
  };

  window.addEventListener(DESKTOP_UPDATE_EVENT, listener);

  return () => window.removeEventListener(DESKTOP_UPDATE_EVENT, listener);
}

/** Quit the native app (Android). No-op on web/iOS (iOS has no programmatic exit). */
export async function exitApp(): Promise<void> {
  const app = plugins()?.App;

  if (isNativePlatform() && app) {
    await app.exitApp();
  }
}

/** Dismiss the native splash screen once the web app has mounted. No-op on web. */
export async function hideSplashScreen(): Promise<void> {
  const splash = plugins()?.SplashScreen;

  if (isNativePlatform() && splash) {
    try {
      await splash.hide();
    } catch {
      // Splash may already be hidden — ignore.
    }
  }
}

/**
 * Apply the native status-bar appearance. Capacitor's names are backwards from English:
 * `'DARK'` is *light* glyphs for a dark background, `'LIGHT'` is *dark* glyphs for a
 * light background. `backgroundColor` is Android-only.
 */
export async function setStatusBarStyle(style: 'DARK' | 'LIGHT', backgroundColor?: string): Promise<void> {
  const statusBar = plugins()?.StatusBar;

  if (!isNativePlatform() || !statusBar) {
    return;
  }

  try {
    await statusBar.setStyle({ style });

    if (backgroundColor) {
      // Android-only; iOS ignores it (the bar is translucent over the webview).
      await statusBar.setBackgroundColor({ color: backgroundColor });
    }
  } catch {
    // Plugin unavailable or unsupported on this platform — ignore.
  }
}

/**
 * Android only. Paints the window behind the status and navigation bars with the app's
 * resolved background colour. On Android 15+ the WebView is inset by the system bars
 * (`WebViewInsets` in the Android shell), so those
 * strips show the window background rather than web content, and without this call they
 * show the launch splash drawable. Pair it with {@link setStatusBarStyle} on every theme
 * change. A no-op on iOS and web, and when the shell predates the plugin.
 */
export async function setSystemBarsBackground(color: string): Promise<void> {
  const systemBars = plugins()?.SystemBars;

  if (!isAndroidPlatform() || !systemBars) {
    return;
  }

  try {
    await systemBars.setBackgroundColor({ color });
  } catch {
    // Older shell without the plugin, or the activity is gone — ignore.
  }
}

/**
 * Whether OS notification permission is already granted. Returns false on web and
 * when the plugin is unavailable, so callers can gate a permission prompt.
 */
export async function hasNotificationPermission(): Promise<boolean> {
  const notifications = plugins()?.LocalNotifications;

  if (!isNativePlatform() || !notifications) {
    return false;
  }

  try {
    const { display } = await notifications.checkPermissions();

    return display === 'granted';
  } catch {
    return false;
  }
}

/**
 * Prompt for OS notification permission (no-op if already decided). Returns whether
 * permission is granted afterward. No-op → false on web.
 */
export async function requestNotificationPermission(): Promise<boolean> {
  const notifications = plugins()?.LocalNotifications;

  if (!isNativePlatform() || !notifications) {
    return false;
  }

  try {
    const current = await notifications.checkPermissions();
    const { display } = current.display === 'prompt' ? await notifications.requestPermissions() : current;

    return display === 'granted';
  } catch {
    return false;
  }
}

/**
 * Whether a notification with a time comes at that minute. Android 14 and later do not allow it to a
 * new install until the person turns it on, and then a reminder can come an hour late, sometimes more. True on
 * iOS and on Android 11 and older, which have no such setting.
 */
export async function canScheduleExactNotifications(): Promise<boolean> {
  const notifications = plugins()?.LocalNotifications;

  if (!isAndroidPlatform()) {
    return true;
  }

  try {
    const setting = await notifications?.checkExactNotificationSetting?.();

    return setting?.exact_alarm === 'granted';
  } catch {
    return false;
  }
}

/**
 * Open Android's page "Alarms & reminders" for this app. Resolves when the person is back, with
 * whether exact times are allowed now. Say what the page is for before calling this.
 */
export async function openExactNotificationSettings(): Promise<boolean> {
  try {
    await plugins()?.LocalNotifications?.changeExactNotificationSetting?.();
  } catch {
    // No such page on this phone. The answer below says what is allowed.
  }

  return canScheduleExactNotifications();
}

/**
 * Deliver a local notification (immediately, or at `at`). Requests permission first if
 * needed. Returns whether it was scheduled. One with a time also comes while an unused phone
 * sleeps (Android's Doze), and at its minute if {@link canScheduleExactNotifications}. It never
 * opens a settings page. A tap on it opens the app at `path`. No-op → false on web. For server-pushed
 * notifications the backend needs APNs/FCM wiring + a device-token endpoint (deferred).
 */
export async function scheduleLocalNotification(
  title: string,
  body: string,
  options: { id?: number; at?: Date; path?: string } = {},
): Promise<boolean> {
  const notifications = plugins()?.LocalNotifications;

  if (!isNativePlatform() || !notifications) {
    return false;
  }

  if (!(await requestNotificationPermission())) {
    return false;
  }

  try {
    // A stable-ish default id derived from the title so repeat calls coalesce rather
    // than stack; callers that need distinct notifications should pass an explicit id.
    const id = options.id ?? (Math.abs(hashString(title)) % 2_000_000_000) + 1;

    await notifications.schedule({
      notifications: [
        {
          id,
          title,
          body,
          isExactNotification: options.at !== undefined && (await canScheduleExactNotifications()),
          ...(options.at ? { schedule: { at: options.at, allowWhileIdle: true } } : {}),
          ...(options.path ? { extra: { path: options.path } } : {}),
        },
      ],
    });

    return true;
  } catch {
    return false;
  }
}

/**
 * Subscribe to taps on local notifications that name a page (see {@link scheduleLocalNotification}).
 * A tap that started the app is delivered too. Returns an unsubscribe function. No-op on web.
 */
export async function addNotificationTapListener(handler: (path: string) => void): Promise<() => void> {
  const notifications = plugins()?.LocalNotifications;

  if (!isNativePlatform() || !notifications?.addListener) {
    return noop;
  }

  const handle = await notifications.addListener('localNotificationActionPerformed', (event) => {
    const path = event.notification?.extra?.path;

    if (typeof path === 'string') {
      handler(path);
    }
  });

  return () => {
    void handle.remove();
  };
}

/** Cancel a previously scheduled native reminder; false when the shell cannot cancel. */
export async function cancelLocalNotification(id: number): Promise<boolean> {
  const notifications = plugins()?.LocalNotifications;
  if (!isNativePlatform() || !notifications?.cancel) {
    return false;
  }

  try {
    await notifications.cancel({ notifications: [{ id }] });

    return true;
  } catch {
    return false;
  }
}

/**
 * Open the system camera for a still. Returns a `File` ready to POST to
 * `/api/files/upload`, or `null` when the plugin is missing or the user cancels.
 * Web callers should fall through to a capture file input.
 */
export async function takeNativePhoto(): Promise<File | null> {
  const camera = plugins()?.Camera;

  if (!isNativePlatform() || !camera?.getPhoto) {
    return null;
  }

  try {
    await camera.requestPermissions?.({ permissions: ['camera'] });
  } catch {
    // Permission prompt is best-effort; getPhoto will fail clearly if denied.
  }

  try {
    const photo = await camera.getPhoto({
      quality: 90,
      allowEditing: false,
      resultType: 'uri',
      source: 'CAMERA',
      saveToGallery: false,
    });

    return nativePhotoToFile(photo);
  } catch {
    return null;
  }
}

async function nativePhotoToFile(photo: {
  dataUrl?: string;
  webPath?: string;
  format?: string;
}): Promise<File | null> {
  const format = (photo.format || 'jpeg').replace(/^jpg$/i, 'jpeg');
  const ext = format === 'jpeg' ? 'jpg' : format;
  const name = `IMG_${Date.now()}.${ext}`;

  if (photo.webPath) {
    try {
      const response = await fetch(photo.webPath);
      const blob = await response.blob();
      const type = blob.type || `image/${format}`;

      return new File([blob], name, { type });
    } catch {
      // Fall through to dataUrl if the capacitor file URL could not be read.
    }
  }

  if (photo.dataUrl) {
    return fileFromDataUrl(photo.dataUrl, name, `image/${format}`);
  }

  return null;
}

function fileFromDataUrl(dataUrl: string, name: string, fallbackType: string): File | null {
  const comma = dataUrl.indexOf(',');

  if (comma < 0) {
    return null;
  }

  const header = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  const mime = /data:([^;]+)/.exec(header)?.[1] ?? fallbackType;

  try {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }

    return new File([bytes], name, { type: mime });
  } catch {
    return null;
  }
}

/** Only the installed iOS bundle may present VisionKit or read a protected handoff. */
function documentScanner(): DocumentScannerPlugin | undefined {
  if (
    !isIosPlatform() ||
    window.location?.protocol !== 'capacitor:' ||
    window.location.host !== 'localhost' ||
    window.top !== window
  ) {
    return undefined;
  }

  return plugins()?.DocumentScanner;
}

/** No permission prompt. Older shells and devices without VisionKit use the ordinary file picker. */
export async function canScanNativeDocument(): Promise<boolean> {
  try {
    const scanner = documentScanner();

    return Boolean(scanner && (await scanner.isAvailable()).available === true);
  } catch {
    return false;
  }
}

export interface NativeDocumentScan {
  file: File;
  pageCount: number;
  /** A page with some text can still contain mistakes. Zero is a valid image-only scan. */
  recognizedPages: number;
}

/**
 * Return a local PDF for review, or null when the user dismissed the camera.
 * Keep both the document and appliance credentials off the network until the user imports it.
 */
export async function scanNativeDocument(): Promise<NativeDocumentScan | null> {
  const scanner = documentScanner();

  if (!scanner) {
    throw new Error('Document scanning is unavailable here.');
  }

  const result = await scanner.scan();

  if ('cancelled' in result) {
    return null;
  }

  const { id, webPath, bytes, pageCount, recognizedPages } = result;

  try {
    if (
      !documentScanner() ||
      !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) ||
      !webPath.startsWith('capacitor://localhost/_capacitor_file_/') ||
      !webPath.endsWith(`/MemoryDocumentScans/${id}.pdf`) ||
      /[?#%\\]|\/\.\.?\//.test(webPath) ||
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > 16 * 1024 * 1024 ||
      !Number.isInteger(pageCount) ||
      pageCount < 1 ||
      pageCount > 12 ||
      !Number.isInteger(recognizedPages) ||
      recognizedPages < 0 ||
      recognizedPages > pageCount
    ) {
      throw new Error('Invalid document scan.');
    }

    const response = await fetch(webPath, { cache: 'no-store', credentials: 'omit', redirect: 'error' });

    if (!response.ok || response.redirected) {
      throw new Error('Could not read the scanned document.');
    }

    const pdf = await response.blob();

    if (pdf.size !== bytes || (await pdf.slice(0, 5).text()) !== '%PDF-') {
      throw new Error('The scan was incomplete. Please scan again.');
    }

    const file = new File([pdf], `Scan-${Date.now()}.pdf`, { type: 'application/pdf' });

    return { file, pageCount, recognizedPages };
  } finally {
    // A native expiry and a startup sweep also cover an interrupted app or an old bridge.
    await scanner.releaseScan({ id }).catch(noop);
  }
}

export type BarcodeScanErrorCode = 'denied' | 'unavailable';

/**
 * Camera-permission refusal or scanner failure from {@link scanQrCode}. The user simply
 * closing the scanner is not an error — that resolves to `null` instead, matching how
 * {@link takeNativePhoto} treats a cancelled camera.
 */
export class BarcodeScanError extends Error {
  readonly code: BarcodeScanErrorCode;

  constructor(message: string, code: BarcodeScanErrorCode) {
    super(message);
    this.name = 'BarcodeScanError';
    this.code = code;
  }
}

export function isBarcodeScanError(error: unknown): error is BarcodeScanError {
  return error instanceof Error && error.name === 'BarcodeScanError' && 'code' in error;
}

/**
 * Opens the native QR scanner (`@capacitor-mlkit/barcode-scanning`'s ready-to-use `scan()`
 * — a full-screen native camera UI, not a WebView overlay) and returns the raw decoded
 * string of the first barcode found. Restricted to the QR format: this is used to read a
 * Memory Server URL, not a general-purpose barcode reader.
 *
 * Returns `null` on web, when the plugin is missing, or when the user backs out of the
 * scanner without scanning anything — none of those are errors the caller should surface.
 * Throws {@link BarcodeScanError} with code `'denied'` when camera permission is refused,
 * and `'unavailable'` for any other scan failure (e.g. no Google Play Services on
 * Android), so the caller can show a message distinct from a plain cancel.
 */
export async function scanQrCode(): Promise<string | null> {
  const scanner = plugins()?.BarcodeScanner;

  if (!isNativePlatform() || !scanner) {
    return null;
  }

  // iOS gates scan() on the OS camera permission; Android's scan() opens Google Play
  // Services' own scanner activity and manages permission itself, so a 'denied' result
  // here is only ever meaningful on iOS. Best-effort: if checkPermissions/requestPermissions
  // itself throws (e.g. an older plugin build), fall through and let scan() fail clearly.
  try {
    const current = await scanner.checkPermissions();
    const needsPrompt = current.camera === 'prompt' || current.camera === 'prompt-with-rationale';
    const status = needsPrompt ? (await scanner.requestPermissions()).camera : current.camera;

    if (status === 'denied') {
      throw new BarcodeScanError('Camera access is needed to scan a QR code.', 'denied');
    }
  } catch (error) {
    if (isBarcodeScanError(error)) {
      throw error;
    }
  }

  try {
    const { barcodes } = await scanner.scan({ formats: ['QR_CODE'] });

    return barcodes[0]?.rawValue ?? null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (/denied|permission/i.test(message)) {
      throw new BarcodeScanError('Camera access is needed to scan a QR code.', 'denied');
    }

    if (/cancel/i.test(message)) {
      // The user backed out of the scanner — not an error.
      return null;
    }

    throw new BarcodeScanError('Could not open the scanner.', 'unavailable');
  }
}

/** Small deterministic string hash (djb2) for deriving stable notification ids. */
function hashString(value: string): number {
  let hash = 5381;

  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }

  return hash | 0;
}

// Keep in sync with apiBase.ts `STORAGE_KEY`. Native App Intents read the base URL
// from the OS keystore (they can't read the webview's localStorage), so we mirror it.
const API_BASE_URL_KEY = 'ci.apiBaseUrl';

/**
 * Mirror the configured API base URL from localStorage into the OS keystore, so native
 * App Intents (Siri/Shortcuts/Spotlight) — which run outside the webview — can reach
 * the same server. The API key is already persisted to the keystore by the auth flow,
 * so together they give an App Intent everything it needs. No-op on web.
 */
export async function syncNativeIntentConfig(): Promise<void> {
  if (!isNativePlatform() || typeof window === 'undefined') {
    return;
  }

  try {
    const baseUrl = window.localStorage.getItem(API_BASE_URL_KEY);

    if (baseUrl) {
      await secureStorageSet(API_BASE_URL_KEY, baseUrl);
    } else {
      // Keep the keystore consistent with localStorage: if the base URL was cleared,
      // drop the mirrored copy so App Intents don't keep using a stale server.
      await secureStorageRemove(API_BASE_URL_KEY);
    }
  } catch {
    // Best-effort — App Intents simply won't be configured until this succeeds.
  }
}

export interface GenerateOfflineOptions {
  /** Forwarded to the remote endpoint; the on-device engine always uses its loaded model. */
  model?: string;
  threadId?: string | null;
  enableTools?: boolean;
  enableThinking?: boolean;
  fileIds?: string[];
  /** Bearer token for the remote fallback (web session auth). Native auth uses `apiKeyHeaders()` instead. */
  authToken?: string;
  signal?: AbortSignal;
  /** Called with each incremental chunk of text, from either the local model or the remote stream. */
  onToken?: (token: string) => void;
}

export interface GenerateOfflineResult {
  text: string;
  /** Which path answered: the on-device model, or the CI-Server `/api/llm/generate` endpoint. */
  source: 'local' | 'remote';
}

/**
 * Answer `prompt` using the on-device LLM when it's present, loaded, and reports itself
 * available (native only) — falling through to the CI-Server `/api/llm/generate` endpoint
 * (same request/response shape as `useChatRequester`) on web, when the plugin is absent,
 * when `isAvailable()` says no, or on any error from the local path. Callers that already
 * called `loadModel()` (e.g. after the user opted into downloading the on-device model)
 * get a local answer; everyone else transparently gets the remote one.
 */
export async function generateOffline(
  prompt: string,
  options: GenerateOfflineOptions = {},
): Promise<GenerateOfflineResult> {
  const llm = plugins()?.LocalLLM;

  if (isNativePlatform() && llm) {
    try {
      const { available } = await llm.isAvailable();

      // `available` is a capability probe (RAM, OS version), not "a model is loaded" — a device that
      // clears the floor with nothing downloaded would otherwise fail here and only then fall back.
      if (available && (await isModelResident(llm))) {
        const text = options.onToken
          ? await generateLocalStreaming(llm, prompt, options.onToken)
          : (await llm.generate({ prompt })).text;

        return { text, source: 'local' };
      }
    } catch {
      // Local engine errored (not loaded, OOM, cancelled, ...) — fall through to remote.
    }
  }

  const text = await generateRemote(prompt, options);

  return { text, source: 'remote' };
}

/** Whether a model is loaded. A native build without `getLoadedModel` predates it, so we cannot tell and try. */
async function isModelResident(llm: LocalLlmPlugin): Promise<boolean> {
  if (!llm.getLoadedModel) {
    return true;
  }

  return (await llm.getLoadedModel()).loaded;
}

/** Drives `generateStream` + the `llmToken` event into a single buffered result, forwarding partials. */
async function generateLocalStreaming(
  llm: LocalLlmPlugin,
  prompt: string,
  onToken: (token: string) => void,
): Promise<string> {
  let full = '';

  const handle = await llm.addListener('llmToken', (event) => {
    if (event.partial) {
      full += event.partial;
      onToken(event.partial);
    }
  });

  try {
    await llm.generateStream({ prompt });

    return full;
  } finally {
    void handle.remove();
  }
}

/**
 * POSTs to `/api/llm/generate` with the same request shape `useChatRequester` uses, and
 * decodes the streamed response — a sequence of length-prefixed binary frames
 * (`[channel<<6|flags][UInt32 BE length][payload]`; see
 * `frontend/apps/web/src/components/Chat/utils/FrameDecoder.ts` and its Swift port,
 * `CompanionAPI.swift`) — keeping only channel 0 (TEXT). Kept self-contained here rather
 * than importing the web app's decoder: `@ci/common` must not depend on `@ci/fe-web`.
 */
async function generateRemote(prompt: string, options: GenerateOfflineOptions): Promise<string> {
  const res = await streamingFetch('/api/llm/generate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.authToken ? { Authorization: `Bearer ${options.authToken}` } : {}),
    },
    body: JSON.stringify({
      prompt,
      model: options.model,
      threadId: options.threadId ?? null,
      enableTools: options.enableTools ?? false,
      enableThinking: options.enableThinking ?? false,
      fileIds: options.fileIds,
    }),
    signal: options.signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(`LLM request failed (${res.status})`);
  }

  return decodeTextFrames(res.body, options.onToken);
}

const TEXT_CHANNEL = 0;
const FRAME_HEADER_BYTES = 5;

/** Reads a frame-encoded response body, returning the concatenated TEXT-channel payload. */
async function decodeTextFrames(
  body: ReadableStream<Uint8Array>,
  onToken?: (token: string) => void,
): Promise<string> {
  const reader = body.getReader();
  const textDecoder = new TextDecoder();
  let buffer = new Uint8Array(0);
  let full = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (value && value.length > 0) {
        const merged = new Uint8Array(buffer.length + value.length);

        merged.set(buffer, 0);
        merged.set(value, buffer.length);
        buffer = merged;

        while (buffer.length >= FRAME_HEADER_BYTES) {
          const header = buffer[0];
          const channel = (header >> 6) & 0b11;
          const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
          const payloadLength = view.getUint32(1, false);
          const frameSize = FRAME_HEADER_BYTES + payloadLength;

          if (buffer.length < frameSize) {
            break; // Wait for more bytes — the frame isn't fully buffered yet.
          }

          if (channel === TEXT_CHANNEL) {
            const chunk = textDecoder.decode(buffer.slice(FRAME_HEADER_BYTES, frameSize), { stream: true });

            full += chunk;
            onToken?.(chunk);
          }

          buffer = buffer.slice(frameSize);
        }
      }

      if (done) {
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  return full;
}

/**
 * Open the phone's system share sheet for a conversation export. Returns false on
 * web, where the caller can download a Blob; errors on native stay visible.
 */
export async function shareNativeTextFile(options: {
  filename: string;
  content: string;
  mimeType: string;
}): Promise<boolean> {
  if (!isNativePlatform()) {
    return false;
  }

  const hub = resolveLocalHub();
  if (!hub?.shareTextFile) {
    throw new Error('Update the Companion Memory app to share conversation files.');
  }

  await hub.shareTextFile(options);

  return true;
}

const NO_DEVICE_KEY: DeviceAccessTokenResult = {
  status: 'none',
  token: null,
  expiresAt: null,
  keyId: null,
  ownerStamp: null,
};

/**
 * A short-lived access token for this device's key, from the native side, which keeps the key
 * (`DeviceAccessTokenSource` for `startDeviceAccessTokens`). The phone asks the LocalHub plugin,
 * the desktop its own `device_access_token_command`. `none` on web, and when no key is stored.
 *
 * A native side from before tokens (a dev build served live, or a desktop app older than the
 * Memory serving its window) has no such method. Then it is signed in with nothing to send
 * (`legacy`, outdated `app`): the page never holds the key, and the app asks to be updated.
 */
export async function nativeDeviceAccessToken(options: {
  refresh: boolean;
}): Promise<DeviceAccessTokenResult> {
  if (isNativePlatform()) {
    const hub = plugins()?.LocalHub;

    if (!hub) {
      // A shell older still, with only the retired plugin: the key is where `secureStorageSet` put it.
      const secure = plugins()?.SecureStoragePlugin;

      return secure
        ? legacyDeviceKey(async () => (await secure.get({ key: DEVICE_KEY_STORAGE_KEY })).value)
        : NO_DEVICE_KEY;
    }

    if (typeof hub.deviceAccessToken !== 'function') {
      return legacyDeviceKey(async () => (await hub.secureGet({ key: DEVICE_KEY_STORAGE_KEY })).value);
    }

    const result = await hub.deviceAccessToken({ refresh: options.refresh });

    if (result.status === 'none' && (await moveLegacyDeviceKey(hub))) {
      return hub.deviceAccessToken({ refresh: options.refresh });
    }

    return result;
  }

  if (isTauriPlatform()) {
    try {
      const result = await tauriInvoke<DeviceAccessTokenResult>('device_access_token_command', {
        refresh: options.refresh,
      });

      // A desktop build from before the keychain kept the key in localStorage. Move it, once.
      if (result.status === 'none' && (await moveLegacyDesktopDeviceKey())) {
        return await tauriInvoke<DeviceAccessTokenResult>('device_access_token_command', {
          refresh: options.refresh,
        });
      }

      return result;
    } catch (error) {
      if (!isUnknownTauriCommand(error)) {
        throw error;
      }

      return legacyDeviceKey(async () => {
        const { value } = await tauriInvoke<{ value: string | null }>('plugin:ci-auth|secure_get', {
          key: desktopSecureKey(DEVICE_KEY_STORAGE_KEY),
        });

        return value;
      });
    }
  }

  return NO_DEVICE_KEY;
}

/**
 * The stored key, read the old way, from a native shell too old to hand out tokens; null on any
 * other shell or when none is stored. Only for giving the key back to Memory at sign-out
 * (`DELETE /keys/current`), so that signing out of an old shell does not leave a key that still
 * works: such a shell lets the page read it anyway. Never sent for anything else.
 */
export async function oldShellDeviceKeyForSignOut(): Promise<string | null> {
  const read = async (get: () => Promise<{ value?: string | null } | null | undefined>) => {
    try {
      return (await get())?.value || null;
    } catch {
      return null;
    }
  };

  if (isNativePlatform()) {
    const hub = plugins()?.LocalHub;

    if (!hub) {
      const secure = plugins()?.SecureStoragePlugin;

      return secure ? read(() => secure.get({ key: DEVICE_KEY_STORAGE_KEY })) : null;
    }

    return typeof hub.deviceAccessToken === 'function'
      ? null
      : read(() => hub.secureGet({ key: DEVICE_KEY_STORAGE_KEY }));
  }

  if (isTauriPlatform()) {
    return read(() =>
      tauriInvoke<{ value: string | null }>('plugin:ci-auth|secure_get', {
        key: desktopSecureKey(DEVICE_KEY_STORAGE_KEY),
      }),
    );
  }

  return null;
}

/**
 * A native side that cannot hand out tokens: signed in when a key is stored, with no credential.
 * The key is read only to learn whether one is stored and is not kept or sent. Sending it, as this
 * used to, put a credential that works from anywhere until revoked in the page; the app asks for
 * an update instead (`deviceAppOutdated`).
 */
async function legacyDeviceKey(
  read: () => Promise<string | null | undefined>,
): Promise<DeviceAccessTokenResult> {
  let stored: boolean;

  try {
    stored = Boolean(await read());
  } catch {
    stored = false;
  }

  return stored
    ? { status: 'legacy', token: null, expiresAt: null, keyId: null, ownerStamp: null, outdated: 'app' }
    : NO_DEVICE_KEY;
}

/**
 * A key the retired `SecureStoragePlugin` still holds (an install that never launched a build
 * with the keystore) is moved into the keystore without passing through the page's state.
 * Resolves true when one was moved. The credential store had none (`none`), so nothing newer is
 * overwritten.
 */
async function moveLegacyDeviceKey(hub: LocalHubPlugin): Promise<boolean> {
  try {
    return (await migrateLegacySecureValue(hub, DEVICE_KEY_STORAGE_KEY)) !== null;
  } catch {
    return false;
  }
}

/** `localStorage`'s copy of the device key, from a desktop build before the keychain, moved into it. */
async function moveLegacyDesktopDeviceKey(): Promise<boolean> {
  try {
    return (await migrateLegacyLocalStorageValue(DEVICE_KEY_STORAGE_KEY)) !== null;
  } catch {
    return false;
  }
}
