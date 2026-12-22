import { Injectable } from '@nestjs/common';

import { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';

import { matchPlace, type PhotonMatch, type PhotonProperties } from '../util/photonMatching';

import type { GeocodeBounds, GeocodeProvider, GeocodeProviderResult } from './GeocodeProvider';

const REQUEST_TIMEOUT_MS = 10_000;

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

/** Countries that write "12 High Street" rather than "Hauptstraße 12". */
const NUMBER_FIRST = new Set(['US', 'CA', 'GB', 'IE', 'AU', 'NZ', 'ZA', 'IN', 'FR', 'LU', 'MC']);

interface PhotonFeature {
  properties?: PhotonProperties;
  geometry?: { coordinates?: number[] };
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
 * with one region answers "nothing here" for the rest of the world, which
 * GeocodeService records as a permanent ZERO_RESULTS: load the planet database
 * unless every place the appliance will see is inside the region.
 */
@Injectable()
export class PhotonGeocodeProvider implements GeocodeProvider {
  private readonly baseUrl = (config.geocoding.photonBaseUrl ?? '').replace(/\/+$/, '');

  constructor(private readonly logger: LoggerService) {
    this.logger.setContext(PhotonGeocodeProvider.name);
  }

  async geocode(address: string): Promise<GeocodeProviderResult> {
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
      const id = match && osmId(match.place.properties);
      const english = id ? found.places.find((place) => osmId(place.properties) === id) : undefined;
      best = match && { ...match, place: english ?? match.place };
    }

    if (!best) {
      return { status: 'ZERO_RESULTS' };
    }

    const { place, match } = best;

    return {
      status: 'OK',
      lat: place.lat,
      lng: place.lng,
      normalizedAddress: formatAddress(place.properties, { withName: true }),
      placeId: osmId(place.properties),
      locationType: match.locationType,
      partialMatch: match.partial,
      components: { address_components: toAddressComponents(place.properties) },
      bounds: toBounds(place.properties.extent),
    };
  }

  async reverseGeocode(lat: number, lng: number): Promise<GeocodeProviderResult> {
    const found = await this.request('/reverse', {
      lat: String(lat),
      lon: String(lng),
      radius: String(REVERSE_RADIUS_KM),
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

    const isAtAddress =
      distanceMeters(lat, lng, place) <= ADDRESS_RANGE_M ||
      isInside(lat, lng, toBounds(place.properties.extent));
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

  /** The first hit at the exact address, else the first that answers the query at all. */
  private static best(
    address: string,
    places: PhotonPlace[],
  ): { place: PhotonPlace; match: PhotonMatch } | null {
    const matches = places.flatMap((place) => {
      const match = matchPlace(address, place.properties);

      return match ? [{ place, match }] : [];
    });

    return matches.find(({ match }) => match.locationType === 'ROOFTOP') ?? matches[0] ?? null;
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

    if (!this.baseUrl) {
      return fail('GEOCODING_PHOTON_BASE_URL is not set');
    }

    const response = await fetch(`${this.baseUrl}${path}?${new URLSearchParams(query).toString()}`, {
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

    return { ok: true, places: (features as PhotonFeature[]).flatMap(toPlace) };
  }
}

function toPlace(feature: PhotonFeature): PhotonPlace[] {
  const [lng, lat] = feature.geometry?.coordinates ?? [];

  return feature.properties && Number.isFinite(lat) && Number.isFinite(lng)
    ? [{ properties: feature.properties, lat, lng }]
    : [];
}

/** OpenStreetMap numbers nodes, ways and relations separately, so the type is part of the id. */
function osmId({ osm_type, osm_id }: PhotonProperties): string | undefined {
  return osm_type && osm_id ? `osm:${osm_type}:${osm_id}` : undefined;
}

/** Photon's extent is [west, north, east, south]. */
function toBounds(extent: number[] | undefined): GeocodeBounds | undefined {
  if (extent?.length !== 4 || !extent.every(Number.isFinite)) {
    return undefined;
  }

  const [west, north, east, south] = extent;

  return north > south && east > west ? { north, south, east, west } : undefined;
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
