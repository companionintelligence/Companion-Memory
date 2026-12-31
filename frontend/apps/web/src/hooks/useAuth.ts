import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  addAppUrlOpenListener,
  clearMemorySignInEnded,
  markMemorySignInEnded,
  clearOutboxAfterSignOut,
  clearPersistedApiBaseUrl,
  countUnsentBeforeSignOut,
  createHookContext,
  drainOutboxBeforeSignOut,
  fetchJson,
  FetchJsonError,
  getApiBaseUrl,
  getPersistedApiBaseUrl,
  persistApiBaseUrl,
  publishLocationTrackingMode,
  setApiBaseUrl,
  syncNativeIntentConfig,
  getApiKey,
  deviceAccessTokensActive,
  deviceKeyId,
  ensureFreshDeviceAccessToken,
  nativeDeviceAccessToken,
  oldShellDeviceKeyForSignOut,
  onDeviceKeyRevoked,
  startDeviceAccessTokens,
  stopDeviceAccessTokens,
  type DeviceAccessTokenResult,
  getLaunchUrl,
  memorySignInEnded,
  subscribeMemorySignIn,
  isIosPlatform,
  isNativePlatform,
  isTauriPlatform,
  claimNativeOidcCode,
  hasPendingNativeOidcSignIn,
  parseOidcCallbackUrl,
  resetIngestFinishState,
  secureStorageGet,
  secureStorageRemove,
  secureStorageSet,
  takePendingNativeOidcSignIn,
  writeLocationTrackingMode,
} from '@ci/common';
import { jwtDecode } from 'jwt-decode';
import { useNavigate, useLocation } from 'react-router-dom';

import { disconnectAndClearPowerSyncForLogout } from '@/api/powersync/session';
import { forgetFeatures } from '@/common/feature/rememberedFeatures';
import { registerNativePushToken } from '@/lib/registerNativePushToken';
import { DeviceReminderCleanupError, requireDeviceRemindersCleared } from '@/lib/reminderNotifications';
import { clearWaitingUploads, countWaitingUploads } from '@/lib/waitingUploads';

import { DeviceKeyNotSavedError } from './deviceKeyNotSaved';
import { forgetUser, MEMORY_ANSWER_DEADLINE_MS } from './rememberedUser';

const authChannel = new BroadcastChannel('auth');

// On native the durable credential is an API key kept in the OS keystore — the
// cookie/JWT session does not survive cross-origin inside a webview. The page writes the
// key once, when it is minted, and never reads it back: the native side keeps it and hands
// the page short-lived access tokens for it (`startDeviceAccessTokens` in @ci/common).
const API_KEY_STORAGE = 'ci.apiKey';
const API_KEY_ID_STORAGE = 'ci.apiKeyId';
// What the stored key was minted with. Absent on a key issued before the app
// started asking, which is exactly the signal `storedApiKeyCapability` reports.
const API_KEY_CAPABILITY_STORAGE = 'ci.apiKeyCapability';
// The paired Memory origin, mirrored into the keystore for native consumers.
const API_BASE_URL_STORAGE = 'ci.apiBaseUrl';

/**
 * What `nativeKeyId` holds for a key stored without an id (one minted before the app kept it).
 * Signed in all the same; only the comparisons by id below cannot tell such keys apart.
 */
const UNNAMED_DEVICE_KEY = 'device-key';

/** The signed-in marker for what the native side found, or null when that is not signed in. */
function signedInKeyOf(result: DeviceAccessTokenResult): string | null {
  return result.status === 'none' ? null : (result.keyId ?? UNNAMED_DEVICE_KEY);
}

/**
 * A credential for the key in the keystore right now, from the native side, without starting
 * the page's own tokens: to give a key back (revoke it) that the page is not signed in with.
 * Null when there is none, Memory refused it, or Memory cannot be asked.
 */
async function storedKeyCredential(): Promise<string | null> {
  try {
    const result = await nativeDeviceAccessToken({ refresh: false });

    if (result.status === 'ok') {
      return result.token;
    }

    // A shell too old for tokens: read the key once, only to give it back, so signing out does
    // not leave it working (that shell lets the page read it anyway).
    return result.status === 'legacy' && result.outdated === 'app'
      ? await oldShellDeviceKeyForSignOut()
      : null;
  } catch {
    return null;
  }
}

/** The stored key's id, or null when there is none or the store cannot be read. */
async function storedDeviceKeyId(): Promise<string | null> {
  try {
    return await secureStorageGet(API_KEY_ID_STORAGE);
  } catch {
    return null;
  }
}

/**
 * Launch: start the native side's access tokens for the key the keystore holds. Resolves with the
 * signed-in marker, and whether Memory refused the key, or null when no key is stored (or a sign-in
 * or sign-out since `epoch` took over). Memory not answering is still signed in.
 */
async function restoreDeviceSignIn(epoch: number): Promise<{ keyId: string; revoked: boolean } | null> {
  let result: DeviceAccessTokenResult;

  try {
    result = await startDeviceAccessTokens(nativeDeviceAccessToken);
  } catch {
    return null;
  }

  if (epoch !== nativeCredentialEpoch) {
    return null;
  }

  // A keystore that cannot be read (the native side rejected, which reads as Memory not answering)
  // is signed out, as it always was: the way back is signing in again, not waiting.
  const unreadable =
    result.status === 'unreachable' && result.keyId === null && !(await hasStoredDeviceKey());
  const keyId = unreadable ? null : signedInKeyOf(result);

  if (!keyId || epoch !== nativeCredentialEpoch) {
    if (epoch === nativeCredentialEpoch) {
      stopDeviceAccessTokens();
    }

    return null;
  }

  return { keyId, revoked: result.status === 'revoked' };
}

/** Forget this device's stored key, its id and its capability. Never rejects: secureStorageRemove swallows a refused delete. */
async function removeStoredKeyEntries(): Promise<void> {
  await secureStorageRemove(API_KEY_STORAGE);
  await secureStorageRemove(API_KEY_ID_STORAGE);
  await secureStorageRemove(API_KEY_CAPABILITY_STORAGE);
}

/** Forget this device's stored key, its id and its capability — and the profile and feature flags kept for an outage. */
async function removeStoredDeviceKey(): Promise<void> {
  await removeStoredKeyEntries();
  forgetUser();
  forgetFeatures();
}

/**
 * The authority this device asks for, and why it is the widest one.
 *
 * A phone key is the user acting on their own appliance, not a delegated agent:
 * the app issues sixteen of the schema's destructive mutations (deleteNote,
 * deleteEvent, deleteTask, deletePerson, deleteTag, ...), and `capabilityAllows`
 * refuses every one of them below `full`. Minting at the inherited
 * DEFAULT_API_KEY_CAPABILITY of `write` meant the app worked only because the
 * GraphQL plane asks about capability nowhere — the gap CI-Server#1780 is about.
 * Closing that gap without this change would break deletes on every phone.
 *
 * Stated explicitly rather than inherited, for the reason ConnectService pins
 * its own literals: a default nobody chose should not decide what a device may
 * do, and should not move under it if the default changes.
 *
 * The cost is real and was accepted deliberately: these keys carry NO scopes, so
 * scope enforcement is skipped for them entirely and `full` is full authority
 * across the whole API — including the destructive intents and
 * `POST /maintenance/ingest/reset`. Narrowing that needs the GraphQL plane to
 * carry a scope so the key can be confined to it; until then the surface is the
 * whole API either way, and only the verb tier changes here.
 */
const NATIVE_KEY_CAPABILITY = 'full';

const CSRF_COOKIE_NAME = 'csrfToken';

/** Shown when the appliance is too old to bind a native sign-in to this app (see handleUrl). */
const SERVER_UPDATE_REQUIRED =
  'This Memory Server needs an update before the app can sign in with your Companion account. Sign in with your email and password instead.';

// Native clients run in a cross-origin webview and can neither read nor send the
// SameSite=Strict CSRF cookie, so they capture the token from the
// `/api/authenticate/csrf` response body and echo it as the header instead.
let nativeCsrfToken: string | null = null;

function getCsrfToken(): string | undefined {
  if (isNativePlatform()) {
    return nativeCsrfToken ?? undefined;
  }

  const match = document.cookie.split('; ').find((row) => row.startsWith(`${CSRF_COOKIE_NAME}=`));

  return match?.split('=').slice(1).join('=');
}

function withCsrfHeader(headers?: HeadersInit): HeadersInit {
  const token = getCsrfToken();

  if (!token) {
    return headers ?? {};
  }

  return {
    ...headers,
    'X-CSRF-Token': token,
  };
}

/**
 * Set (or re-validate) the csrf cookie. The endpoint reuses a valid existing
 * token and only mints when the cookie is absent/invalid, so calling this can
 * never invalidate another tab or an open server-rendered form.
 */
async function primeCsrfCookie({ bounded = false }: { bounded?: boolean } = {}): Promise<boolean> {
  // Native is cookie-less: its cross-origin webview can neither read nor send the
  // SameSite cookie, so it captures the signed token from the response BODY and
  // echoes it as the header (see getCsrfToken). The request must also be
  // uncredentialed, or it becomes a credentialed cross-origin call and requires an
  // Access-Control-Allow-Credentials the appliance/proxy may not send. Doing this
  // here rather than at each call site means login, logout and refresh all inherit it.
  //
  // Go through fetchJson (CapacitorHttp on native). WKWebView `fetch` against the
  // Memory origin is CORS-bound and fails silently here, leaving login with no
  // header → "Missing CSRF token".
  const native = isNativePlatform();

  try {
    const body = await fetchJson<{ csrfToken?: string }>('/api/authenticate/csrf', {
      method: 'GET',
      credentials: native ? 'omit' : 'include',
      skipApiKey: true,
      ...(bounded ? { timeout: MEMORY_ANSWER_DEADLINE_MS } : {}),
    });

    if (native) {
      nativeCsrfToken = body?.csrfToken ?? null;

      return Boolean(nativeCsrfToken);
    }

    return true;
  } catch (err: unknown) {
    // The session check passes `bounded`: a prime that never answers must end that check
    // as "Memory did not answer", not as a failed prime followed by a second wait for the
    // refresh. Login and logout keep treating every failure as a failed prime.
    if (bounded && isRequestTimeout(err)) {
      throw err;
    }

    return false;
  }
}

/**
 * POST /authenticate/logout with the double-submit CSRF header.
 *
 * Logout is CsrfGuard-protected so a cross-site POST cannot force it, which
 * means a stale or dropped csrf cookie would 403 the request and skip the
 * server-side teardown (invalidateSession + cookie clears) — leaving a
 * logged-out UI in front of a live 7-day session that the next mount refresh
 * would silently resume. Mirror refreshSession: prime the cookie when it is
 * missing, and on a 403 re-prime and retry exactly once so a request carrying a
 * valid session always tears that session down. Priming cannot help a
 * cross-site attacker — the primed cookie is sameSite=strict and unreadable
 * cross-origin — so this does not reopen the forced-logout hole.
 */
async function postLogout(): Promise<void> {
  if (!getCsrfToken()) {
    await primeCsrfCookie();
  }

  const first = await fetch('/api/authenticate/logout', {
    method: 'POST',
    headers: withCsrfHeader(),
    credentials: 'include',
  });

  if (first.ok || first.status !== 403) {
    if (!first.ok) {
      console.error('Logout request failed with status:', first.status);
    }

    return;
  }

  // A 403 means the cookie was absent or invalid (the SPA always sends the
  // cookie value as the header, so the two never merely mismatch), so a
  // *successful* prime re-issues — and thereby replaces — it with a valid token.
  // Gate the retry on that success (primeCsrfCookie returns res.ok): a failed
  // prime leaves the same rejected cookie in place, so the retry would only earn
  // a second 403.
  if (!(await primeCsrfCookie())) {
    console.error('Logout request failed with status:', first.status);

    return;
  }

  const retry = await fetch('/api/authenticate/logout', {
    method: 'POST',
    headers: withCsrfHeader(),
    credentials: 'include',
  });

  if (!retry.ok) {
    console.error('Logout retry failed with status:', retry.status);
  }
}

/**
 * POST /authenticate/refresh with the double-submit CSRF header.
 *
 * Primes the csrf cookie first when it is missing (e.g. a cleared cookie with a
 * still-valid session), and on a 403 — a stale/invalid CSRF token, such as one
 * signed with a rotated server secret — re-primes and retries exactly once.
 * A 401 (invalid session) is never retried here. The hook can instead ask the
 * Hub bridge to repair a stale same-user session without repeating a request
 * that the server has already rejected.
 */
/**
 * If Traefik named a Hub person who does not match the Memory cookie, the
 * server replaces the session. Call this before the mount refresh, and after a
 * later 401, so the SPA never hydrates the previous person's token / PowerSync
 * replica or logs out a Hub-authenticated person over a stale Memory cookie.
 */
async function alignHubSession(): Promise<(AuthResponse & { replaced?: boolean }) | undefined> {
  if (isNativePlatform()) {
    return undefined;
  }

  try {
    if (!getCsrfToken()) {
      await primeCsrfCookie({ bounded: true });
    }

    return await fetchJson<AuthResponse & { replaced?: boolean }>('/api/authenticate/hub-bridge', {
      method: 'POST',
      headers: withCsrfHeader(),
      credentials: 'include',
      timeout: MEMORY_ANSWER_DEADLINE_MS,
    });
  } catch (err: unknown) {
    // The bridge is best effort, and any answer that is not a replaced session is
    // ignored. Memory not answering at all is not: the refresh behind it would wait the
    // same deadline again, so end the session check here.
    if (isRequestTimeout(err)) {
      throw err;
    }

    return undefined;
  }
}

/** How often the session check is repeated while Memory does not answer it. */
const UNREACHABLE_RETRY_MS = 5000;

/** How often the desktop window asks Memory whether its sign-in key still works. */
const DEVICE_KEY_CHECK_MS = 60_000;

/**
 * Whether a session call was cut off by its own deadline (`MEMORY_ANSWER_DEADLINE_MS`).
 * None of these calls is handed a caller signal, so an abort here can only be that
 * deadline (while waiting for the headers or for the body); `fetchJson` raises it as an
 * `AbortError`, a runtime's own timeout as a `TimeoutError`. Matched by name rather than
 * `instanceof`, since `DOMException` does not extend `Error` in every runtime.
 */
function isRequestTimeout(err: unknown): boolean {
  const name = err != null && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;

  return name === 'AbortError' || name === 'TimeoutError';
}

/**
 * Whether a failed session call means Memory did not answer, rather than that it
 * answered "no session": a network failure, no answer within the deadline, or a 5xx
 * from Memory or the gateway in front of it. A 4xx is an answer.
 */
function isUnansweredAuthError(err: unknown): boolean {
  if (err instanceof FetchJsonError) {
    return err.status >= 500;
  }

  return err instanceof TypeError || isRequestTimeout(err);
}

async function refreshSession(): Promise<AuthResponse | undefined> {
  if (!getCsrfToken()) {
    await primeCsrfCookie({ bounded: true });
  }

  try {
    return await fetchJson<AuthResponse>('/api/authenticate/refresh', {
      method: 'POST',
      headers: withCsrfHeader(),
      credentials: 'include',
      timeout: MEMORY_ANSWER_DEADLINE_MS,
    });
  } catch (err: unknown) {
    if (!(err instanceof FetchJsonError) || err.status !== 403) {
      throw err;
    }

    // A 403 means the cookie was absent or invalid (the SPA always sends the
    // cookie value as the header, so the two never merely mismatch), so a
    // *successful* prime re-issues — and thereby replaces — it with a valid
    // token. Gate the retry on that success (primeCsrfCookie returns res.ok): a
    // failed prime leaves the same rejected cookie in place, so the retry would
    // only burn the one-shot budget on a certain second 403 and log the user out.
    if (!(await primeCsrfCookie({ bounded: true }))) {
      throw err;
    }

    return fetchJson<AuthResponse>('/api/authenticate/refresh', {
      method: 'POST',
      headers: withCsrfHeader(),
      credentials: 'include',
      timeout: MEMORY_ANSWER_DEADLINE_MS,
    });
  }
}

interface JwtPayload {
  sub: string;
  iat: number;
  exp: number;
}

interface AuthResponse {
  accessToken: string;
}

interface CreateApiKeyResponse {
  id: string;
  key: string;
}

// Keystore restore is async. Logout and a new device connect have to win if
// they finish while that read is still in flight, or the previous box's key
// comes back and the next `me` is Unauthorized.
let nativeCredentialEpoch = 0;

function bumpNativeCredentialEpoch(): void {
  nativeCredentialEpoch += 1;
}

/**
 * The name Settings > API keys shows for the key this device mints at sign-in, so a person can
 * tell the desktop app's key from a phone's. Only the phone keeps "Companion mobile": the server
 * still reads that name as a phone's sign-in key from old app builds that sent nothing else
 * (`PHONE_KEY_NAME`), while every build that runs this code also sends the capability and
 * `sign_in` with it.
 */
function deviceKeyName(): string {
  const day = new Date().toISOString().slice(0, 10);

  return `${isTauriPlatform() ? 'Companion desktop' : 'Companion mobile'} · ${day}`;
}

// Exchange a freshly-issued JWT for a long-lived API key (the /api/keys endpoint is
// JWT-guarded, so this must run while we still hold the login JWT), persist it to the
// keystore, and start the native side's access tokens for it. Returns the signed-in marker
// (the key's id), or null. The raw key is not kept: the page never holds it after this.
async function mintAndStoreApiKey(jwt: string, memoryOrigin?: string): Promise<string | null> {
  await requireDeviceRemindersCleared();

  const origin = memoryOrigin || getApiBaseUrl();
  const base = /^https?:\/\//i.test(origin) ? origin.replace(/\/+$/, '') : '';
  const keysUrl = `${base}/api/keys`;
  const created = await fetchJson<CreateApiKeyResponse>(keysUrl, {
    method: 'POST',
    skipApiKey: true,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify({
      name: deviceKeyName(),
      capability: NATIVE_KEY_CAPABILITY,
      // A signed-in device, not a key handed to a tool: a password change, "Sign out
      // everywhere" and this app's own sign-out revoke it.
      sign_in: true,
    }),
  });

  if (!created?.key) {
    return null;
  }

  const revokeUrl = `${base}/api/keys/current`;
  // Desktop only: the key an earlier sign-in left in the keychain. This sign-in replaces it, so
  // it is given back whether or not the new key saves; left alone, every sign-in added one more
  // full-access key that nothing would use again. The desktop window only ever talks to the
  // appliance it is served from, so the old key goes back to the server that issued it. A phone,
  // or any sign-in to a Memory named by `memoryOrigin`, can be talking to a different appliance,
  // which must never be sent the old one.
  //
  // The page cannot read the old key back, so it asks for a credential for it now, before the new
  // key takes its place in the keychain, and gives it back with that.
  const replacing = isTauriPlatform() && !memoryOrigin;
  const replacedKeyId = replacing ? await storedDeviceKeyId() : null;
  const replacedCredential = replacing ? await storedKeyCredential() : null;
  const giveBackReplaced = async () => {
    if (replacedCredential && replacedKeyId !== created.id) {
      await revokeDeviceKey(replacedCredential, revokeUrl);
    }
  };

  // Whether the keystore took the new key itself. Its id may still have failed after it, and the
  // page cannot read the key back to see which one is there.
  let keyWritten = false;

  try {
    // The origin first: the native side never sends a key to an address other than the one it
    // was stored for, and a different origin written after the key would remove it.
    if (isNativePlatform() && base) {
      await secureStorageSet(API_BASE_URL_STORAGE, base);
    }

    await secureStorageSet(API_KEY_STORAGE, created.key);
    keyWritten = true;
    await secureStorageSet(API_KEY_ID_STORAGE, created.id);
    await secureStorageSet(API_KEY_CAPABILITY_STORAGE, NATIVE_KEY_CAPABILITY);
  } catch (error) {
    // The key is live on the server, but this device could not keep it. Nothing would ever use
    // it and no sign-out would ever revoke it. A desktop with no default keyring (no Secret
    // Service) left one such full-access key behind on every try. Give it back first.
    await revokeDeviceKey(created.key, revokeUrl);

    // The key the window is signed in with stays: it still works and the window's sign-out gives
    // it back. Given back here, the window would carry on with a key Memory no longer takes.
    const giveBack =
      replacedCredential !== null && !(deviceAccessTokensActive() && deviceKeyId() === replacedKeyId);

    if (giveBack) {
      // A keystore read still in flight from launch must not put the key given back in place.
      bumpNativeCredentialEpoch();
      await giveBackReplaced();
    }

    // A write that got partway kept the key just revoked (whether or not its id followed), and a
    // key given back above is no good either; nothing may read either back. Only a key the window
    // is still signed in with, which the refused write did not replace, stays.
    if (keyWritten || giveBack) {
      await removeStoredKeyEntries();
    }

    throw new DeviceKeyNotSavedError(error);
  }

  // A keystore read still in flight from launch must not put the previous key back over this one.
  bumpNativeCredentialEpoch();

  // The page's own copy of the origin follows at once, now that the key for it is stored. Left
  // for the caller, after the first token came back (seconds on a slow link), the app coming back
  // into view in between mirrored the old origin over the keystore's (`syncNativeIntentConfig`),
  // and the native side dropped the key it had just stored, as it drops any key whose origin
  // changes.
  if (isNativePlatform() && memoryOrigin) {
    persistApiBaseUrl(memoryOrigin);
  }

  const started = await startDeviceAccessTokens(nativeDeviceAccessToken);
  // A key Memory takes: whatever it refused before no longer applies.
  clearMemorySignInEnded();
  // Only once the new key is the one requests carry: the window's check of the old key then
  // cannot read the revocation as this window being signed out. Not awaited, so a slow answer
  // does not hold up the sign-in. It never rejects.
  void giveBackReplaced();

  return started.keyId ?? created.id ?? UNNAMED_DEVICE_KEY;
}

/**
 * Decide what the keystore's copy of the Memory origin may do at launch. Resolves false when
 * the person declined it and the stored credential was dropped instead.
 *
 * The origin the app paired with lives in localStorage, which only the app's own pages can
 * write; `initApiBaseUrl` has already applied it. The keystore copy is a mirror for native
 * App Intents (`syncNativeIntentConfig`), and the LocalHub plugin writes it for any caller
 * that reaches the bridge. On Android's legacy bridge (run until 2026-10-26) that included a
 * cross-origin iframe, and an origin planted there would, on the next launch, be where the
 * device API key went.
 *
 * So the keystore never replaces a paired origin: a copy that disagrees is overwritten from
 * localStorage. It only fills in an origin the app does not have (localStorage lost while
 * the Keychain survived, as across an iOS reinstall), and only after the person agrees.
 */
async function adoptKeystoreOrigin(storedOrigin: string | null): Promise<boolean> {
  const pairedOrigin = getPersistedApiBaseUrl();
  const stored = storedOrigin?.replace(/\/+$/, '') || null;

  if (pairedOrigin) {
    if (stored !== pairedOrigin) {
      await syncNativeIntentConfig();
    }

    return true;
  }

  if (!stored) {
    return true;
  }

  // An origin with no key is what a sign-out cut short leaves (the key goes first). There is
  // nothing to sign back in with, and a saved origin makes iOS skip the device picker, so
  // the next sign-in would go to this box. Finish the sign-out instead of asking.
  if (!(await hasStoredDeviceKey())) {
    await secureStorageRemove(API_BASE_URL_STORAGE);

    return true;
  }

  // Pairing only ever stores an http(s) address. Anything else (another scheme, or text with
  // line breaks written to read as part of the question) came from somewhere else, so it is
  // dropped like a declined one rather than shown in the prompt.
  if (isHttpAddress(stored) && window.confirm(`Sign back in to your Memory at ${stored}?`)) {
    persistApiBaseUrl(stored);

    return true;
  }

  // Declined: drop the credential that came with it, so the app starts at device connect
  // instead of quietly reusing a key for a server the person did not recognise.
  await requireDeviceRemindersCleared();
  await secureStorageRemove(API_BASE_URL_STORAGE);
  await removeStoredDeviceKey();

  return false;
}

/** An http(s) URL with no whitespace anywhere in it. */
function isHttpAddress(value: string): boolean {
  if (/\s/.test(value)) {
    return false;
  }

  try {
    const { protocol } = new URL(value);

    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Whether a device key is stored, without reading it: the page cannot. A key is always stored
 * with its id and capability; one minted before the app kept those is not seen here.
 */
async function hasStoredDeviceKey(): Promise<boolean> {
  try {
    return (
      (await secureStorageGet(API_KEY_ID_STORAGE)) !== null ||
      (await secureStorageGet(API_KEY_CAPABILITY_STORAGE)) !== null
    );
  } catch {
    return false;
  }
}

/**
 * Give this device's key up on the server: how the phone and desktop apps sign out. Best
 * effort and bounded, because signing out must finish whether or not the appliance answers;
 * a key that could not be revoked here is still listed under Settings > API keys.
 */
async function revokeDeviceKey(key: string, url = '/api/keys/current'): Promise<void> {
  try {
    await fetchJson(url, {
      method: 'DELETE',
      skipApiKey: true,
      headers: { 'x-api-key': key },
      timeout: 5_000,
    });
  } catch (error) {
    console.warn('Could not revoke this device key on the server', error);
  }
}

/**
 * Desktop, after an email sign-in: give back the key an earlier Companion sign-in left in the
 * keychain (one the launch could not read, or a sign-out could not delete). Left there, the next
 * launch reads it back ahead of the cookie session this sign-in made. That signs the window in
 * to the account the key belongs to, or, once Memory says the key is revoked, signs it out and
 * ends the email session with it.
 */
async function giveBackStoredDesktopKey(): Promise<void> {
  // The window is signed in with the stored key: nothing to give back.
  if (deviceAccessTokensActive()) {
    return;
  }

  let result: DeviceAccessTokenResult;

  try {
    result = await nativeDeviceAccessToken({ refresh: false });
  } catch {
    return;
  }

  if (result.status === 'ok' || result.status === 'legacy') {
    // A Memory too old for tokens (`legacy`) gets no token to give the key back with, so the key
    // stays in its key list, as a key from any lost device does, until removed there.
    if (result.token) {
      await revokeDeviceKey(result.token);
    }

    await removeStoredKeyEntries();
  } else if (result.status === 'revoked') {
    // Already given up on the server; only the keychain copy is left.
    await removeStoredKeyEntries();
  }
}

interface OidcNativeExchangeResponse {
  accessToken: string;
}

// Native OIDC return path: exchange the short-lived one-time code carried by the
// `companion://oidc/callback?code=...` deep link for a real JWT, then trade that JWT
// for a durable API key — identical to the password path. The one-time code is single
// use and short-lived, and redeemable only with the PKCE verifier this app kept when it
// started the sign-in; no long-lived secret ever travels in the deep-link URL.
async function completeOidcNativeSignIn(code: string, codeVerifier: string): Promise<string | null> {
  const data = await fetchJson<OidcNativeExchangeResponse>('/api/authenticate/oidc/native/exchange', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ code, code_verifier: codeVerifier }),
  });

  const jwt = data?.accessToken ?? null;

  if (!jwt) {
    return null;
  }

  return mintAndStoreApiKey(jwt);
}

/** What a caller of `logout` can ask for. */
export interface LogoutOptions {
  /**
   * Sign out without asking about captures that never uploaded, and delete them. Only for a
   * caller whose own confirmation already covered them: account deletion, after which the
   * key no longer works and the captures could never upload anyway.
   */
  discardUnsentCaptures?: boolean;
}

export interface SignOutPrompt {
  open: boolean;
  /** Queued captures of this account that signing out would delete. */
  unsentCaptures: number;
  /** Sign-out paused before credentials changed because a phone alarm is still pending. */
  notificationError?: string;
}

type ReturnValue = [
  {
    expired: boolean;
    authToken?: string | null;
    /**
     * Who the current session token belongs to (its `sub` claim), or null when
     * there is no JWT — including on native, which authenticates with a keystore
     * API key instead. Unlike `authToken` this is stable across the rotation
     * `useAutoRefreshToken` performs, so per-user caches keyed on it survive a
     * token refresh and drop only on a real identity change.
     */
    subject: string | null;
    /** True when authenticated by EITHER a web JWT session or a native API key. */
    authenticated: boolean;
    loading: boolean;
    /**
     * True only while the mount-time session handshake is in flight — unlike
     * `loading`, it stays false during a login/signup POST. Route gates must
     * use this: swapping the tree out mid-submit unmounts the form that is
     * awaiting the response, discarding what the user typed along with any
     * error the response was meant to surface.
     */
    initializing: boolean;
    /**
     * True while the session could not be checked because Memory did not answer (a
     * network failure or a 5xx from `/authenticate/refresh`, for example while its
     * database is down). That is not "signed out": route gates show that Memory cannot
     * be reached instead of Log In, and the check is retried until Memory answers.
     */
    unreachable: boolean;
    error: unknown | null;
    /**
     * The question a sign-out asks when captures are still queued after its last
     * upload try (`UnsentCapturesSignOutDialog` shows it). `unsentCaptures` keeps its value
     * after the answer, so the closing dialog does not change its text.
     */
    signOutPrompt: SignOutPrompt;
    /**
     * Phone and desktop: Memory has confirmed it no longer takes this device's key (revoked, or
     * lost in a restore). Still signed in, so nothing queued is deleted; the app asks the person
     * to sign in again, which keeps the queue and carries it over to the new key.
     */
    signInEnded: boolean;
  },
  {
    login: (username: string, password: string) => Promise<void>;
    /**
     * Sign out. With captures on the device that never reached this account, it asks first:
     * `signOutPrompt` opens, and nothing is signed out or deleted until `confirmSignOut`.
     */
    logout: (options?: LogoutOptions) => Promise<void>;
    /** "Sign out" on the `signOutPrompt` question: delete the unsent captures and sign out. */
    confirmSignOut: () => Promise<void>;
    /** "Cancel" on the `signOutPrompt` question: stay signed in, with the queue as it is. */
    cancelSignOut: () => void;
    signup: (name: string, email: string, password: string, signup_code?: string) => Promise<void>;
    /**
     * After Portal cloud-connect: trade a portal OIDC bearer for a Memory API
     * key so the phone does not do a second Safari/login hop.
     */
    completePortalMemoryConnect: (portalBearer: string, memoryOrigin?: string) => Promise<boolean>;
    /**
     * Fallback when the Portal bearer is rejected (401): sign in with the same
     * Memory email/password the browser uses, then mint a key from that JWT.
     */
    completeMemoryPasswordConnect: (
      email: string,
      password: string,
      memoryOrigin: string,
    ) => Promise<boolean>;
    /**
     * Re-mint the access JWT from the 7-day session cookie. Safe to call when
     * a background tab missed the scheduled refresh and the short-lived token
     * has already expired.
     */
    refresh: () => Promise<void>;
  },
];

function useAuth(): ReturnValue {
  const navigate = useNavigate();
  const location = useLocation();

  const [loginLoading, setLoginLoading] = useState<boolean>(false);
  const [loginError, setLoginError] = useState<unknown | null>(null);
  const [refreshError, setRefreshError] = useState<unknown | null>(null);
  const [initializing, setInitializing] = useState<boolean>(true);
  const [unreachable, setUnreachable] = useState<boolean>(false);

  const [accessToken, setAccessToken] = useState<string | null>(null);
  // Phone and desktop (after a Companion sign-in): the stored device key's id, once the launch
  // restore found a key or a new one was minted. Drives the authenticated state there, where there
  // is no JWT in `accessToken`. It stays while Memory cannot be reached: the access tokens the
  // requests carry come and go, the sign-in does not.
  const [nativeKeyId, setNativeKeyId] = useState<string | null>(null);
  const [signOutPrompt, setSignOutPrompt] = useState<SignOutPrompt>({ open: false, unsentCaptures: 0 });

  const signInEnded = useSyncExternalStore(subscribeMemorySignIn, memorySignInEnded, memorySignInEnded);

  const decoded = useMemo(() => (accessToken ? jwtDecode<JwtPayload>(accessToken) : null), [accessToken]);
  const isExpired = useCallback(() => (decoded ? Date.now() >= decoded.exp * 1000 : true), [decoded]);

  const login = useCallback(
    async (email: string, password: string) => {
      setLoginLoading(true);
      setLoginError(null);

      try {
        // Obtain a pre-auth CSRF token before submitting credentials. On native this
        // also captures the token from the response body (primeCsrfCookie handles the
        // cookie-less path), so `withCsrfHeader` below finds it either way.
        const native = isNativePlatform();

        await primeCsrfCookie();

        const data = await fetchJson<AuthResponse>('/api/authenticate', {
          method: 'POST',
          headers: withCsrfHeader({
            'Content-Type': 'application/json',
          }),
          credentials: native ? 'omit' : 'include',
          body: JSON.stringify({
            username: email,
            password,
          }),
        });

        const jwt = data?.accessToken ?? null;

        if (jwt && isNativePlatform()) {
          // Native: trade the JWT for a durable API key and authenticate via that.
          setNativeKeyId(await mintAndStoreApiKey(jwt));
        } else {
          setAccessToken(jwt);

          if (jwt && isTauriPlatform()) {
            void giveBackStoredDesktopKey();
          }
        }

        // Memory answered the sign-in, so the session check it left unanswered no longer
        // holds. Left set, `/` would show "Can't reach Memory" until the profile loads.
        setUnreachable(false);

        const returnTo = (location.state as { from?: string })?.from ?? '/';
        navigate(returnTo, { replace: true });
      } catch (err: unknown) {
        setLoginError(err);
      } finally {
        setLoginLoading(false);
      }
    },
    [navigate, location.state],
  );

  const completePortalMemoryConnect = useCallback(
    async (portalBearer: string, memoryOrigin?: string): Promise<boolean> => {
      // Do not point the app at the picked server until its key is stored.
      // The picker can still be "authenticated" by the previous box's key
      // (a keystore read that landed after logout). Setting the origin first
      // makes `me` run with that key, and the new server answers Unauthorized
      // even though minting a key for this account succeeded.
      bumpNativeCredentialEpoch();
      const previousOrigin = getApiBaseUrl();

      try {
        const key = await mintAndStoreApiKey(portalBearer, memoryOrigin);

        if (!key) {
          throw new Error('Memory Server did not return an API key.');
        }

        if (memoryOrigin) {
          persistApiBaseUrl(memoryOrigin);
          void syncNativeIntentConfig();
        }

        setNativeKeyId(key);

        return true;
      } catch (err) {
        setApiBaseUrl(previousOrigin);
        throw err;
      }
    },
    [],
  );

  const completeMemoryPasswordConnect = useCallback(
    async (email: string, password: string, memoryOrigin: string) => {
      await requireDeviceRemindersCleared();
      persistApiBaseUrl(memoryOrigin);
      await primeCsrfCookie();

      const native = isNativePlatform();
      const data = await fetchJson<AuthResponse>('/api/authenticate', {
        // The picked Memory may be another appliance: it must not be sent the credential this
        // phone holds for the one it was paired with. The sign-in is the password.
        skipApiKey: true,
        method: 'POST',
        headers: withCsrfHeader({
          'Content-Type': 'application/json',
        }),
        credentials: native ? 'omit' : 'include',
        body: JSON.stringify({
          username: email,
          password,
        }),
      });

      const jwt = data?.accessToken ?? null;

      if (!jwt) {
        throw new Error('Memory Server did not return a session.');
      }

      if (native) {
        const key = await mintAndStoreApiKey(jwt, memoryOrigin);

        if (!key) {
          throw new Error('Memory Server did not return an API key.');
        }

        setNativeKeyId(key);
      } else {
        setAccessToken(jwt);
      }

      return true;
    },
    [],
  );

  // The sign-out itself, once there is nothing left to ask. `logout` decides whether to ask.
  const signOut = useCallback(async () => {
    try {
      await requireDeviceRemindersCleared();
    } catch (error) {
      if (!(error instanceof DeviceReminderCleanupError)) {
        throw error;
      }

      setSignOutPrompt({ open: true, unsentCaptures: 0, notificationError: error.message });

      return;
    }

    // A credential for the key this device signs in with (phone and desktop), taken before it is
    // dropped below: the current access token, or one asked for now when there is none yet (the
    // app can sign out before the launch restore lands, and a desktop whose keychain could not be
    // read at start never started its tokens). Deleting the key below without revoking it would
    // leave a working key on the server that no device holds.
    const deviceApp = isNativePlatform() || isTauriPlatform();
    const signedOutKeyId = deviceApp ? (deviceKeyId() ?? (await storedDeviceKeyId())) : null;
    // The stored key only while it is still the one signed out: a sign-in that finished meanwhile
    // (one the browser handed over at launch) saved its own, which must not be revoked here.
    const storedIsSignedOutKey = async () =>
      signedOutKeyId === null || (await storedDeviceKeyId()) === signedOutKeyId;
    const deviceCredential =
      getApiKey() ?? (deviceApp && (await storedIsSignedOutKey()) ? await storedKeyCredential() : null);

    // Drop the in-memory credential before the replica wipe. A late keystore restore
    // must not put the previous box's key back under the next account.
    bumpNativeCredentialEpoch();
    clearMemorySignInEnded();

    if (deviceApp) {
      stopDeviceAccessTokens();
      setNativeKeyId(null);
    }

    if (isNativePlatform()) {
      // Whether this phone records where it goes is kept on the phone. Left on, it recorded the next
      // person to sign in here, who had not agreed to it: Settings > Location showed Always as chosen
      // already, so its dialog never told them who gets their positions.
      writeLocationTrackingMode('off');
      publishLocationTrackingMode('off');
    }

    // Revoke it on the server while the app still knows which server that is (the
    // native branch below forgets the origin). Without this, signing out only forgot
    // the key on this device and it kept working for whoever else had a copy. An access
    // token revokes its key (`DELETE /keys/current`).
    if (deviceCredential) {
      await revokeDeviceKey(deviceCredential);
    }

    // Bounded: a replica that cannot be dropped (worker never came up) must not
    // leave the user stuck signed in. Everything below still runs on timeout.
    await disconnectAndClearPowerSyncForLogout();

    // Photos and recordings that never reached this account (`logout` asked before deleting
    // them): they must not stay on the device, or go to whoever signs in next.
    await clearWaitingUploads();

    if (isTauriPlatform()) {
      // The desktop keeps its key in the OS keychain (tauri-plugin-ci-auth); a revoked key
      // left there would only be read back as a credential that no longer works. A different
      // key there is one a Companion sign-in saved while this ran (the launch check of a revoked
      // key can sign out alongside it). That key is the window's now, so it stays.
      const storedId = await storedDeviceKeyId();

      if (storedId === null || storedId === signedOutKeyId) {
        await removeStoredKeyEntries();
      }

      forgetUser();
      forgetFeatures();
    }

    if (isNativePlatform()) {
      // No cookie session to revoke; the key was revoked above. Clear the local copy.
      stopDeviceAccessTokens();
      await removeStoredDeviceKey();
      // A saved public origin makes iOS skip the device picker, so the next
      // Companion login would still talk to the previous box and never list
      // the new account's Memory servers. Drop the pairing with the key.
      clearPersistedApiBaseUrl();
      await syncNativeIntentConfig();
      // The Local Hub outbox outlives the session. Rows still queued belong to
      // the account that just left (`logout` asked before deleting its unsent
      // ones), and would otherwise upload into whichever account signs in next
      // on this phone.
      await clearOutboxAfterSignOut();
      setNativeKeyId(null);
      setAccessToken(null);
      setUnreachable(false);
      setLoginLoading(false);
      setLoginError(null);
      navigate('/');

      return;
    }

    try {
      // Web only — the native branch above already returned. postLogout carries the
      // prime-and-retry-once handling that keeps a stale CSRF cookie from skipping the
      // server-side session teardown.
      await postLogout();
    } catch (error) {
      console.error('Logout failed on server:', error);
    }

    // Enrichment this account still owes must not be requested under the next one.
    resetIngestFinishState();
    setAccessToken(null);
    setUnreachable(false);
    setLoginLoading(false);
    setLoginError(null);

    authChannel.postMessage('logout');

    navigate('/');
  }, [navigate]);

  // The logout already under way. On a phone it can spend up to SIGN_OUT_DRAIN_TIMEOUT_MS on
  // its last upload with nothing on screen, and a second tap on Log out in that time must
  // not start a second drain, or a second sign-out alongside the first.
  const logoutInFlight = useRef<Promise<void> | null>(null);

  const logout = useCallback(
    (options: LogoutOptions = {}) => {
      if (logoutInFlight.current) {
        return logoutInFlight.current;
      }

      const run = (async () => {
        // Discarding: the captures can never upload (the account is gone), so there is
        // nothing to upload first and nothing to ask about.
        if (!options.discardUnsentCaptures) {
          let unsentCaptures = 0;

          if (isNativePlatform()) {
            // One last, bounded upload of what this account queued while offline, while its
            // key is still the one requests carry.
            await drainOutboxBeforeSignOut();
            unsentCaptures = await countUnsentBeforeSignOut();
          }

          // Signing out deletes whatever is still queued. When some of it is this account's,
          // ask first, and touch nothing until the answer: Cancel keeps the session and the
          // queue, so the captures can still upload once the device is back online. Photos and
          // recordings can wait in a browser too.
          unsentCaptures += await countWaitingUploads();

          if (unsentCaptures > 0) {
            setSignOutPrompt({ open: true, unsentCaptures });

            return;
          }
        }

        await signOut();
      })().finally(() => {
        logoutInFlight.current = null;
      });

      logoutInFlight.current = run;

      return run;
    },
    [signOut],
  );

  // `logout` changes on every page change (it closes over `navigate`, which React Router renews
  // with the path). The key check below reads it from here so a page change does not restart it.
  const logoutRef = useRef(logout);

  useEffect(() => {
    logoutRef.current = logout;
  }, [logout]);

  // Phone and desktop. Nothing ended a Companion sign-in when its key was revoked somewhere else (a
  // password change, Sign out everywhere, deleting it under Settings > API keys): every request got
  // 401 and each page said this device could not reach Memory, for as long as the app stayed open.
  // The native side now asks Memory for a new access token every few minutes, and again after a
  // 401, and says when Memory refuses the key; that signs the app out. Coming back into view asks
  // too when the token is about to run out, since timers do not run while the app is asleep.
  useEffect(() => {
    if (!nativeKeyId || !(isNativePlatform() || isTauriPlatform())) {
      return;
    }

    const stopRevoked = onDeviceKeyRevoked((revokedKeyId) => {
      // Only the key this sign-in holds: a sign-in since then holds another one.
      // On the phone not a sign-out, which would delete what is queued: it asks to sign in again,
      // which keeps the queue and carries it over to the new key (`MemorySignInEndedBanner`). The
      // desktop has no queue to keep, and its sign-in page is where a new key comes from.
      if (revokedKeyId === null || revokedKeyId === nativeKeyId || nativeKeyId === UNNAMED_DEVICE_KEY) {
        if (isTauriPlatform()) {
          void logoutRef.current();
        } else {
          markMemorySignInEnded();
        }
      }
    });

    const freshenWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        ensureFreshDeviceAccessToken();
      }
    };

    const timer = setInterval(freshenWhenVisible, DEVICE_KEY_CHECK_MS);
    document.addEventListener('visibilitychange', freshenWhenVisible);
    window.addEventListener('focus', freshenWhenVisible);

    return () => {
      stopRevoked();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', freshenWhenVisible);
      window.removeEventListener('focus', freshenWhenVisible);
    };
  }, [nativeKeyId]);

  const confirmSignOut = useCallback(async () => {
    setSignOutPrompt((prompt) => ({ ...prompt, open: false }));
    await signOut();
  }, [signOut]);

  const cancelSignOut = useCallback(() => {
    setSignOutPrompt((prompt) => ({ ...prompt, open: false }));
  }, []);

  const signup = useCallback(
    async (name: string, email: string, password: string, signup_code?: string) => {
      setLoginLoading(true);
      setLoginError(null);

      try {
        // Obtain a pre-auth CSRF token before submitting signup
        await primeCsrfCookie();

        const data = await fetchJson<AuthResponse>('/api/signup', {
          method: 'POST',
          headers: withCsrfHeader({
            'Content-Type': 'application/json',
          }),
          credentials: 'include',
          body: JSON.stringify({
            name,
            email,
            password,
            signup_code,
          }),
        });

        const jwt = data?.accessToken ?? null;

        if (jwt && isNativePlatform()) {
          setNativeKeyId(await mintAndStoreApiKey(jwt));
        } else {
          setAccessToken(jwt);

          if (jwt && isTauriPlatform()) {
            void giveBackStoredDesktopKey();
          }
        }

        // As in login: Memory answered, so the outage the session check saw is over.
        setUnreachable(false);
        navigate('/');
      } catch (err: unknown) {
        setLoginError(err);
      } finally {
        setLoginLoading(false);
      }
    },
    [navigate],
  );

  const refresh = useCallback(async () => {
    setRefreshError(null);

    try {
      const data = await refreshSession();

      setAccessToken(data?.accessToken ?? null);
      // Memory answered, as in login: "Try again" on the outage card opens the page now,
      // not on the retry's next tick.
      setUnreachable(false);
    } catch (err: unknown) {
      if (err instanceof FetchJsonError && err.status === 401) {
        let bridged: Awaited<ReturnType<typeof alignHubSession>>;

        try {
          bridged = await alignHubSession();
        } catch {
          // Memory answered the refresh, then stopped answering the bridge.
          setUnreachable(true);

          return;
        }

        if (bridged?.replaced && bridged.accessToken) {
          const nextSubject = jwtDecode<JwtPayload>(bridged.accessToken).sub;

          // A changed Hub identity must never inherit the previous account's
          // local replica. A repaired session for the same person can keep it.
          if (!decoded?.sub || decoded.sub !== nextSubject) {
            await disconnectAndClearPowerSyncForLogout();
          }

          setAccessToken(bridged.accessToken);
          setUnreachable(false);

          return;
        }
      }

      if (isUnansweredAuthError(err)) {
        // Memory did not answer. Keep the token: it may still be good, and an outage is
        // not a sign-out. The retry below asks again until Memory answers.
        setUnreachable(true);

        return;
      }

      setRefreshError(err);
      setAccessToken(null);
      setUnreachable(false);
    }
  }, [decoded?.sub]);

  useEffect(() => {
    (async () => {
      try {
        if (isNativePlatform()) {
          // Native restore: origin first, then the API key. A key without an
          // origin makes every `/api/...` call relative, which CapacitorHttp
          // rejects — the cloud-connect picker then looks like a failed mint.
          const epoch = nativeCredentialEpoch;
          const storedOrigin = await secureStorageGet('ci.apiBaseUrl');

          if (epoch !== nativeCredentialEpoch) {
            return;
          }

          if (!(await adoptKeystoreOrigin(storedOrigin))) {
            return;
          }

          const restored = await restoreDeviceSignIn(epoch);

          if (restored) {
            setNativeKeyId(restored.keyId);

            if (restored.revoked) {
              // Memory refused the key while the app was closed: ask to sign in again, keeping the queue.
              markMemorySignInEnded();
            }
          }

          return;
        }

        if (isTauriPlatform()) {
          // Desktop: a Companion sign-in leaves no cookie session, only the key it saved in the
          // OS keychain. Read it back first, or every launch after one ends on the sign-in page
          // while that key stays live on the server. No origin to restore: the window is served
          // by the appliance it signs in to and sends everything there. An email sign-in keeps
          // its cookie and stores no key, so with nothing stored (or a keychain that cannot be
          // read) it carries on to the cookie check below.
          const epoch = nativeCredentialEpoch;
          const restored = await restoreDeviceSignIn(epoch);

          if (restored) {
            setNativeKeyId(restored.keyId);

            if (restored.revoked) {
              queueMicrotask(() => void logoutRef.current());
            }

            return;
          }

          if (epoch !== nativeCredentialEpoch) {
            return;
          }
        }

        const bridged = await alignHubSession();

        if (bridged?.replaced && bridged.accessToken) {
          // Stale PowerSync replica belongs to the previous Memory person.
          await disconnectAndClearPowerSyncForLogout();
          setAccessToken(bridged.accessToken);
        } else {
          const data = await refreshSession();
          setAccessToken(data?.accessToken ?? null);
        }
      } catch (err: unknown) {
        // Dropping a declined credential first clears this phone's scheduled
        // reminders; when that fails, say so rather than continue silently.
        if (err instanceof DeviceReminderCleanupError) {
          setLoginError(err);
        }

        // No valid session cookie, user will need to log in. Unless Memory did not
        // answer at all, which says nothing about the session: retry instead.
        if (isUnansweredAuthError(err)) {
          setUnreachable(true);
        }
      } finally {
        setInitializing(false);
      }
    })();
  }, []);

  // While the session check goes unanswered, ask again until Memory answers either way.
  useEffect(() => {
    if (!unreachable) {
      return;
    }

    // A check can now run longer than the interval (it waits out its deadline), so a
    // tick leaves the previous one to finish rather than stacking requests on a Memory
    // that is not answering.
    let asking = false;
    // Set once something else ended the outage (a sign-in, a sign-out). A check still in
    // flight was sent with the cookies from before it, so its answer must not replace the
    // session that came after: a 401 there would sign out the person who just signed in.
    let superseded = false;

    const timer = setInterval(() => {
      if (asking) {
        return;
      }

      asking = true;
      refreshSession()
        .then((data) => {
          if (superseded) {
            return;
          }

          setAccessToken(data?.accessToken ?? null);
          setUnreachable(false);
        })
        .catch((err: unknown) => {
          if (!superseded && !isUnansweredAuthError(err)) {
            // Memory answered: there is no session after all.
            setAccessToken(null);
            setUnreachable(false);
          }
        })
        .finally(() => {
          asking = false;
        });
    }, UNREACHABLE_RETRY_MS);

    return () => {
      superseded = true;
      clearInterval(timer);
    };
  }, [unreachable]);

  useAutoRefreshToken(accessToken, refresh);

  // Native only — Capacitor (iOS/Android) or Tauri (desktop): complete "Sign in with
  // CI Portal" when the system browser redirects back into the app via the
  // `companion://oidc/callback?...` deep link. Unrelated deep links (other
  // schemes/paths) parse to null and are ignored. iOS often cold-starts from
  // Safari's "Open with Companion", so we also consume `getLaunchUrl` there — web
  // and Android keep the live listener only. Desktop's cold-start equivalent is
  // handled entirely inside addAppUrlOpenListener itself (main.rs unifies cold- and
  // warm-start delivery on that side), so no separate call is needed here for it.
  useEffect(() => {
    if (!isNativePlatform() && !isTauriPlatform()) {
      return;
    }

    let unsubscribe = () => {};

    let cancelled = false;
    const seenCodes = new Set<string>();

    const handleUrl = (url: string) => {
      const params = parseOidcCallbackUrl(url);

      if (!params) {
        return;
      }

      // Only the result of a sign-in THIS app started counts, failures included: the
      // state on the link must be the one `OidcButton` kept. Any other
      // `companion://oidc/callback` link (one somebody sent, one another app opened) is
      // dropped before it can sign the app into anyone's account, replace the key it
      // holds, or put its own text on the login screen.
      const pending = takePendingNativeOidcSignIn(params.state);

      if (!pending) {
        // An appliance from before the state echo answers this app's own sign-in with no
        // state. Its code is still not redeemed (nothing ties it to this app), but the
        // person is told why the sign-in did not finish rather than left watching nothing.
        if (!params.state && hasPendingNativeOidcSignIn()) {
          setLoginError(new Error(SERVER_UPDATE_REQUIRED));

          return;
        }

        console.warn('Ignoring a sign-in link this app did not start');

        return;
      }

      if (params.error || !params.code) {
        setLoginError(new Error(params.error || 'oidc_failed'));

        return;
      }

      if (seenCodes.has(params.code) || !claimNativeOidcCode(params.code)) {
        return;
      }

      seenCodes.add(params.code);
      const { code } = params;

      void (async () => {
        try {
          const key = await completeOidcNativeSignIn(code, pending.verifier);

          if (!key) {
            setLoginError(new Error('oidc_exchange_failed'));

            return;
          }

          setNativeKeyId(key);
          navigate('/', { replace: true });
        } catch (err: unknown) {
          setLoginError(err);
        }
      })();
    };

    void (async () => {
      // Subscribe first. iOS can deliver the Safari return as `appUrlOpen`
      // while `getLaunchUrl` is still awaiting; that event is dropped if the
      // listener is not up yet. Duplicate URLs are de-duped via `seenCodes`.
      const cleanup = await addAppUrlOpenListener(handleUrl);

      if (cancelled) {
        cleanup();

        return;
      }

      unsubscribe = cleanup;

      // iOS ONLY. The effect above already returned unless native, so checking
      // `isNativePlatform()` here was always true and Android consumed the
      // launch URL too — contradicting the contract three lines up, which says
      // web and Android keep the live listener only. Android delivers the
      // callback through `appUrlOpen`; reading the launch URL there re-handles
      // a deep link the listener has already taken.
      if (isIosPlatform()) {
        const launched = await getLaunchUrl();

        if (!cancelled && launched) {
          handleUrl(launched);
        }
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [navigate]);

  useEffect(() => {
    if (!isNativePlatform() || (!nativeKeyId && !accessToken)) {
      return;
    }

    void registerNativePushToken();
  }, [nativeKeyId, accessToken]);

  useEffect(() => {
    const handleAuthMessage = (event: MessageEvent) => {
      if (event.data === 'logout') {
        setAccessToken(null);
      }
    };

    authChannel.addEventListener('message', handleAuthMessage);

    return () => {
      authChannel.removeEventListener('message', handleAuthMessage);
    };
  }, []);

  // A failed attempt belongs to the page it was made on. This hook's state is
  // app-wide (it lives in a provider above the router), so without this a
  // rejected login left "Invalid credentials" sitting on the signup form the
  // user then navigated to — an error about a form they had not submitted,
  // above fields they had just filled in.
  //
  // Keyed on pathname alone, not the whole location: the OIDC callback rewrites
  // `search` on the same route while reporting its own failure through this same
  // slot, and reacting to that would clear the message before it could be read.
  //
  // `refreshError` is deliberately left alone. It says the session expired,
  // which stays true wherever the user navigates.
  const pathname = location.pathname;

  useEffect(() => {
    // Native cold-start from Safari lands on `/` then hops to `/login`. Do not
    // drop an OIDC error that was raised on the first path of that hop.
    if (pathname === '/login') {
      return;
    }

    setLoginError(null);
  }, [pathname]);

  return [
    {
      // A native sign-in never "expires" from the client's point of view: its access tokens are
      // renewed underneath it. Web keeps the JWT expiry check.
      expired: nativeKeyId ? false : isExpired(),
      authToken: accessToken,
      subject: decoded?.sub ?? null,
      authenticated: Boolean(accessToken) || Boolean(nativeKeyId),
      loading: loginLoading || initializing,
      initializing,
      unreachable,
      error: loginError ?? refreshError,
      signOutPrompt,
      signInEnded,
    },
    {
      login,
      logout,
      confirmSignOut,
      cancelSignOut,
      signup,
      completePortalMemoryConnect,
      completeMemoryPasswordConnect,
      refresh,
    },
  ];
}

function tokenRefreshAt(accessToken: string): number {
  const decoded = jwtDecode<JwtPayload>(accessToken);

  return (decoded.exp || 0) * 1000 - 60 * 1000;
}

function useAutoRefreshToken(accessToken: string | null | undefined, onRefresh: () => Promise<void>) {
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onRefreshRef = useRef(onRefresh);

  onRefreshRef.current = onRefresh;

  useEffect(() => {
    if (!accessToken) {
      return;
    }

    const schedule = () => {
      const delay = Math.max(tokenRefreshAt(accessToken) - Date.now(), 0);

      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }

      timeoutRef.current = setTimeout(() => {
        void onRefreshRef.current();
      }, delay);
    };

    // Background tabs throttle setTimeout. When the user comes back, recover
    // immediately if the access JWT is inside (or past) the refresh window.
    const recoverIfDue = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }

      if (Date.now() >= tokenRefreshAt(accessToken)) {
        void onRefreshRef.current();

        return;
      }

      schedule();
    };

    schedule();
    document.addEventListener('visibilitychange', recoverIfDue);
    window.addEventListener('focus', recoverIfDue);
    window.addEventListener('pageshow', recoverIfDue);

    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }

      document.removeEventListener('visibilitychange', recoverIfDue);
      window.removeEventListener('focus', recoverIfDue);
      window.removeEventListener('pageshow', recoverIfDue);
    };
  }, [accessToken]);
}

const { Provider, useHookContext } = createHookContext(useAuth);

export { Provider as AuthProvider, useHookContext as useAuth };
