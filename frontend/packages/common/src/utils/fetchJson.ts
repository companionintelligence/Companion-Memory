import { apiKeyHeaders, deviceAccessTokensActive, getApiKey, refreshDeviceAccessToken } from './apiAuth';
import { buildApiUrl, isNativePlatform } from './apiBase';
import { markMemorySignInEnded, memorySignInEnded } from './memorySignIn';
import { guardApplianceRequest } from './offlineWrites';

interface Opts extends RequestInit {
  timeout?: number;
  /**
   * Suppress the automatic `x-api-key` header. Set it for requests that are NOT going to
   * the configured CI-Server appliance — today that means the on-device Local Hub sidecar
   * (`localHub.ts` / `outbox.ts`), which is a different origin with its own bearer token.
   * Two reasons, both real: the appliance API key has no business being sent to another
   * server, and the sidecar's CORS policy allowlists a fixed set of request headers — an
   * unexpected `x-api-key` fails the WebView's preflight and the request never goes out.
   */
  skipApiKey?: boolean;
  /**
   * Let a write go out while the connection probe says the appliance is unreachable
   * (`offlineWrites.ts`). Only for writers that queue and retry on their own and so do
   * not need the person told anything — the Local Hub outbox drain, position uploads,
   * capture uploads. A user-initiated write leaves it unset and is refused with an
   * `OfflineWriteError` plus the shared dialog instead of failing on the network.
   */
  allowOffline?: boolean;
}

/** `apiFetch`'s init: a `RequestInit` plus the same opt-out `fetchJson` takes. */
export type ApiFetchInit = RequestInit & { allowOffline?: boolean };

/**
 * `streamingFetch`'s init. `bufferedFallback: false` keeps a native request on the
 * webview fetch: no buffered CapacitorHttp retry when that fetch fails.
 */
export type StreamingFetchInit = RequestInit & { bufferedFallback?: boolean };

/**
 * Field-level validation issue reported by the API. Mirrors the zod issue
 * shape the backend ValidationPipe puts in the `errors` array of 400 bodies,
 * so forms can attach server-side messages to the offending field.
 */
export interface FetchJsonIssue {
  path?: Array<string | number>;
  message?: string;
}

/**
 * Error thrown by {@link fetchJson} for non-2xx responses. Carries the HTTP
 * status so callers can branch on it (e.g. useAuth retries a refresh exactly
 * once on 403 — a stale CSRF token — but never on 401, which means the session
 * itself is invalid). When the response body is JSON, `message` is the
 * server's message and `issues` holds any field-level validation errors, so
 * the backend stays the single source of truth for validation rules.
 */
export class FetchJsonError extends Error {
  readonly status: number;

  readonly issues: FetchJsonIssue[];

  constructor(status: number, statusText: string, serverMessage?: string, issues: FetchJsonIssue[] = []) {
    super(serverMessage || `Fetch failed: ${status} ${statusText}`);
    this.name = 'FetchJsonError';
    this.status = status;
    this.issues = issues;
  }
}

// A stalled error body must not hang callers: the request timeout (if any) was
// already cleared when headers arrived, and before body parsing existed the
// error path threw at headers without reading the body — so the read gets its
// own hard bound.
const ERROR_BODY_TIMEOUT_MS = 3_000;

// Normalize a wire entry to the declared shape: only plain objects count, and
// path/message are kept only when their runtime types match.
function toIssue(entry: unknown): FetchJsonIssue[] {
  if (typeof entry !== 'object' || entry == null || Array.isArray(entry)) {
    return [];
  }

  const { path, message } = entry as { path?: unknown; message?: unknown };

  return [
    {
      path: Array.isArray(path)
        ? path.filter(
            (segment): segment is string | number =>
              typeof segment === 'string' || typeof segment === 'number',
          )
        : undefined,
      message: typeof message === 'string' ? message : undefined,
    },
  ];
}

/**
 * Read the error body under a hard time bound. The stream is drained through a
 * reader we own so the timeout can cancel it: abandoning a `res.json()` would
 * leave the abandoned read holding the connection for the lifetime of the
 * page, which is the opposite of what the bound is for (and `json()` locks the
 * body, so it cannot be cancelled afterwards).
 */
async function readErrorBody(res: Response): Promise<string | undefined> {
  const stream = res.body;

  if (typeof stream?.getReader !== 'function') {
    // Response-like without a readable stream (some runtimes, test doubles):
    // race text() instead and accept that there is nothing to cancel.
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const text = res.text();
      // A late rejection must not surface as an unhandled rejection once the
      // timer has won the race.
      text.catch(() => undefined);

      return await Promise.race([
        text,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ERROR_BODY_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer != null) {
        clearTimeout(timer);
      }
    }
  }

  const reader = stream.getReader();
  const timer = setTimeout(() => {
    // Best effort: releases the underlying connection. Pending reads settle as
    // done, so the loop below exits with whatever arrived before the bound.
    void reader.cancel().catch(() => undefined);
  }, ERROR_BODY_TIMEOUT_MS);

  try {
    const decoder = new TextDecoder();
    let text = '';

    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      text += decoder.decode(value, { stream: true });
    }

    return text + decoder.decode();
  } finally {
    clearTimeout(timer);
  }
}

async function parseErrorBody(res: Response): Promise<{ serverMessage?: string; issues: FetchJsonIssue[] }> {
  try {
    const text = await readErrorBody(res);
    const body: unknown = text ? JSON.parse(text) : undefined;

    if (typeof body !== 'object' || body == null) {
      return { issues: [] };
    }

    const { message, errors, error } = body as { message?: unknown; errors?: unknown; error?: unknown };

    return {
      // NestJS sends `message` as a string (or string[] from some built-in
      // pipes); object payloads thrown with only an `error` key fall back to it.
      serverMessage:
        typeof message === 'string'
          ? message
          : Array.isArray(message)
            ? message.join('; ')
            : typeof error === 'string'
              ? error
              : undefined,
      issues: Array.isArray(errors) ? errors.flatMap(toIssue) : [],
    };
  } catch (err) {
    // A caller-supplied signal aborting mid-read is a cancellation, not a
    // server failure — let it propagate as such. (Name check rather than
    // instanceof: DOMException does not extend Error in every runtime.)
    if (err != null && typeof err === 'object' && (err as Error).name === 'AbortError') {
      throw err;
    }

    // Body wasn't JSON (e.g. a proxy error page) — fall back to the status line
    return { issues: [] };
  }
}

type CapacitorHttpPlugin = {
  request: (opts: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    data?: unknown;
    connectTimeout?: number;
    readTimeout?: number;
    responseType?: 'arraybuffer' | 'blob' | 'json' | 'text';
  }) => Promise<{ status: number; data: unknown; headers?: Record<string, string> }>;
};

function capacitorHttp(): CapacitorHttpPlugin | undefined {
  if (typeof window === 'undefined' || !isNativePlatform()) {
    return undefined;
  }

  const cap = (
    window as unknown as {
      Capacitor?: {
        Plugins?: { CapacitorHttp?: CapacitorHttpPlugin };
        registerPlugin?: (name: string) => CapacitorHttpPlugin;
      };
    }
  ).Capacitor;

  const existing = cap?.Plugins?.CapacitorHttp;

  if (existing?.request) {
    return existing;
  }

  try {
    const registered = cap?.registerPlugin?.('CapacitorHttp');

    if (registered?.request) {
      return registered;
    }
  } catch {
    /* native binary does not expose the plugin */
  }

  return undefined;
}

function flattenHeaders(headers?: HeadersInit): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });

    return out;
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }

  return { ...headers };
}

/** The value of `name` in `headers`, matched without regard to case. */
function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  const match = Object.keys(headers).find((key) => key.toLowerCase() === lower);

  return match === undefined ? undefined : headers[match];
}

/** `headers` with `name` set to `value`, replacing it whatever its case. */
function withHeader(headers: Record<string, string>, name: string, value: string): Record<string, string> {
  const lower = name.toLowerCase();
  const out = Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== lower));

  out[name] = value;

  return out;
}

/**
 * Send, and when Memory answers 401 to the device access token the request carried, send once
 * more with a new one (`apiAuth.ts`). A token can expire between the app checking it and the
 * request arriving, or while the phone slept with its timers stopped. A 401 means Memory did
 * nothing, so sending again is safe. Only a body that can be sent twice is: none, or text.
 */
async function sendWithFreshDeviceToken(
  send: (headers: Record<string, string>) => Promise<Response>,
  headers: Record<string, string>,
  body: BodyInit | null | undefined,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  const response = await send(headers);

  if (response.status !== 401 || !deviceAccessTokensActive() || signal?.aborted) {
    return response;
  }

  const sent = headerValue(headers, 'x-api-key');

  if (!sent || (body != null && typeof body !== 'string')) {
    return response;
  }

  const fresh = await refreshDeviceAccessToken(sent);

  if (!fresh) {
    return response;
  }

  void response.body?.cancel().catch(() => undefined);

  return send(withHeader(headers, 'x-api-key', fresh));
}

function requestData(body: BodyInit | null | undefined): unknown {
  if (body == null) {
    return undefined;
  }

  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }

  return body;
}

/**
 * CapacitorHttp.request JSON-serializes `data`. Multipart (and other binary
 * bodies) must keep the webview/patched `fetch` path so the boundary and bytes
 * survive — otherwise `POST /api/files/upload` lands as `{}`.
 */
function isBinaryBody(body: BodyInit | null | undefined): boolean {
  if (body == null || typeof body === 'string') {
    return false;
  }

  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    return true;
  }

  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return true;
  }

  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) {
    return true;
  }

  return typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body);
}

// Statuses a Response may not carry a body with (the Fetch spec's "null body
// status"). `new Response(body, { status })` THROWS a TypeError for these when
// `body` is anything but null — the empty string included.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Wrap a CapacitorHttp result in a Response.
 *
 * CapacitorHttp reports an empty body as `data: ''` (or no data at all), and the
 * wrapper used to hand that straight to `new Response('', { status: 204 })`,
 * which throws. So every native request the server answered 204 rejected in
 * here AFTER the server had acted: the caller saw a failure for a delete that
 * had happened. A deleted chat stayed in the open list (iOS QA, CHAT-03); the
 * same shape hit account deletion, API-key revoke and MCP-server removal. HEAD
 * has no body either, so it is built without one too. Every other status keeps
 * its body exactly as before.
 */
function toResponse(
  result: { status: number; headers?: HeadersInit },
  body: BodyInit,
  method: string,
): Response {
  const bodyless = NULL_BODY_STATUSES.has(result.status) || method === 'HEAD';

  return new Response(bodyless ? null : body, { status: result.status, headers: result.headers });
}

/**
 * Native webview `fetch` is CORS-bound and has no Hub cookie. CapacitorHttp
 * goes out as a real origin-less request so Traefik/Memory see the call.
 * Web and tests without the plugin keep `window.fetch`.
 */
async function nativeAwareFetch(input: RequestInfo, init: RequestInit, timeout?: number): Promise<Response> {
  const { response, finalUrl } = await sendOnce(input, init, timeout);

  return checkDeviceSignIn(typeof input === 'string' ? input : input.url, init.headers, response, finalUrl);
}

/** What a request answered, and the URL it ended at after any redirects. */
interface SentRequest {
  response: Response;
  finalUrl: string | undefined;
}

async function sendOnce(input: RequestInfo, init: RequestInit, timeout?: number): Promise<SentRequest> {
  // CapacitorHttp's POST bridge drops both redirect and signal. A 307/308 could
  // then forward a private scan to a different host. Capacitor saves the original
  // WebView fetch before patching it. Never retry a blocked request via the bridge.
  if (init.redirect === 'error' && isNativePlatform()) {
    const webFetch = (window as Window & { CapacitorWebFetch?: typeof fetch }).CapacitorWebFetch;
    if (typeof webFetch !== 'function') {
      throw new Error('This app cannot block redirects. Update the app before trying again.');
    }

    const response = await webFetch.call(window, input, init);

    return { response, finalUrl: undefined };
  }

  const cap = typeof input === 'string' ? capacitorHttp() : undefined;

  if (!cap?.request || typeof input !== 'string' || isBinaryBody(init.body)) {
    const response = await fetch(input, init);

    return { response, finalUrl: response.redirected ? response.url : undefined };
  }

  // URLSession rejects relative paths (`/api/...`) and non-http(s) schemes
  // (`capacitor://…`) as "unsupported URL". Never hand those to CapacitorHttp.
  if (!/^https?:\/\//i.test(input)) {
    throw new Error(
      `Native HTTP needs an absolute http(s) URL (got "${input}"). Pick a Memory Server again.`,
    );
  }

  let result: { status: number; data?: unknown; headers?: HeadersInit; url?: string };
  const method = (init.method ?? 'GET').toUpperCase();

  try {
    result = await cap.request({
      url: input,
      method,
      headers: flattenHeaders(init.headers),
      data: requestData(init.body),
      ...(timeout != null ? { connectTimeout: timeout, readTimeout: timeout } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (/unsupported url/i.test(message)) {
      throw new Error(`Could not request ${input} (${message})`, { cause: err });
    }

    throw err;
  }

  const body = typeof result.data === 'string' ? result.data : JSON.stringify(result.data ?? {});

  return { response: toResponse(result, body, method), finalUrl: result.url };
}

/** The `message` of the 401 a request gets once Memory no longer takes this device's key. */
export const MEMORY_SIGN_IN_ENDED = 'MEMORY_SIGN_IN_ENDED';

/** Memory is asked whether the key still works at most this often. */
const SIGN_IN_CHECK_MIN_GAP_MS = 30_000;

let signInCheck: Promise<void> | null = null;
let lastSignInCheckAt = 0;

/** `url` as an absolute URL, or null. Relative paths resolve against the page, as `fetch` would. */
function absoluteUrl(url: string): URL | null {
  try {
    return new URL(url, typeof window !== 'undefined' ? window.location.href : undefined);
  } catch {
    return null;
  }
}

/**
 * Whether a request to Memory's API was answered by something else: it ended on another origin
 * (a Hub's edge redirecting it to the Hub's sign-in page), or it got a web page where Memory's API
 * only ever answers JSON. Followed silently, the page read as JSON gave the person "invalid JSON".
 */
function answeredBySignInPage(requested: string, finalUrl: string | undefined, response: Response): boolean {
  const from = absoluteUrl(requested);

  if (!from) {
    return false;
  }

  const to = finalUrl ? absoluteUrl(finalUrl) : null;

  if (to && to.origin !== from.origin) {
    return true;
  }

  return (
    from.pathname.startsWith('/api/') && /text\/html/i.test(response.headers?.get?.('content-type') ?? '')
  );
}

/**
 * A request that carried this device's key and was refused (401) or turned away to a sign-in page
 * may mean Memory no longer takes the key. Memory is asked once (`GET /keys/check`) before the app
 * says so (`memorySignIn.ts`): one failed request proves nothing about the key. A request turned
 * away to a page comes back as a 401 with {@link MEMORY_SIGN_IN_ENDED}, never as the page.
 */
function checkDeviceSignIn(
  requested: string,
  headers: HeadersInit | undefined,
  response: Response,
  finalUrl: string | undefined,
): Response {
  const sentKey = headerValue(flattenHeaders(headers), 'x-api-key');

  if (!sentKey) {
    return response;
  }

  const turnedAway = answeredBySignInPage(requested, finalUrl, response);

  // With short-lived tokens the native side answers this itself: the token refresh after a 401
  // asks Memory about the key, and a refusal arrives as `revoked` (`apiAuth.ts`).
  if ((turnedAway || response.status === 401) && !deviceAccessTokensActive()) {
    confirmSignInEnded(requested, sentKey);
  }

  if (!turnedAway) {
    return response;
  }

  void response.body?.cancel?.().catch(() => undefined);

  return new Response(JSON.stringify({ statusCode: 401, message: MEMORY_SIGN_IN_ENDED }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Ask Memory whether `key` still works, and record it when Memory says it does not. Never throws. */
function confirmSignInEnded(requested: string, key: string): void {
  const origin = absoluteUrl(requested)?.origin;

  if (
    !origin ||
    signInCheck ||
    memorySignInEnded() ||
    Date.now() - lastSignInCheckAt < SIGN_IN_CHECK_MIN_GAP_MS
  ) {
    return;
  }

  lastSignInCheckAt = Date.now();
  signInCheck = (async () => {
    try {
      const url = `${origin}/api/keys/check`;
      const { response, finalUrl } = await sendOnce(url, { headers: { 'x-api-key': key } }, 10_000);
      const refused =
        response.status === 401 || response.status === 403 || answeredBySignInPage(url, finalUrl, response);

      void response.body?.cancel().catch(() => undefined);

      // Only for the key requests still carry: a sign-in since then holds another.
      if (refused && getApiKey() === key) {
        markMemorySignInEnded();
      }
    } catch {
      // Memory could not be asked, which says nothing about the key.
    } finally {
      signInCheck = null;
    }
  })();
}

/**
 * `fetch` that uses CapacitorHttp on native (no CORS) and resolves string
 * paths against the current Memory origin. Apollo and other callers that need
 * a Response — not parsed JSON — should use this instead of `window.fetch`.
 */
export async function apiFetch(input: RequestInfo | URL, init?: ApiFetchInit): Promise<Response> {
  const { allowOffline, ...rest } = init ?? {};

  if (typeof input === 'string' || input instanceof URL) {
    const url = typeof input === 'string' ? buildApiUrl(input) : input.toString();
    guardApplianceRequest(url, rest.method, allowOffline);

    return sendWithFreshDeviceToken(
      (headers) => nativeAwareFetch(url, { ...rest, headers }),
      flattenHeaders(rest.headers),
      rest.body,
      rest.signal,
    );
  }

  guardApplianceRequest(input.url, rest.method ?? input.method, allowOffline);

  return nativeAwareFetch(input, rest);
}

/**
 * Fetch a streaming / binary API response (chat generate, thread attach).
 *
 * CapacitorHttp patches `window.fetch` and buffers the body as UTF-8 text.
 * Chat tokens are length-prefixed binary frames — a payload ≥ 128 bytes
 * puts a non-UTF-8 byte in the length field and the patched path corrupts
 * the stream. Nest already CORS-allows `capacitor://localhost`, so the
 * unpatched webview fetch can stream bytes with `x-api-key`. If that
 * preflight fails, fall back to a buffered but binary-safe CapacitorHttp
 * `arraybuffer` (the reply lands all at once after generation finishes).
 *
 * On-device LocalLLM is a later opt-in. Do not route this helper through
 * `generateOffline` — `isAvailable()` is a RAM floor, not a loaded model.
 *
 * A response that never ends (the live change stream) passes
 * `bufferedFallback: false`. The buffered request resolves only once the body
 * is complete and takes no abort signal, so on an endless stream it would never
 * resolve and would hold a connection to the server for good. Such a caller
 * gets the webview fetch's own error (an abort included) and retries itself.
 *
 * An aborted request is never sent again as a buffered one, whatever the caller
 * asked. The caller wants nothing more. For a chat POST the retry would run the
 * whole generation a second time.
 */
export async function streamingFetch(input: string, init?: StreamingFetchInit): Promise<Response> {
  const { bufferedFallback = true, ...rest } = init ?? {};
  const url = buildApiUrl(input);
  const headers = {
    ...apiKeyHeaders(),
    ...flattenHeaders(rest.headers),
  };
  const send = async (sentHeaders: Record<string, string>): Promise<Response> => {
    const next = { ...rest, headers: sentHeaders };
    const checked = (response: Response) =>
      checkDeviceSignIn(url, sentHeaders, response, response.redirected ? response.url : undefined);

    if (!isNativePlatform()) {
      return checked(await fetch(url, next));
    }

    try {
      return checked(await unpatchedWebFetch()(url, next));
    } catch (error) {
      if (!bufferedFallback || rest.signal?.aborted) {
        throw error;
      }

      return checked(await nativeBinaryFetch(url, next));
    }
  };

  return sendWithFreshDeviceToken(send, headers, rest.body, rest.signal);
}

function unpatchedWebFetch(): typeof fetch {
  const w = window as Window & { __ciUnpatchedFetch?: typeof fetch };

  if (w.__ciUnpatchedFetch) {
    return w.__ciUnpatchedFetch;
  }

  if (typeof document === 'undefined') {
    return fetch.bind(window);
  }

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText = 'display:none;width:0;height:0;border:0';
  document.documentElement.appendChild(iframe);

  const childFetch = iframe.contentWindow?.fetch;

  if (typeof childFetch === 'function' && iframe.contentWindow) {
    w.__ciUnpatchedFetch = childFetch.bind(iframe.contentWindow);

    return w.__ciUnpatchedFetch;
  }

  return fetch.bind(window);
}

function decodeCapacitorBinaryBody(data: unknown): BodyInit {
  if (data instanceof ArrayBuffer) {
    return data;
  }

  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  }

  if (typeof data === 'string') {
    // Capacitor's arraybuffer responseType is a base64 string. A UTF-8 text
    // fallback (plugin ignored responseType) still round-trips through atob
    // only when the payload is actually base64 — otherwise keep the string.
    if (/^[A-Za-z0-9+/]+=*$/.test(data) && data.length % 4 === 0) {
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);

      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }

      return bytes;
    }

    return data;
  }

  return JSON.stringify(data ?? {});
}

async function nativeBinaryFetch(url: string, init: RequestInit): Promise<Response> {
  const cap = capacitorHttp();

  if (!cap?.request) {
    return fetch(url, init);
  }

  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`Native HTTP needs an absolute http(s) URL (got "${url}"). Pick a Memory Server again.`);
  }

  const method = (init.method ?? 'GET').toUpperCase();
  const result = await cap.request({
    url,
    method,
    headers: flattenHeaders(init.headers),
    data: requestData(init.body),
    responseType: 'arraybuffer',
  });

  return toResponse(result, decodeCapacitorBinaryBody(result.data), method);
}

export async function fetchJson<T>(input: RequestInfo, init?: Opts): Promise<T | undefined> {
  const { timeout, skipApiKey, allowOffline, ...rest } = init ?? {};

  // On native, attach the API key (`x-api-key`). No-op on web (returns `{}`), so the
  // request is unchanged. Callers pass plain-object headers, so a shallow merge is
  // safe; the caller's own headers take precedence on the (unused) key collision.
  const keyHeaders = skipApiKey ? {} : apiKeyHeaders();

  if (Object.keys(keyHeaders).length > 0) {
    rest.headers = { ...keyHeaders, ...(rest.headers as Record<string, string> | undefined) };
  }

  // String paths (e.g. `/api/...`) are resolved against the configured API origin.
  // On web this is a no-op (origin is ''); on native it targets the user's server.
  const resolved = typeof input === 'string' ? buildApiUrl(input) : input;

  // Refused before the timer below is armed and before anything leaves: see `offlineWrites.ts`.
  guardApplianceRequest(
    typeof resolved === 'string' ? resolved : resolved.url,
    rest.method ?? (typeof resolved === 'string' ? undefined : resolved.method),
    allowOffline,
  );

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  if (timeout != null && rest.signal == null) {
    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), timeout);
    rest.signal = controller.signal;
  }

  // The deadline covers reading a success body too: aborting the signal errors the body
  // stream, so a server that sends headers and then stalls cannot outlive `timeout`. It also
  // means a 2xx whose headers arrive in time and whose body arrives after the deadline
  // rejects with `AbortError`, even when the server has already applied the write. An
  // error response gives up the deadline at its headers and reads its body under
  // `ERROR_BODY_TIMEOUT_MS` instead, as before.
  // clear in `finally`: if fetch() rejects (network error, DNS failure) before
  // the timeout fires, skipping the clear would leave the timer pending — it
  // would later abort an already-settled request and keep the event loop alive.
  let res: Response;
  let text: string | undefined;
  try {
    res =
      typeof resolved === 'string'
        ? await sendWithFreshDeviceToken(
            (headers) => nativeAwareFetch(resolved, { ...rest, headers }, timeout),
            flattenHeaders(rest.headers),
            rest.body,
            rest.signal,
          )
        : await nativeAwareFetch(resolved, rest, timeout);

    if (res.ok) {
      text = await res.text();
    }
  } finally {
    if (timeoutId != null) {
      clearTimeout(timeoutId);
    }
  }

  if (!res.ok) {
    const { serverMessage, issues } = await parseErrorBody(res);
    throw new FetchJsonError(res.status, res.statusText, serverMessage, issues);
  }

  return text ? (JSON.parse(text) as T) : undefined;
}
