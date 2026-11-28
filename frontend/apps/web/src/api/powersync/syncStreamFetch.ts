/**
 * The fetch the replica's sync client uses in the phone apps.
 *
 * With CapacitorHttp on (the iOS shell's `capacitor.config.ts`), `window.fetch` sends a POST
 * through the native network stack and settles only once the whole response is in. The sync stream
 * is one POST that the PowerSync service holds open until the client's token expires, so nothing
 * the server sent down it reached the phone until then, about five minutes later.
 *
 * The web view's own fetch reads a response as it arrives, and Capacitor keeps it as
 * `window.CapacitorWebFetch`, so the stream goes through that one. Unlike the native stack it is
 * held to CORS, which the PowerSync service answers for every origin and the gateway passes
 * through. Where something in between does not, the stream falls back to the patched fetch: late,
 * but it still syncs. Every other request keeps the patched fetch.
 *
 * The web view is also looser about cleartext (`NSAllowsArbitraryLoadsInWebContent`; the native
 * stack only has `NSAllowsLocalNetworking`), so plain http goes that way only on a local network.
 *
 * Known gap: on the iOS 27.0 simulator, WebKit's fetch often holds the last lines of a push until
 * more data arrives (a plain local server shows it too). A change then waits for the next push or
 * the 20 s keepalive, most visibly when catching up after a reopen. XHR progress events did not
 * hold anything there, but XHR keeps the whole response in memory, and a first sync can be very
 * large.
 */

/** What Capacitor's native bridge saves before CapacitorHttp replaces `window.fetch`. */
type CapacitorWindow = Window & { CapacitorWebFetch?: typeof fetch };

/** Loopback, private, link-local and CGNAT (Tailscale) IPv4 addresses. */
const LOCAL_IPV4 =
  /^(127|10)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
/** Loopback, unique-local and link-local IPv6 addresses, bracketed as `URL.hostname` gives them. */
const LOCAL_IPV6 = /^\[(::1\]|f[cd]|fe[89ab])/;

/** Whether a request to this URL is encrypted, or stays on a local network. */
function staysPrivate(url: string): boolean {
  const { protocol, hostname } = new URL(url);

  if (protocol === 'https:') {
    return true;
  }

  if (hostname.startsWith('[')) {
    return LOCAL_IPV6.test(hostname);
  }

  if (/^\d+(\.\d+){3}$/.test(hostname)) {
    return LOCAL_IPV4.test(hostname);
  }

  return !hostname.includes('.') || hostname.endsWith('.local');
}

export const syncServiceFetch: typeof fetch = async (input, init) => {
  const webViewFetch = (window as CapacitorWindow).CapacitorWebFetch;
  const url = String(input);
  const isSyncStream = init?.method === 'POST' && url.endsWith('/sync/stream');

  // Nothing to get around where nothing patched `fetch` (the Android shell, a browser).
  if (!webViewFetch || webViewFetch === window.fetch || !isSyncStream || !staysPrivate(url)) {
    return fetch(input, init);
  }

  try {
    return await webViewFetch.call(window, input, init);
  } catch (error) {
    // The client gave up (a disconnect, or its connect timeout): do not send it again.
    if (init.signal?.aborted) {
      throw error;
    }

    console.warn(
      '[PowerSync] The web view could not open the sync stream; trying the native network, which delivers changes only when the stream ends',
      error,
    );

    return fetch(input, init);
  }
};
