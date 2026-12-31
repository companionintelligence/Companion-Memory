/**
 * Which URLs would tell Google about a place, so a link preview never requests one.
 *
 * Imported records are full of them. A Takeout Maps review is a
 * `google.com/maps/...` url with the place id, a shared pin is
 * `maps.google.com/?q=<lat>,<lng>` or a `maps.app.goo.gl` short link, an "add to
 * calendar" link writes out the address of the event, and bookmarks hold routes
 * and Google searches. Fetching one for its title sends the place, the address
 * or the search text to Google from the appliance.
 *
 * Covered: Maps, Earth, local and travel pages and Google Search links with a
 * query, on every Google country domain; the Maps API and tile hosts; Google
 * Calendar links that write out an event; Google Photos searches; Waze, which is
 * Google's; and the short links that stand for a place, or whose target only
 * Google knows. The rest of Google (Docs, Drive, shared photos and calendars,
 * Play, help pages) is not affected.
 */

/** `google.<tld>` and anything under it; the capture is whatever precedes `google.`. */
const GOOGLE_HOST = /^(?:(.+)\.)?google\.(?:com|cat|[a-z]{2}|(?:co|com|it|ne|off)\.[a-z]{2})$/;

/** A subdomain of a Google domain that is Maps, Earth, local places, travel or map tiles. */
const MAPS_LABEL =
  /^(?:maps?|maps-api-ssl|mapsengine|mymaps|timeline|earth|ditu|local|places|streetview|travel|flights|hotels|mts?\d*|khms?\d*|cbks?\d*)$/;

/** The subdomains that are Google web search itself, as the bare domain is. */
const SEARCH_SUBDOMAINS = new Set([
  '',
  'www',
  'm',
  'encrypted',
  'ipv4',
  'ipv6',
  'images',
  'scholar',
  'search',
  'cse',
]);

/** Pages of the search domain whose address is itself a place or a journey. */
const PLACE_PATH = /^\/(?:maps|local|localservices|travel|flights|hotels)(?:\/|$)/i;

/** The query parameters that hold what was searched for. */
const SEARCH_PARAMS = ['q', 'query', 'oq', 'as_q', 'as_epq', 'as_oq'];

/** Google Calendar where it was before `calendar.google.com`. */
const CALENDAR_PATH = /^\/calendar(?:\/|$)/i;

/** What an "add event" link writes out, and the `q` of a search in the calendar itself. */
const EVENT_PARAMS = ['location', 'text', 'details', 'q'];

/** A Google Photos search: what was searched for is in the path. */
const PHOTOS_SEARCH_PATH = /^\/(?:u\/\d+\/)?search\//i;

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

/** Waze is Google's, and its addresses are places, routes and the live map around one. */
const WAZE_HOST = /(?:^|\.)waze\.(?:com|to)$/;

/**
 * Short links, matched against host + path: the ones that stand for a place or a
 * search, and the ones that can stand for anything (`share.google`, `search.app`,
 * a bare `goo.gl/<code>`). Only Google can say where those lead, so asking is
 * already telling it.
 */
const PLACE_SHORT_LINK =
  /^(?:(?:maps|earth|search|images)\.app\.goo\.gl\/|(?:app\.)?goo\.gl\/(?:maps(?:\/|$)|[^/]+\/?$)|g\.page\/|g\.co\/(?:maps|kgs)(?:\/|$)|plus\.codes\/|share\.google\/|search\.app\/)/i;

const WEB_ADDRESS = /^\s*https?:\/\//i;

/** True when requesting `url` would hand Google a place: a map, a place page, an event's address or a search. */
export function carriesPlaceToGoogle(url: string | URL): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const host = parsed.hostname.replace(/\.$/, '');
  const path = parsed.pathname.replace(/\/{2,}/g, '/');
  if (MAPS_HOSTS.has(host) || WAZE_HOST.test(host) || PLACE_SHORT_LINK.test(`${host}${path}`)) {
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

  if (subdomain === 'photos' && PHOTOS_SEARCH_PATH.test(path)) {
    return true;
  }

  // A Google address that hands on another one (`/url`, a consent or sign-in `continue`).
  if ([...parsed.searchParams.values()].some((v) => WEB_ADDRESS.test(v) && carriesPlaceToGoogle(v))) {
    return true;
  }

  const isSearchSite = SEARCH_SUBDOMAINS.has(subdomain);
  const textOf = (name: string) => parsed.searchParams.get(name)?.trim();

  if (subdomain === 'calendar' || (isSearchSite && CALENDAR_PATH.test(path))) {
    return textOf('action')?.toUpperCase() === 'TEMPLATE' || EVENT_PARAMS.some((name) => !!textOf(name));
  }

  if (!isSearchSite) {
    return false;
  }

  return (
    PLACE_PATH.test(path) ||
    SEARCH_PARAMS.some((name) => {
      const text = textOf(name);

      // On `/url` an address in `q` is where the link goes (Docs, Calendar), not a search.
      return !!text && !(path === '/url' && WEB_ADDRESS.test(text));
    })
  );
}
