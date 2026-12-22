/**
 * Decides whether a Photon search hit is really an answer to the query.
 *
 * Google says ZERO_RESULTS when it does not know an address. Photon does not: it
 * is a search engine with typo tolerance and no score in its response, so it
 * returns its nearest guess. On a real server "San Francisco, CA" came back as a
 * restaurant called San Marco and "Mom's house" as one called Sakura House.
 * GeocodeService stores answers for good, so an unchecked guess would become a
 * permanent wrong place. When in doubt these rules prefer no answer.
 */

/** The parts of a Photon feature's `properties` this appliance reads. */
export interface PhotonProperties {
  osm_type?: string;
  osm_id?: number;
  /** house | street | locality | district | city | county | state | country | other */
  type?: string;
  name?: string;
  housenumber?: string;
  street?: string;
  locality?: string;
  district?: string;
  city?: string;
  county?: string;
  state?: string;
  postcode?: string;
  country?: string;
  countrycode?: string;
  /** [west, north, east, south] */
  extent?: number[];
}

export interface PhotonMatch {
  /** Google's location_type vocabulary, which GeocodeService turns into a confidence. */
  locationType: 'ROOFTOP' | 'GEOMETRIC_CENTER' | 'APPROXIMATE';
  /** False when every part of the query was found in the result. */
  partial: boolean;
}

/** Share of the query's words the result has to account for. */
const MIN_COVERAGE = 0.6;

const AREA_TYPES = new Set(['locality', 'district', 'city', 'county', 'state', 'country']);

const US_STATES: Readonly<Record<string, string>> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
  CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky',
  LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
  MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
  NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota',
  OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island',
  SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
  VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
}; // prettier-ignore

/** Applied to both sides, so either spelling matches the other. */
const ALIASES: Readonly<Record<string, string>> = {
  st: 'street', str: 'street', ave: 'avenue', av: 'avenue', blvd: 'boulevard', rd: 'road',
  dr: 'drive', ln: 'lane', ct: 'court', pl: 'place', hwy: 'highway', pkwy: 'parkway', sq: 'square',
  ter: 'terrace', cir: 'circle', n: 'north', s: 'south', e: 'east', w: 'west', usa: 'us', uk: 'gb',
  mt: 'mount', ft: 'fort',
  // "St" is also Saint, so all three spellings fold together.
  saint: 'street',
}; // prettier-ignore

/** Words too common in names to show that two names are the same one. */
const GENERIC = new Set(
  (
    'street avenue boulevard road drive lane court place highway parkway square terrace circle north ' +
    'south east west rue route chemin allee impasse strasse weg platz via viale piazza corso calle ' +
    'avenida plaza paseo rua the of at and de du des la le les di da do del der die das den'
  ).split(' '),
);

/** Apartment, suite and floor designators, which no OpenStreetMap address carries. */
const UNIT = /(?:\b(?:apt|apartment|suite|ste|unit|room|rm|floor|fl)\b\.?\s*#?\s*|#\s*)[\p{L}\p{N}-]+/giu;

/** A US state code in address position: ", CA", ", CA 94110" or ", CA, USA". */
const US_STATE_CODE = /,\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*(?=,|$)/;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

export function tokenize(text: string | undefined): string[] {
  return (
    (text ?? '')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/ß/g, 'ss')
      // "Mom's" is one word; every other mark separates.
      .replace(/['’]s\b/gu, '')
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .map((token) => (Object.hasOwn(ALIASES, token) ? ALIASES[token] : token))
  );
}

/** Scripts written without spaces arrive as one long token, so they match by containment. */
function contains(tokens: readonly string[], wanted: string): boolean {
  return tokens.some(
    (token) => token === wanted || (CJK.test(wanted) && (token.includes(wanted) || wanted.includes(token))),
  );
}

/** Whether `text` is named in the query, judged on its distinctive words. */
function names(query: readonly string[], text: string | undefined): boolean {
  const all = tokenize(text);
  const distinctive = all.filter((token) => !GENERIC.has(token));
  const wanted = distinctive.length > 0 ? distinctive : all;

  return wanted.length > 0 && wanted.every((token) => contains(query, token));
}

/** Whether a US state code in the query rules this result out. */
function contradictsState(rawQuery: string, query: readonly string[], place: PhotonProperties): boolean {
  const code = US_STATE_CODE.exec(rawQuery)?.[1];
  if (!code || !Object.hasOwn(US_STATES, code)) {
    return false;
  }

  const country = place.countrycode?.toUpperCase();
  if (country === 'US') {
    const state = place.state ?? (place.type === 'state' ? place.name : undefined);

    return state !== undefined && state !== US_STATES[code];
  }

  // "CA" is also Canada, and "MI" is also Milan: fine when the query says so.
  return country !== code && !names(query, place.country) && !names(query, place.countrycode);
}

/** Judge one hit. Null means it does not answer the query. */
export function matchPlace(rawQuery: string, place: PhotonProperties): PhotonMatch | null {
  const query = tokenize(rawQuery.replace(UNIT, ' '));
  if (query.length === 0 || contradictsState(rawQuery, query, place)) {
    return null;
  }

  const isArea = AREA_TYPES.has(place.type ?? '');
  const street = place.type === 'street' ? place.name : place.street;
  const nameMatches = names(query, place.name);
  const streetMatches = !isArea && names(query, street);
  if (!nameMatches && !streetMatches) {
    return null;
  }

  const stateCode = Object.keys(US_STATES).find((code) => US_STATES[code] === place.state);
  const near = [place.locality, place.district, place.city, place.county, place.postcode].flatMap(tokenize);
  const wide = [
    ...[place.state, place.country, place.countrycode].flatMap(tokenize),
    ...(place.countrycode?.toUpperCase() === 'US' && stateCode ? [stateCode.toLowerCase()] : []),
  ];
  const known = [...[place.name, place.street, place.housenumber].flatMap(tokenize), ...near, ...wide];

  const missing = query.filter((token) => !contains(known, token));
  if (1 - missing.length / query.length < MIN_COVERAGE) {
    return null;
  }

  const partial = missing.length > 0;
  if (isArea) {
    return { locationType: 'APPROXIMATE', partial };
  }

  // Does the query say where this is? The words that matched the venue or street
  // do not count, or a station called Luxembourg would locate itself.
  const locatesBeyond = (matched: string | undefined) => {
    const own = tokenize(matched);
    const rest = query.filter((token) => !own.includes(token));

    return near.some((token) => !GENERIC.has(token) && contains(rest, token));
  };

  const isLocated = (streetMatches && locatesBeyond(street)) || (nameMatches && locatesBeyond(place.name));
  if (!isLocated) {
    // "15 Main St, Boston" must not settle for a Main St in some other town.
    if (missing.some((token) => /\p{L}/u.test(token))) {
      return null;
    }

    // A bare name could be any of many places, so it only counts as a rough fix.
    return { locationType: 'APPROXIMATE', partial: true };
  }

  const numberMatches =
    streetMatches && tokenize(place.housenumber).some((token) => /\d/.test(token) && query.includes(token));

  return { locationType: numberMatches ? 'ROOFTOP' : 'GEOMETRIC_CENTER', partial };
}
