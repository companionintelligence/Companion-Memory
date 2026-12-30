import type { IncomingHttpHeaders } from 'http';

const CALLBACK_PATH = '/api/authenticate/oidc/callback';
const INITIATE_PATH = '/api/authenticate/oidc';

export interface OidcCallbackRequestOrigin {
  /** `x-forwarded-proto` header value, if present (set by Traefik/Cloudflare). */
  forwardedProto?: string | string[];
  /** `x-forwarded-host` header value, if present. */
  forwardedHost?: string | string[];
  /** `Host` header value. */
  host?: string;
  /** Whether the inbound connection itself is TLS (`req.secure`). */
  secure: boolean;
}

/**
 * The four values the origin is worked out from, read off a request. Sign-in and the connected
 * services' callback (connections/utils/callbackUrls.ts) both read them here, so they trust the
 * same headers.
 */
export function readRequestOrigin(request: {
  headers: IncomingHttpHeaders;
  secure?: boolean;
}): OidcCallbackRequestOrigin {
  return {
    forwardedProto: request.headers['x-forwarded-proto'],
    forwardedHost: request.headers['x-forwarded-host'],
    host: request.headers.host,
    secure: request.secure === true,
  };
}

/**
 * Normalize a forwarded header to its first hop. These headers can arrive as an
 * array (multiple proxies set the same header) or a comma-separated list
 * (`https, http`); the left-most value is the one the original client connected
 * with. Using the raw value would otherwise yield an invalid `https,http://...`
 * proto or a multi-host authority.
 */
function firstForwardedValue(value?: string | string[]): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;

  return raw?.split(',')[0]?.trim() || undefined;
}

/**
 * The Hub can publish Memory privately while its public hostname has no DNS.
 * Pin both hops to an explicitly configured listener. A request header alone
 * must never choose the callback or downgrade a private HTTPS session.
 */
export function signInBaseUrl(
  origin: OidcCallbackRequestOrigin,
  publicBaseUrl: string,
  internalAuthority: string,
): string {
  if (!internalAuthority || origin.host !== internalAuthority) {
    return publicBaseUrl;
  }

  const local = /^127\.0\.0\.1:([1-9]\d{3,4})$/.exec(internalAuthority);
  const vpn = /^([a-z0-9-]+)\.([a-z0-9-]+)\.ts\.net(?::([1-9]\d{0,4}))?$/.exec(internalAuthority);
  const validLabel = (label: string) => label.length <= 63 && !label.startsWith('-') && !label.endsWith('-');
  const port = Number(local?.[1] ?? vpn?.[3] ?? 443);
  if (port > 65535 || !(local ? port >= 1024 : vpn && validLabel(vpn[1]) && validLabel(vpn[2]))) {
    return publicBaseUrl;
  }

  const expected = (local ? 'http://' : 'https://') + internalAuthority;

  return resolveRequestOrigin(origin) === expected ? new URL(expected).origin : publicBaseUrl;
}

/**
 * Build the OIDC `redirect_uri` (callback) for the "Sign in with CI-Portal" flow.
 *
 * Prefers `publicBaseUrl` — the app's stable public origin injected by CI-Hub as
 * `APP_BASE_URL` (e.g. `https://ci-memory-<org>.companionintelligence.com`).
 *
 * Without it the callback is derived from whatever host the browser used to reach
 * the app. Reaching it at the local `*.localhost` route then produces a
 * `http://...localhost/...` callback that CI-Portal cannot redirect a remote
 * browser back to — which is why Portal login fails when the app is opened on its
 * local route. The request-derived form is kept as a fallback for local/dev
 * installs that have no public base URL.
 */
export function resolveOidcCallbackUrl(origin: OidcCallbackRequestOrigin, publicBaseUrl?: string): string {
  const normalizedBase = normalizePublicBaseUrl(publicBaseUrl);

  if (normalizedBase) {
    return `${normalizedBase}${CALLBACK_PATH}`;
  }

  return `${resolveRequestOrigin(origin)}${CALLBACK_PATH}`;
}

function normalizePublicBaseUrl(publicBaseUrl?: string): string | undefined {
  return publicBaseUrl?.trim().replace(/\/+$/, '') || undefined;
}

/**
 * Parse `OIDC_CALLBACK_HOST_ALLOWLIST`: a comma-separated list of hostnames, where
 * `*.example.ts.net` matches any host under that domain (one or more labels deep) but
 * not the bare domain itself. Entries are lower-cased, trimmed, and stripped of any
 * trailing dot. Blank entries are dropped.
 */
export function parseCallbackHostAllowlist(raw?: string): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/\.$/, ''))
    .filter((entry) => entry.length > 0);
}

/**
 * Hosts the OIDC callback may always use, before anything is configured: any Tailscale
 * tailnet name or this computer, by name or by its loopback address. CI-Hub links an
 * app on "This machine only" at `http://127.0.0.1:<port>` and sets no APP_BASE_URL, so
 * the callback is built from that host; refusing it ended sign-in on a 500. CI-Portal
 * accepts all three spellings of loopback as a redirect.
 */
export const DEFAULT_CALLBACK_HOST_ALLOWLIST: readonly string[] = [
  '*.ts.net',
  'localhost',
  '127.0.0.1',
  '[::1]',
];

/**
 * The full callback allowlist: the defaults, plus the hosts CI-Portal provides —
 * `OIDC_CALLBACK_HOST_ALLOWLIST` (custom domains), the hostname of the public base URL
 * (`APP_BASE_URL`), and the hostnames of `CI_HUB_ORIGINS`. Duplicates are removed.
 */
export function buildCallbackHostAllowlist(options: {
  extra?: string;
  publicBaseUrl?: string;
  hubOrigins?: string;
}): string[] {
  const hosts = new Set<string>([
    ...DEFAULT_CALLBACK_HOST_ALLOWLIST,
    ...parseCallbackHostAllowlist(options.extra),
  ]);

  const publicHost = hostnameOf(normalizePublicBaseUrl(options.publicBaseUrl));

  if (publicHost) {
    hosts.add(publicHost);
  }

  for (const origin of (options.hubOrigins ?? '').split(',')) {
    const hubHost = hostnameOf(origin.trim());

    if (hubHost) {
      hosts.add(hubHost);
    }
  }

  return [...hosts];
}

function hostnameOf(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }

  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '') || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `hostname` (no port) is on the allowlist. An empty allowlist allows every
 * host; {@link buildCallbackHostAllowlist} never returns an empty one.
 */
export function isCallbackHostAllowed(hostname: string, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) {
    return true;
  }

  const host = hostname.toLowerCase().replace(/\.$/, '');

  return allowlist.some((pattern) => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".ts.net"

      return host.endsWith(suffix) && host.length > suffix.length;
    }

    return host === pattern;
  });
}

/**
 * Throws when the OIDC callback URL's host is not on the allowlist. Checked on the
 * final callback URL, so it covers both the configured public base and the
 * request-derived fallback.
 */
export function assertOidcCallbackHostAllowed(callbackUrl: string, allowlist: readonly string[]): void {
  if (allowlist.length === 0) {
    return;
  }

  const { hostname } = new URL(callbackUrl);

  if (!isCallbackHostAllowed(hostname, allowlist)) {
    throw new Error(`OIDC callback host "${hostname}" is not on OIDC_CALLBACK_HOST_ALLOWLIST`);
  }
}

/**
 * Marker on the bounce target. A bounce that lands back here must never bounce
 * again: any residual host-shape mismatch we failed to normalize (an explicit
 * `:443`, a trailing-dot FQDN, an IPv6 spelling) would otherwise redirect the
 * browser in a loop forever — turning a recoverable sign-in failure into a total
 * outage. One hop, then give up and let the flow proceed from here.
 */
export const OIDC_ORIGIN_BOUNCE_PARAM = 'origin_bounced';

/**
 * The raw host[:port] the browser addressed, as sent. The single place that derives it,
 * so the bounce comparison and the callback fallback can never disagree about which
 * host the browser actually used.
 */
function rawRequestHost(origin: OidcCallbackRequestOrigin): string {
  return namedRequestHost(origin) || 'localhost';
}

/** The host[:port] the request names, or undefined when it carries neither header. */
function namedRequestHost(origin: OidcCallbackRequestOrigin): string | undefined {
  return firstForwardedValue(origin.forwardedHost) || origin.host?.trim() || undefined;
}

/**
 * Whether the request names a host at all. Without one, {@link resolveRequestOrigin} answers
 * "localhost", which is right for sign-in on a local install but is no address to hand a provider.
 */
export function requestNamesHost(origin: OidcCallbackRequestOrigin): boolean {
  return namedRequestHost(origin) !== undefined;
}

/**
 * The host[:port] the browser used, canonicalised the same way `new URL().host`
 * canonicalises the public base — lower-cased, trailing dot removed, and the
 * scheme's default port dropped — so that benign spelling differences do not read
 * as a different host.
 */
function resolveRequestHost(origin: OidcCallbackRequestOrigin, scheme: string): string {
  const host = rawRequestHost(origin).toLowerCase();

  // Split off the port without tripping over an IPv6 literal's own colons.
  const portMatch = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(host);

  if (!portMatch) {
    return host;
  }

  const hostname = portMatch[1].replace(/\.$/, '');
  const port = portMatch[2];
  const isDefaultPort = (scheme === 'https:' && port === '443') || (scheme === 'http:' && port === '80');

  return port && !isDefaultPort ? `${hostname}:${port}` : hostname;
}

/**
 * The full origin the browser used. Only for the no-public-base fallback, where a
 * scheme is needed to build an absolute callback; the bounce below deliberately
 * ignores the scheme (see {@link resolveOidcOriginBounce}). The connected services'
 * callback (connections/utils/callbackUrls.ts) falls back to it the same way, so
 * both trust the same headers.
 */
export function resolveRequestOrigin(origin: OidcCallbackRequestOrigin): string {
  const proto = firstForwardedValue(origin.forwardedProto) || (origin.secure ? 'https' : 'http');

  return `${proto}://${rawRequestHost(origin)}`;
}

/**
 * Where to send the browser before starting OIDC, when it reached this app on a
 * host other than `publicBaseUrl`'s — or `null` when the flow can start here.
 *
 * The state/PKCE cookies are written on whatever host the browser used, but
 * `redirect_uri` is always the public base URL (CI-Portal only accepts registered
 * redirect URIs, so it cannot be the LAN address). When the two differ — an app
 * opened at its LAN address or its `*.localhost` route, which is the default for
 * an app that is installed but not publicly exposed — CI-Portal returns the
 * browser to the public host, which holds neither cookie, and sign-in dies with
 * `invalid_state`.
 *
 * Moving the browser to the public host *first* keeps the whole flow — cookies,
 * callback, and the session it establishes — in one place.
 *
 * Compares HOST, never scheme. Cookies are keyed by host, not by scheme, so the
 * scheme is irrelevant to the bug — and comparing it would be actively dangerous:
 * the ci-memory gateway used to set `X-Forwarded-Proto $scheme`, overwriting
 * Traefik's `https` with its own internal `http`, so an origin comparison would
 * never match on the public host and would bounce the browser to it forever.
 *
 * The gateway now forwards the client's scheme (`$client_proto` in
 * `infrastructure/gateway/nginx.conf`, so that `secure: req.secure` produces
 * Secure cookies on HTTPS installs), but keep comparing host only: any appliance
 * still running an older gateway image sends the rewritten `http`, and the host
 * comparison is correct either way.
 */
export function resolveOidcOriginBounce(
  origin: OidcCallbackRequestOrigin,
  publicBaseUrl: string | undefined,
  redirectPath?: string,
  alreadyBounced = false,
  client?: string,
  signupCode?: string,
  nativeBinding?: { challenge: string; state: string },
): string | null {
  // One hop only — never risk a redirect loop on the sign-in path.
  if (alreadyBounced) {
    return null;
  }

  const normalizedBase = normalizePublicBaseUrl(publicBaseUrl);

  if (!normalizedBase) {
    return null;
  }

  let publicUrl: URL;

  try {
    publicUrl = new URL(normalizedBase);
  } catch {
    // A malformed APP_BASE_URL would already break resolveOidcCallbackUrl; do not
    // compound it by bouncing the browser somewhere unparseable.
    return null;
  }

  // `host` (not `hostname`) so a non-default port is part of the comparison.
  if (resolveRequestHost(origin, publicUrl.protocol) === publicUrl.host.toLowerCase()) {
    return null;
  }

  const target = new URL(`${normalizedBase}${INITIATE_PATH}`);

  if (redirectPath) {
    target.searchParams.set('redirect', redirectPath);
  }

  // Native initiate (`?client=native`) must survive this hop. Dropping it turns
  // the callback into a web session cookie in Safari, and the phone never sees
  // `companion://oidc/callback`. Web sign-in does not send this flag.
  if (client === 'native') {
    target.searchParams.set('client', 'native');

    // So must the app's PKCE challenge and state: the bounced initiate refuses a native
    // sign-in without them, and the app drops a callback whose state it did not send.
    if (nativeBinding) {
      target.searchParams.set('code_challenge', nativeBinding.challenge);
      target.searchParams.set('app_state', nativeBinding.state);
    }
  }

  // An invitation must survive the hop for the same reason: the initiate
  // handler parks it in a cookie for the callback to read — and, finding no
  // code on the bounced request, CLEARS that cookie. So a second person
  // signing in from a LAN address was refused for lacking the invitation they
  // had just presented.
  if (signupCode) {
    target.searchParams.set('signup_code', signupCode);
  }

  target.searchParams.set(OIDC_ORIGIN_BOUNCE_PARAM, '1');

  return target.toString();
}

/** Allow a busy, co-hosted Portal to finish the one-time code exchange.
 * Retrying a redeemed code would fail PKCE. Keep all other deadlines unchanged.
 */
export function oidcRequestTimeout(issuer: string, callback: string, internal?: string): number {
  if (!internal) {
    return 10_000;
  }

  const target = new URL(callback);
  const portal = new URL(issuer);
  const local =
    target.protocol === 'https:' &&
    portal.protocol === 'https:' &&
    target.hostname.endsWith('.ts.net') &&
    target.host === internal &&
    target.hostname === portal.hostname;

  return local ? 30_000 : 10_000;
}
