import { OutboundPolicyStore } from '@ci/common/outbound';
import config from '@ci/configuration';

import type { GeocodeProviderResult } from '../GeocodeProvider';
import { PhotonGeocodeProvider } from '../PhotonGeocodeProvider';

const feature = (properties: object, lng: number, lat: number) => ({
  type: 'Feature',
  properties,
  geometry: { type: 'Point', coordinates: [lng, lat] },
});

// Both recorded from Photon 1.3.0 with the Luxembourg database.
const STATION = feature(
  {
    osm_type: 'N', osm_id: 3964570119, osm_key: 'railway', osm_value: 'station', type: 'house',
    housenumber: '13', name: 'Luxembourg', street: 'Place de la Gare', locality: 'Gare', district: 'Gare',
    city: 'Luxembourg', county: 'Canton Luxembourg', country: 'Luxembourg', postcode: '1616', countrycode: 'LU',
  }, // prettier-ignore
  6.1342493,
  49.5999681,
);
const ESCH = feature(
  {
    osm_type: 'R', osm_id: 407419, osm_key: 'place', osm_value: 'town', type: 'city', name: 'Esch-sur-Alzette', county: 'Canton Esch-sur-Alzette',
    country: 'Luxembourg', countrycode: 'LU', extent: [5.9432146, 49.5186183, 6.0051419, 49.4609063],
  }, // prettier-ignore
  5.9850306,
  49.4959628,
);

const fetchMock = jest.fn();
const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const provider = () => new PhotonGeocodeProvider(logger as any);

function answer(...features: object[]) {
  fetchMock.mockResolvedValueOnce(Response.json({ type: 'FeatureCollection', features }));
}

function requestedUrl(call = 0): URL {
  return new URL(fetchMock.mock.calls[call][0] as string);
}

function component(result: GeocodeProviderResult, type: string): string | undefined {
  const list = result.components?.address_components as Array<{ long_name: string; types: string[] }>;

  return list.find(({ types }) => types.includes(type))?.long_name;
}

describe('PhotonGeocodeProvider', () => {
  const realFetch = global.fetch;
  const realBaseUrl = config.geocoding.photonBaseUrl;
  const coverage = config.geocoding.photonCoverage;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock.mockReset();
    global.fetch = fetchMock;
    config.geocoding.photonBaseUrl = 'http://photon.test:2322/';
    config.geocoding.photonCoverage = 'planet';
  });

  afterAll(() => {
    global.fetch = realFetch;
    config.geocoding.photonBaseUrl = realBaseUrl;
    config.geocoding.photonCoverage = coverage;
  });

  it('declines an out-of-extract guess even if the server ignores the radius', async () => {
    config.geocoding.photonCoverage = 'regional';
    answer(STATION);
    expect(await provider().reverseGeocode(49.603, 6.1342493)).toEqual({ status: 'ZERO_RESULTS' });
    expect(requestedUrl().searchParams.get('radius')).toBe('0.15');
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
  });

  it('rejects missing and impossible points without recording a miss', async () => {
    for (const bad of [{ properties: {} }, feature({ type: 'city', name: 'Luxembourg' }, 6, 102)]) {
      answer(bad);
      expect((await provider().geocode('Luxembourg')).status).toBe('UNKNOWN_ERROR');
    }
  });

  it('does not promote a street named for the requested town ahead of the town', async () => {
    const street = feature(
      { type: 'street', name: 'Rue de Clervaux', city: 'Luxembourg', countrycode: 'LU' },
      6.13,
      49.6,
    );
    const town = feature(
      {
        type: 'city',
        name: 'Clervaux',
        country: 'Luxembourg',
        countrycode: 'LU',
        osm_key: 'place',
        osm_value: 'town',
      },
      6.03,
      50.05,
    );
    for (const pair of [
      [street, town],
      [town, street],
    ]) {
      answer(...pair);
      expect((await provider().geocode('Clervaux, Luxembourg')).lng).toBe(6.03);
      answer(...pair);
      expect((await provider().geocode('Rue de Clervaux, Luxembourg')).lng).toBe(6.13);
    }
  });

  it('prefers the named street to a building with a matching locality', async () => {
    const street = feature(
      {
        type: 'street',
        name: 'Place de la Gare',
        city: 'Luxembourg',
        countrycode: 'LU',
        osm_key: 'highway',
        osm_value: 'residential',
      },
      6.13,
      49.6,
    );
    answer(STATION, feature({ ...STATION.properties, name: 'Gare de Luxembourg' }, 6.134, 49.599), street);
    const result = await provider().geocode('Place de la Gare, Luxembourg');
    expect(result.lng).toBe(6.13);
    expect(result.normalizedAddress).not.toContain('13');
  });

  it('prioritizes exact streets independent of result order, qualifying partial hits', async () => {
    const house = (street: string, lng: number) =>
      feature(
        {
          osm_key: 'building',
          osm_value: 'yes',
          type: 'house',
          street,
          housenumber: '12',
          postcode: '01608',
          city: 'Worcester',
          country: 'United States',
          countrycode: 'US',
          state: 'Massachusetts',
        },
        lng,
        42.26,
      );
    const wrong = house('Main Street', -71.8),
      right = house('Old Main Street', -71.81);
    const query = '12 Old Main St, Worcester, MA 01608';
    for (const pair of [
      [wrong, right],
      [right, wrong],
    ]) {
      answer(...pair);
      expect((await provider().geocode(query)).lng).toBe(-71.81);
    }

    answer(wrong);
    expect(await provider().geocode(query)).toMatchObject({
      partialMatch: true,
      locationType: 'APPROXIMATE',
    });
  });

  it.each(['newark, de', 'Newark, DE'])('respects state in %s', async (query) => {
    const city = (state: string, lon: number) =>
      feature(
        {
          type: 'city',
          osm_key: 'place',
          osm_value: 'city',
          name: 'Newark',
          state,
          country: 'United States',
          countrycode: 'US',
        },
        lon,
        39.7,
      );
    answer(city('New Jersey', -74.17), city('Delaware', -75.75));
    expect((await provider().geocode(query)).lng).toBe(-75.75);
  });

  it('checks outbound policy again before falling back to a local language', async () => {
    fetchMock.mockImplementationOnce(async () => {
      OutboundPolicyStore.applyLocal({
        key: 'place_lookups',
        enabled: false,
        updatedAt: null,
        updatedBy: null,
      });

      return Response.json({
        features: [
          feature(
            { type: 'city', osm_key: 'place', osm_value: 'city', name: 'Munich', countrycode: 'DE' },
            11.57,
            48.13,
          ),
        ],
      });
    });
    try {
      expect((await provider().geocode('München')).status).toBe('OUTBOUND_DISABLED');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      OutboundPolicyStore.applyLocal({
        key: 'place_lookups',
        enabled: true,
        updatedAt: null,
        updatedBy: null,
      });
    }
  });
  describe('geocode', () => {
    it('maps a city onto the shape Google answers in', async () => {
      answer(ESCH);

      const result = await provider().geocode('Esch-sur-Alzette');

      expect(result).toMatchObject({
        status: 'OK',
        lat: 49.4959628,
        lng: 5.9850306,
        normalizedAddress: 'Esch-sur-Alzette, Luxembourg',
        placeId: 'osm:R:407419',
        locationType: 'APPROXIMATE',
        partialMatch: false,
        bounds: { west: 5.9432146, north: 49.5186183, east: 6.0051419, south: 49.4609063 },
      });
      expect(component(result, 'locality')).toBe('Esch-sur-Alzette');
      expect(component(result, 'country')).toBe('Luxembourg');
      expect(requestedUrl().pathname).toBe('/api');
      expect(requestedUrl().searchParams.get('q')).toBe('Esch-sur-Alzette');
    });

    it('prefers the exact address over an earlier, vaguer hit', async () => {
      const street = feature(
        {
          osm_type: 'W',
          osm_id: 1,
          type: 'street',
          name: 'Place de la Gare',
          city: 'Luxembourg',
          countrycode: 'LU',
        },
        6.1,
        49.5,
      );
      answer(street, STATION);

      const result = await provider().geocode('13 Place de la Gare, Luxembourg');

      expect(result).toMatchObject({ locationType: 'ROOFTOP', placeId: 'osm:N:3964570119' });
    });

    it('answers a query in the local language with English names', async () => {
      const munich = {
        osm_type: 'R',
        osm_id: 62428,
        osm_key: 'place',
        osm_value: 'city',
        type: 'city',
        countrycode: 'DE',
      };
      answer(feature({ ...munich, name: 'Munich', country: 'Germany' }, 11.57, 48.13));
      answer(feature({ ...munich, name: 'München', country: 'Deutschland' }, 11.57, 48.13));

      const result = await provider().geocode('München');

      expect(result).toMatchObject({ status: 'OK', normalizedAddress: 'Munich, Germany' });
      expect(requestedUrl(1).searchParams.get('lang')).toBe('default');
    });

    it('fetches the English names when only the local search found the place', async () => {
      const cafe = { osm_type: 'N', osm_id: 7, type: 'house', name: 'Café Glück', countrycode: 'DE' };
      const query = 'Café Glück, München';
      answer(STATION);
      answer(feature({ ...cafe, city: 'München', country: 'Deutschland' }, 11.57, 48.13));
      answer(feature({ ...cafe, city: 'Munich', country: 'Germany' }, 11.57, 48.13));

      expect(component(await provider().geocode(query), 'locality')).toBe('Munich');

      // Without them, no name that would file it under a second Germany.
      answer(STATION);
      answer(feature({ ...cafe, city: 'München', country: 'Deutschland' }, 11.57, 48.13));
      answer();
      const result = await provider().geocode(query);

      expect(result).toMatchObject({ status: 'OK', placeId: 'osm:N:7' });
      expect(result.components).toEqual({ address_components: [] });
    });

    it('answers with the street when only a neighbour is known', async () => {
      answer(STATION);

      const result = await provider().geocode('99 Place de la Gare, Luxembourg');

      expect(result).toMatchObject({
        locationType: 'APPROXIMATE',
        normalizedAddress: 'Place de la Gare, Luxembourg',
      });
      expect(result.placeId).toBeUndefined();
      expect(component(result, 'street_number')).toBeUndefined();
    });

    it('settles a text too long to be an address without asking', async () => {
      expect((await provider().geocode('a '.repeat(400))).status).toBe('INVALID_REQUEST');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reports ZERO_RESULTS rather than a guess that does not fit', async () => {
      answer(STATION);
      answer(STATION);

      expect(await provider().geocode("Mom's house")).toEqual({ status: 'ZERO_RESULTS' });
    });

    it('does not take a town for a better hit of the same name', async () => {
      const town = {
        osm_type: 'R',
        osm_id: 1,
        osm_key: 'place',
        osm_value: 'town',
        type: 'city',
        name: 'Moma',
      };
      const museum = { osm_type: 'W', osm_id: 2, type: 'house', name: 'MoMA', city: 'New York' };
      const hits = [feature(museum, -73.98, 40.76), feature(town, 39.2, -16.7)];
      answer(...hits);
      answer(...hits);

      expect(await provider().geocode('MoMA')).toEqual({ status: 'ZERO_RESULTS' });
    });

    describe('when a region and a city share a name', () => {
      const brazil = { osm_key: 'place', name: 'São Paulo', country: 'Brazil', countrycode: 'BR' };
      const state = feature({ ...brazil, type: 'state', osm_value: 'state' }, -48.7, -21.9);
      const city = { ...brazil, type: 'city', osm_value: 'city', state: 'São Paulo' };

      it.each(['São Paulo, Brazil', 'São Paulo'])(
        'answers "%s" with the city inside the region',
        async (query) => {
          answer(state, feature(city, -46.63, -23.55));

          expect(await provider().geocode(query)).toMatchObject({ status: 'OK', lat: -23.55, lng: -46.63 });
        },
      );

      it('keeps the region when the city is somewhere else', async () => {
        answer(state, feature({ ...city, state: 'Bahia' }, -40, -12));

        expect(await provider().geocode('São Paulo, Brazil')).toMatchObject({ status: 'OK', lat: -21.9 });
      });
    });

    it('stays retryable when the second look fails', async () => {
      answer(STATION);
      fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));

      expect((await provider().geocode('München')).status).toBe('UNKNOWN_ERROR');
    });
  });

  describe('reverseGeocode', () => {
    it('gives the address of a point beside it, without the venue name', async () => {
      answer(STATION);

      const result = await provider().reverseGeocode(49.6, 6.1342);

      expect(result).toMatchObject({
        status: 'OK',
        lat: 49.6,
        lng: 6.1342,
        normalizedAddress: '13 Place de la Gare, Luxembourg, 1616, Luxembourg',
        placeId: 'osm:N:3964570119',
      });
      expect(component(result, 'neighborhood')).toBe('Gare');
      expect(requestedUrl().searchParams.get('lon')).toBe('6.1342');
    });

    it('gives only the town when the nearest address is far away', async () => {
      answer(STATION);

      const result = await provider().reverseGeocode(49.61, 6.1342);

      expect(result).toMatchObject({ status: 'OK', normalizedAddress: 'Luxembourg' });
      expect(result.placeId).toBeUndefined();
      expect(component(result, 'route')).toBeUndefined();
      expect(component(result, 'locality')).toBe('Luxembourg');
    });

    it.each([
      ['a park the point is in', { osm_key: 'leisure', type: 'other', name: 'Park' }, 'osm:W:9'],
      [
        'a road whose outline holds the point',
        { osm_key: 'highway', type: 'street', name: 'Road' },
        undefined,
      ],
      [
        'a river whose outline holds the point',
        { osm_key: 'waterway', type: 'other', name: 'River' },
        undefined,
      ],
    ])('judges %s', async (_what, properties, placeId) => {
      const extent = [6, 50, 7, 49];
      answer(feature({ osm_type: 'W', osm_id: 9, city: 'Town', extent, ...properties }, 6.5, 49.5));

      expect((await provider().reverseGeocode(49.6, 6.5)).placeId).toBe(placeId);
    });

    it('reports ZERO_RESULTS where there is nothing', async () => {
      answer();

      expect(await provider().reverseGeocode(0, 0)).toEqual({ status: 'ZERO_RESULTS' });
    });
  });

  // GeocodeService caches everything but UNKNOWN_ERROR and OVER_QUERY_LIMIT for good.
  describe('when the server cannot answer', () => {
    it.each<[string, () => Response]>([
      ['an error status', () => new Response('', { status: 503 })],
      ['a body that is not JSON', () => new Response('<html>')],
      ['another service on the port', () => Response.json({ hello: 'world' })],
      ['a null body', () => Response.json(null)],
    ])('stays retryable on %s', async (_what, response) => {
      fetchMock.mockImplementation(async () => response());

      expect((await provider().geocode('Luxembourg')).status).toBe('UNKNOWN_ERROR');
      expect((await provider().reverseGeocode(49.6, 6.1)).status).toBe('UNKNOWN_ERROR');
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('Luxembourg');
    });

    it('stays retryable, and asks nobody, without a server address', async () => {
      config.geocoding.photonBaseUrl = '';

      expect((await provider().geocode('Luxembourg')).status).toBe('UNKNOWN_ERROR');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
