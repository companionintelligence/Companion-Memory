import { Injectable } from '@nestjs/common';

import { LoggerService } from '@ci/common/logging';
import { isOutboundEnabled } from '@ci/common/outbound';
import config from '@ci/configuration';

import {
  AREA_TYPES,
  matchPlace,
  tokenize,
  type PhotonMatch,
  type PhotonProperties,
} from '../util/photonMatching';

import type { GeocodeBounds, GeocodeProvider, GeocodeProviderResult } from './GeocodeProvider';

const REQUEST_TIMEOUT_MS = 10_000;

/** Longer text is prose, not an address, and Photon refuses very long requests. */
const MAX_QUERY_LENGTH = 500;

/** Search hits to judge. The right one is not always first. */
const SEARCH_LIMIT = 10;

/** Matches the English names the other providers return, so places keep one hierarchy. */
const LANGUAGE = 'en';

/** How far from a point to look for anything at all (Photon's own default is 1 km). */
const REVERSE_RADIUS_KM = 10;

/**
 * Beyond this a nearby address says which town the point is in, but not which
 * address it is at.
 */
const ADDRESS_RANGE_M = 150;

/** What fills its outline. A road's or a river's holds land that is nowhere near it. */
const FILLED_KEYS = new Set([
  'amenity',
  'building',
  'landuse',
  'leisure',
  'office',
  'place',
  'shop',
  'tourism',
]);

/** Countries that write "12 High Street" rather than "Hauptstraße 12". */
const NUMBER_FIRST = new Set(['US', 'CA', 'GB', 'IE', 'AU', 'NZ', 'ZA', 'IN', 'FR', 'LU', 'MC']);

interface PhotonFeature {
  properties?: PhotonProperties;
  geometry?: { type?: string; coordinates?: number[] };
}

interface PhotonPlace {
  properties: PhotonProperties;
  lat: number;
  lng: number;
}

type PhotonResponse = { ok: true; places: PhotonPlace[] } | { ok: false; error: GeocodeProviderResult };

/**
 * Geocodes through a Photon server that we run (https://github.com/komoot/photon,
 * set up from infrastructure/photon), so addresses and coordinates stay on our own
 * machines and no lookup is billed. Data is © OpenStreetMap contributors (ODbL).
 *
 * Two differences from Google shape this class. Photon always offers its nearest
 * guess, so forward hits are checked by {@link matchPlace}. And a server loaded
 * with one region answers "nothing here" for the rest of the world, and the nearest
 * town inside for a point just across its border. Regional mode limits reverse
 * searches to the immediate surroundings. Use a planet database for travel.
 */
@Injectable()
export class PhotonGeocodeProvider implements GeocodeProvider {
  private readonly baseUrl = (config.geocoding.photonBaseUrl ?? '').replace(/\/+$/, '');

  constructor(private readonly logger: LoggerService) {
    this.logger.setContext(PhotonGeocodeProvider.name);
  }

  async geocode(address: string): Promise<GeocodeProviderResult> {
    if (address.length > MAX_QUERY_LENGTH) {
      return { status: 'INVALID_REQUEST', errorMessage: 'Query is too long' };
    }

    const found = await this.search(address, LANGUAGE);
    if (!found.ok) {
      return found.error;
    }

    let best = PhotonGeocodeProvider.best(address, found.places);

    if (!best && found.places.length > 0) {
      // "München" does not match "Munich". Judge the hits by their local names,
      // then answer with the English ones.
      const local = await this.search(address, 'default');
      if (!local.ok) {
        return local.error;
      }

      const match = PhotonGeocodeProvider.best(address, local.places);
      if (match) {
        const english = await this.inEnglish(match.place, found.places);
        if (!english.ok) {
          return english.error;
        }

        best = { ...match, place: english.places[0] };
      }
    }

    if (!best && /\s+city(?:,|$)/i.test(address)) {
      // "Luxembourg City" can rank ten businesses ahead of the city. Only
      // accept a city bearing the full remaining name, never a business.
      const hint = /^([^,]+?)\s+city(,.*)?$/i.exec(address);
      if (hint) {
        const cities = await this.search(hint[1] + (hint[2] ?? ''), LANGUAGE);
        if (!cities.ok) {
          return cities.error;
        }

        best = PhotonGeocodeProvider.best(
          address,
          cities.places.filter(
            ({ properties }) =>
              properties.type === 'city' && properties.name?.toLowerCase() === hint[1].trim().toLowerCase(),
          ),
        );
      }
    }

    if (!best) {
      return { status: 'ZERO_RESULTS' };
    }

    const { place, match } = best;
    const properties = match.streetOnly ? streetOf(place.properties) : place.properties;

    return {
      status: 'OK',
      lat: place.lat,
      lng: place.lng,
      normalizedAddress: formatAddress(properties, { withName: true }),
      placeId: osmId(properties),
      locationType: match.partial ? 'APPROXIMATE' : match.locationType,
      partialMatch: match.partial,
      components: { address_components: toAddressComponents(properties) },
      bounds: toBounds(properties.extent),
    };
  }

  async reverseGeocode(lat: number, lng: number): Promise<GeocodeProviderResult> {
    if (!validPoint(lat, lng)) {
      return { status: 'INVALID_REQUEST' };
    }

    const regional = config.geocoding.photonCoverage !== 'planet';
    const found = await this.request('/reverse', {
      lat: String(lat),
      lon: String(lng),
      radius: String(regional ? ADDRESS_RANGE_M / 1000 : REVERSE_RADIUS_KM),
      limit: '1',
      lang: LANGUAGE,
    });
    if (!found.ok) {
      return found.error;
    }

    const place = found.places[0];
    if (!place) {
      return { status: 'ZERO_RESULTS' };
    }

    const distance = distanceMeters(lat, lng, place);
    // Do not infer a town across the edge of a regional extract. Enforce
    // this locally too, even if the upstream ignores the requested radius.
    if (regional && distance > ADDRESS_RANGE_M) {
      return { status: 'ZERO_RESULTS' };
    }

    const isAtAddress =
      distance <= ADDRESS_RANGE_M ||
      (isFilled(place.properties) && isInside(lat, lng, toBounds(place.properties.extent)));
    const properties = isAtAddress ? place.properties : areaOnly(place.properties);
    const normalizedAddress = formatAddress(properties, { withName: false });
    if (!normalizedAddress) {
      return { status: 'ZERO_RESULTS' };
    }

    return {
      status: 'OK',
      lat,
      lng,
      normalizedAddress,
      // The id and outline of something down the road are not this point's.
      placeId: isAtAddress ? osmId(properties) : undefined,
      locationType: isAtAddress ? 'GEOMETRIC_CENTER' : 'APPROXIMATE',
      partialMatch: false,
      components: { address_components: toAddressComponents(properties) },
      bounds: isAtAddress ? toBounds(properties.extent) : undefined,
    };
  }

  private search(address: string, lang: string): Promise<PhotonResponse> {
    return this.request('/api', { q: address, limit: String(SEARCH_LIMIT), lang });
  }

  /**
   * The same place under its English names. PlaceService files towns and countries
   * by name, so "Deutschland" would become a second Germany.
   */
  private async inEnglish(place: PhotonPlace, candidates: PhotonPlace[]): Promise<PhotonResponse> {
    const id = osmId(place.properties);
    const find = (places: PhotonPlace[]) => places.find(({ properties }) => osmId(properties) === id);
    if (!id) {
      return { ok: true, places: [withoutRegions(place)] };
    }

    const known = find(candidates);
    if (known) {
      return { ok: true, places: [known] };
    }

    const nearby = await this.request('/reverse', {
      lat: String(place.lat),
      lon: String(place.lng),
      radius: '0.1',
      limit: '50',
      lang: LANGUAGE,
    });

    return nearby.ok ? { ok: true, places: [find(nearby.places) ?? withoutRegions(place)] } : nearby;
  }

  /** The first hit at the exact address, else the first firm one, else the first of any kind. */
  private static best(
    address: string,
    places: PhotonPlace[],
  ): { place: PhotonPlace; match: PhotonMatch } | null {
    const matches = places.flatMap((place, rank) => {
      const match = matchPlace(address, place.properties);

      // The best hit for "MoMA" is the museum, so the town of Moma is not what was meant.
      return match && (rank === 0 || !match.bareName) ? [{ place, match }] : [];
    });

    const exact = matches.filter(({ match }) => !match.partial);
    // Prefer a literal area or street over a loose hit. A station on a street
    // can contain the same words, as can a street named for another town.
    const leadingName = tokenize(address.split(',')[0]).join(' ');
    const best =
      exact.find(({ match }) => match.locationType === 'ROOFTOP') ??
      exact.find(
        ({ place }) =>
          (place.properties.type === 'street' || AREA_TYPES.has(place.properties.type ?? '')) &&
          leadingName.length > 0 &&
          tokenize(place.properties.name).join(' ') === leadingName,
      ) ??
      exact.find(
        ({ match, place }) =>
          match.locationType === 'GEOMETRIC_CENTER' || AREA_TYPES.has(place.properties.type ?? ''),
      ) ??
      matches.find(
        ({ match, place }) =>
          match.locationType === 'GEOMETRIC_CENTER' || AREA_TYPES.has(place.properties.type ?? ''),
      ) ??
      matches[0] ??
      null;

    return best && (PhotonGeocodeProvider.cityNamedLike(best.place, address, places) ?? best);
  }

  /**
   * "São Paulo, Brazil" fits both the city and the state around it, whose middle is
   * 250 km away. People mean the city, as they do with New York.
   */
  private static cityNamedLike(
    { properties: area }: PhotonPlace,
    address: string,
    places: PhotonPlace[],
  ): { place: PhotonPlace; match: PhotonMatch } | null {
    if (area.type !== 'state' && area.type !== 'county') {
      return null;
    }

    const level = area.type;
    const place = places.find(
      ({ properties }) =>
        properties.type === 'city' &&
        properties.name === area.name &&
        properties[level] === area.name &&
        properties.countrycode === area.countrycode,
    );
    const match = place && matchPlace(address, place.properties);

    return match ? { place, match } : null;
  }

  /**
   * Everything short of a well-formed answer is UNKNOWN_ERROR, which is retried
   * and never cached: a stopped server must not read as "no such address".
   * Throws only on transport failure, as the provider contract allows. Neither
   * the address nor the coordinates are logged.
   */
  private async request(path: string, query: Record<string, string>): Promise<PhotonResponse> {
    const fail = (errorMessage: string): PhotonResponse => {
      this.logger.warn('Photon geocode request failed', { path, error: errorMessage });

      return { ok: false, error: { status: 'UNKNOWN_ERROR', errorMessage } };
    };

    if (!isOutboundEnabled('place_lookups')) {
      return { ok: false, error: { status: 'OUTBOUND_DISABLED' } };
    }

    if (!/^https?:\/\//i.test(this.baseUrl) || !URL.canParse(this.baseUrl)) {
      return fail('Invalid Photon endpoint');
    }

    const endpoint = new URL(this.baseUrl);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      return fail('Invalid Photon endpoint');
    }

    const response = await fetch(`${this.baseUrl}${path}?${new URLSearchParams(query).toString()}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'User-Agent': 'CI-Server/1.0' },
    });
    if (!response.ok) {
      return fail(`HTTP ${response.status}`);
    }

    let features: unknown;
    try {
      features = ((await response.json()) as { features?: unknown } | null)?.features;
    } catch {
      return fail('Unparseable response body');
    }

    if (!Array.isArray(features)) {
      return fail('Response had no features array');
    }

    const places = (features as PhotonFeature[]).flatMap(toPlace);
    // A short list can lose its best hit and silently promote the runner-up.
    if (places.length !== features.length) {
      return fail('Malformed feature');
    }

    return { ok: true, places };
  }
}

function validPoint(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function toPlace(feature: PhotonFeature): PhotonPlace[] {
  if (feature?.geometry?.type !== 'Point' || !Array.isArray(feature.geometry.coordinates)) {
    return [];
  }

  const [lng, lat] = feature.geometry.coordinates;
  const { properties } = feature;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties) || !validPoint(lat, lng)) {
    return [];
  }

  const fields = [
    properties.name,
    properties.street,
    properties.city,
    properties.locality,
    properties.district,
    properties.county,
    properties.state,
    properties.country,
    properties.housenumber,
    properties.postcode,
    properties.type,
    properties.countrycode,
    properties.osm_key,
    properties.osm_type,
    properties.osm_value,
  ];
  if (
    fields.some((value) => value != null && typeof value !== 'string') ||
    !fields.slice(0, 8).some((value) => value?.trim())
  ) {
    return [];
  }

  return [{ properties, lat, lng }];
}

/** OpenStreetMap numbers nodes, ways and relations separately, so the type is part of the id. */
function osmId({ osm_type, osm_id }: PhotonProperties): string | undefined {
  return osm_type && osm_id ? `osm:${osm_type}:${osm_id}` : undefined;
}

/** Photon's extent is [west, north, east, south]. */
function toBounds(extent: number[] | undefined): GeocodeBounds | undefined {
  if (!Array.isArray(extent) || extent.length !== 4 || !extent.every(Number.isFinite)) {
    return undefined;
  }

  const [west, north, east, south] = extent;

  return validPoint(north, east) && validPoint(south, west) && north > south && east > west
    ? { north, south, east, west }
    : undefined;
}

function isInside(lat: number, lng: number, box: GeocodeBounds | undefined): boolean {
  return box !== undefined && lat <= box.north && lat >= box.south && lng <= box.east && lng >= box.west;
}

function distanceMeters(lat: number, lng: number, to: PhotonPlace): number {
  const radians = Math.PI / 180;
  const h =
    Math.sin(((to.lat - lat) * radians) / 2) ** 2 +
    Math.cos(lat * radians) * Math.cos(to.lat * radians) * Math.sin(((to.lng - lng) * radians) / 2) ** 2;

  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A place's name belongs to one of its own address levels when it is an area or a street. */
function levels(place: PhotonProperties) {
  const own = (type: string) => (place.type === type ? place.name : undefined);

  return {
    street: own('street') ?? place.street,
    neighborhood: own('district') ?? own('locality') ?? place.district ?? place.locality,
    city: own('city') ?? place.city,
    county: own('county') ?? place.county,
    state: own('state') ?? place.state,
    country: own('country') ?? place.country,
  };
}

/** Drop what belongs to one building, keeping the street it stands on. */
function streetOf(place: PhotonProperties): PhotonProperties {
  const { street, locality, district, city, county, state, country, countrycode } = place;

  return { street, locality, district, city, county, state, country, countrycode };
}

/** Drop the names that would file this place under an untranslated town or country. */
function withoutRegions(place: PhotonPlace): PhotonPlace {
  const { country: _country, state: _state, county: _county, city: _city, ...properties } = place.properties;

  return { ...place, properties };
}

function isFilled({ type, osm_key }: PhotonProperties): boolean {
  return AREA_TYPES.has(type ?? '') || (type !== 'street' && FILLED_KEYS.has(osm_key ?? ''));
}

/** Keep only what is true of the whole neighbourhood around a place. */
function areaOnly(place: PhotonProperties): PhotonProperties {
  const { city, county, state, country } = levels(place);

  return { city, county, state, country, countrycode: place.countrycode };
}

/** Google's `address_components` shape, which PlaceService and the pipeline stages read. */
function toAddressComponents(place: PhotonProperties) {
  const { street, neighborhood, city, county, state, country } = levels(place);
  const parts: Array<[type: string, long: string | undefined, short?: string]> = [
    ['street_number', place.housenumber],
    ['route', street],
    ['neighborhood', neighborhood],
    ['locality', city],
    ['administrative_area_level_2', county],
    ['administrative_area_level_1', state],
    ['country', country, place.countrycode],
    ['postal_code', place.postcode],
  ];

  return parts.flatMap(([type, long, short]) =>
    long ? [{ long_name: long, short_name: short ?? long, types: [type] }] : [],
  );
}

/**
 * One-line address. `withName` puts a venue's name first, which is right for a
 * search the user typed and wrong for a GPS point: the nearest named thing is
 * often just a shop or a memorial the person was walking past.
 */
function formatAddress(place: PhotonProperties, { withName }: { withName: boolean }): string | undefined {
  const { street, neighborhood, city, county, state, country } = levels(place);
  const streetLine =
    street && place.housenumber
      ? NUMBER_FIRST.has(place.countrycode?.toUpperCase() ?? '')
        ? `${place.housenumber} ${street}`
        : `${street} ${place.housenumber}`
      : street;
  const lines = [
    withName || !streetLine ? place.name : undefined,
    streetLine,
    city ? undefined : neighborhood,
    city ?? county,
    [state, place.postcode].filter(Boolean).join(' '),
    country,
  ];

  // A city state would otherwise read "Luxembourg, Luxembourg".
  return (
    lines
      .filter(Boolean)
      .filter((line, index, all) => line !== all[index - 1])
      .join(', ') || undefined
  );
}
