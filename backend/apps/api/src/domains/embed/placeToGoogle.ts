/**
 * Which URLs would tell Google about a place, so a link preview never requests one.
 *
 * Imported records are full of them. A Takeout Maps review or saved place is a
 * `google.com/maps/...` or `maps.google.com/?q=<address>` url, a chat pin is
 * `maps.google.com/?q=<lat>,<lng>` or a `maps.app.goo.gl` short link, and a
 * browsing history holds every Google search. Fetching one for its title sends
 * the place id, the coordinates or the search text to Google from the appliance.
 *
 * Covered: Maps, Earth, local and travel pages and Google Search links with a
 * query, on every Google country domain; the Maps API and tile hosts; and the
 * short links that stand for a place. The rest of Google (Docs, Drive, Photos,
 * Play, help pages) is not affected.
 */

/** `google.<tld>` and anything under it; the capture is whatever precedes `google.`. */
const GOOGLE_HOST = /^(?:(.+)\.)?google\.(?:com|cat|[a-z]{2}|(?:co|com|it|ne|off)\.[a-z]{2})$/;

/** A subdomain of a Google domain that is Maps, Earth, local places or map tiles. */
const MAPS_LABEL =
  /^(?:maps?|mapsengine|mymaps|earth|ditu|local|places|streetview|mts?\d*|khms?\d*|cbks?\d*)$/;

/** The subdomains that are Google web search itself, as the bare domain is. */
const SEARCH_SUBDOMAINS = new Set(['', 'www', 'm', 'encrypted', 'ipv4', 'ipv6', 'images', 'scholar', 'cse']);

/** Pages of the search domain whose address is itself a place or a journey. */
const PLACE_PATH = /^\/(?:maps|local|localservices|travel|flights)(?:\/|$)/i;

/** The query parameters that hold what was searched for. */
const SEARCH_PARAMS = ['q', 'query', 'oq', 'as_q', 'as_epq', 'as_oq'];

/** Maps hosts outside the `google.<tld>` domains: a static map's URL is its coordinates. */
const MAPS_HOSTS = new Set([
  'googlemaps.com',
  'www.googlemaps.com',
  'maps.googleapis.com',
  'maps.gstatic.com',
  'places.googleapis.com',
  'tile.googleapis.com',
  'streetviewpixels-pa.googleapis.com',
]);

/** Short links that stand for a place or a search, matched against host + path. */
const PLACE_SHORT_LINK =
  /^(?:(?:maps|earth)\.app\.goo\.gl\/|(?:app\.)?goo\.gl\/maps(?:\/|$)|g\.page\/|g\.co\/(?:maps|kgs)(?:\/|$)|plus\.codes\/)/i;

const WEB_ADDRESS = /^\s*https?:\/\//i;

/** True when requesting `url` would hand Google a place: a map, a place page or a search. */
export function carriesPlaceToGoogle(url: string | URL): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const host = parsed.hostname.replace(/\.$/, '');
  const path = parsed.pathname.replace(/\/{2,}/g, '/');
  if (MAPS_HOSTS.has(host) || PLACE_SHORT_LINK.test(`${host}${path}`)) {
    return true;
  }

  const google = GOOGLE_HOST.exec(host);
  if (!google) {
    return false;
  }

  const subdomain = google[1] ?? '';
  if (subdomain.split('.').some((label) => MAPS_LABEL.test(label))) {
    return true;
  }

  // A search on any Google site. Usually `q`, but `kgmid` and `ludocid` name a place outright.
  if (/^\/search\/?$/i.test(path) && parsed.search !== '') {
    return true;
  }

  // A Google address that hands on another one (`/url`, a consent or sign-in `continue`).
  if ([...parsed.searchParams.values()].some((v) => WEB_ADDRESS.test(v) && carriesPlaceToGoogle(v))) {
    return true;
  }

  if (!SEARCH_SUBDOMAINS.has(subdomain)) {
    return false;
  }

  return (
    PLACE_PATH.test(path) ||
    SEARCH_PARAMS.some((name) => {
      const text = parsed.searchParams.get(name)?.trim();

      // On `/url` an address in `q` is where the link goes (Docs, Calendar), not a search.
      return !!text && !(path === '/url' && WEB_ADDRESS.test(text));
    })
  );
}
