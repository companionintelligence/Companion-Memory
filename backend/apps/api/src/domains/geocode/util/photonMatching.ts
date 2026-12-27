/**
 * Decides whether a Photon search hit is really an answer to the query.
 *
 * Google says ZERO_RESULTS when it does not know an address. Photon does not: it
 * is a search engine with typo tolerance and no score in its response, so it
 * returns its nearest guess. On a real server "San Francisco, CA" came back as a
 * restaurant called San Marco and "Mom's house" as one called Sakura House.
 * GeocodeService stores answers for good, so an unchecked guess would become a
 * permanent wrong place.
 *
 * So the hit must match on its name or street, and must account for every word of
 * the query. Real addresses OpenStreetMap spells differently are lost that way,
 * and that is the intended side to err on.
 */

/** The parts of a Photon feature's `properties` this appliance reads. */
export interface PhotonProperties {
  osm_type?: string;
  osm_id?: number;
  osm_key?: string;
  osm_value?: string;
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
  /**
   * The hit is some other building on the street that was asked for, so only its
   * street and town answer the query, not its name or number.
   */
  streetOnly: boolean;
  /** The query is a town's or region's name and nothing else, so only the best hit for it counts. */
  bareName?: true;
}

/**
 * Places large enough to be meant by their name alone. There are hamlets called
 * Home, Kitchen and Louvre, and shops and estates called nearly anything.
 */
const KNOWN_BY_NAME = new Set([
  'country',
  'state',
  'province',
  'region',
  'county',
  'city',
  'town',
  'municipality',
  'borough',
  'suburb',
]);

export const AREA_TYPES: ReadonlySet<string> = new Set([
  'locality',
  'district',
  'city',
  'county',
  'state',
  'country',
]);

/** Countries whose addresses use state codes. Photon gives only the full names. */
const STATE_CODES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  US: {
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
    CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia',
    HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky',
    LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
    MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
    NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota',
    OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island',
    SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
    VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  },
  CA: {
    AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick',
    NL: 'Newfoundland and Labrador', NS: 'Nova Scotia', NT: 'Northwest Territories', NU: 'Nunavut',
    ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec', SK: 'Saskatchewan', YT: 'Yukon',
  },
  AU: {
    ACT: 'Australian Capital Territory', NSW: 'New South Wales', NT: 'Northern Territory',
    QLD: 'Queensland', SA: 'South Australia', TAS: 'Tasmania', VIC: 'Victoria', WA: 'Western Australia',
  },
}; // prettier-ignore

/** Countries that are one town, where naming the country says where an address is. */
const CITY_STATES = new Set(['SG', 'MC', 'GI', 'VA']);

/** Applied to both sides, so either spelling matches the other. */
const ALIASES: Readonly<Record<string, string>> = {
  st: 'street', str: 'street', strasse: 'street', straat: 'street', ave: 'avenue', av: 'avenue',
  blvd: 'boulevard', bd: 'boulevard', rd: 'road', dr: 'drive', ln: 'lane', ct: 'court', pl: 'place',
  hwy: 'highway', pkwy: 'parkway', sq: 'square', ter: 'terrace', cir: 'circle', usa: 'us', uk: 'gb',
  mt: 'mount', ft: 'fort',
  n: 'north', s: 'south', e: 'east', w: 'west',
  ne: 'northeast', nw: 'northwest', se: 'southeast', sw: 'southwest',
  first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th',
  seventh: '7th', eighth: '8th', ninth: '9th', tenth: '10th',
  // "St" is also Saint, so all the spellings fold together.
  saint: 'street', sainte: 'street', ste: 'street',
}; // prettier-ignore

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));

/** Words that say nothing about which place is meant. */
const PARTICLES = words('the of at in and de du des la le les di da do del der die das den am im sur');
const DIRECTIONS = words('north south east west northeast northwest southeast southwest');
const STREET_TYPES = words(
  'street avenue boulevard road drive lane court place highway parkway square terrace circle way rue ' +
    'route chemin allee impasse quai weg platz via viale piazza corso calle avenida plaza paseo rua',
);
const isGeneric = (token: string) => PARTICLES.has(token) || DIRECTIONS.has(token) || STREET_TYPES.has(token);

/**
 * Apartment, suite and floor designators, which no OpenStreetMap address carries.
 * "Ste" is also Sainte and "FL" is also Florida, so what follows has to look like
 * a unit: "Ste 200" and "Fl 3", not "Rue Ste Catherine" or "FL 33139".
 */
const UNIT =
  /(?:\b(?:apt|apartment|suite|ste|unit|room|rm|floor)\b\.?\s*#?\s*|#\s*)(?:\p{L}?\d[\p{L}\d-]*|\p{L}\b)|\bfl\.?\s*\d{1,2}\b|\b\d+(?:st|nd|rd|th)\s+(?:floor|fl)\b/giu;

/** A US state code in address position: ", CA", ", CA 94110" or ", CA, USA". */
const US_CODE_AFTER_COMMA = /,\s*([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*(?=,|$)/g;
/** The same without the comma, "Springfield IL 62701": only safe to read when the hit is in the US. */
const US_CODE = /[,\s]([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*(?=,|$)/g;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
/** "City", "ward", "prefecture" and so on, which are often left off. */
const CJK_LEVEL = /(?:특별시|광역시|[都道府県市区町村郡省县縣區시도구군])$/u;
/** Block and house numbers, and level words left standing alone. */
const CJK_NUMBERING =
  /[一二三四五六七八九十\d]+(?:丁目|番地|番|号)?|[都道府県市区町村郡省县縣區시도구군\s]/gu;

export function tokenize(text: string | undefined): string[] {
  return (
    (text ?? '')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/ß/g, 'ss')
      // "D.C." and "U.S.A." are one word each, and so is "Mom's"; other marks separate.
      .replace(/\b(?:\p{L}\.){2,}/gu, (initials) => `${initials.replaceAll('.', '')} `)
      .replace(/['’]s\b/gu, '')
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      // German and Dutch attach the word: "Hauptstr." is "Haupt Street".
      .flatMap(
        (token) =>
          /^(\p{L}{3,})(?:strasse|straat|str)$/u.exec(token)?.[1].concat(' street').split(' ') ?? token,
      )
      .map((token) => (Object.hasOwn(ALIASES, token) ? ALIASES[token] : token))
  );
}

/** Take each of `used` out of `tokens` once, so a word said twice still counts. */
function without(tokens: readonly string[], used: readonly string[]): string[] {
  const left = [...used];

  return tokens.filter((token) => {
    const at = left.indexOf(token);
    if (at >= 0) {
      left.splice(at, 1);
    }

    return at < 0;
  });
}

/** A name with and without its level word: 東京都 is also 東京. */
function cjkSpellings(name: string): string[] {
  const short = name.replace(CJK_LEVEL, '');

  return short.length >= 2 && short !== name ? [name, short] : [name];
}

/** Scripts written without spaces arrive as one long token, so those match by containment. */
function hasWord(query: readonly string[], wanted: string): boolean {
  return CJK.test(wanted)
    ? cjkSpellings(wanted).some((spelling) => query.some((token) => token.includes(spelling)))
    : query.includes(wanted);
}

/** Whether nothing of a query word is left over once everything known about the hit is taken out. */
function isExplained(token: string, known: readonly string[]): boolean {
  if (!CJK.test(token)) {
    return known.includes(token);
  }

  const spellings = known.filter((name) => CJK.test(name)).flatMap(cjkSpellings);
  const rest = spellings
    .sort((a, b) => b.length - a.length)
    .reduce((left, spelling) => left.replaceAll(spelling, ' '), token);

  return rest.replace(CJK_NUMBERING, '') === '';
}

/** Whether a venue or street is named in the query, judged on its distinctive words. */
function names(query: readonly string[], text: string | undefined): boolean {
  const all = tokenize(text);
  const distinctive = all.filter((token) => !isGeneric(token));
  const wanted = distinctive.length > 0 ? distinctive : all;

  return wanted.length > 0 && wanted.every((token) => hasWord(query, token));
}

/**
 * Whether a town is named in the query. Every word counts here, or San Jose would
 * be San Diego. 'short' is "Frankfurt" for Frankfurt am Main, which could also be
 * the one on the Oder.
 */
function namesTown(query: readonly string[], town: string | undefined): 'full' | 'short' | null {
  const isNamed = (text: string) => {
    const wanted = tokenize(text).filter((token) => !PARTICLES.has(token));

    return wanted.length > 0 && wanted.every((token) => hasWord(query, token));
  };

  if (!town) {
    return null;
  }

  const short = town.split(/\s*\(|[\s-](?:am|an|im|in|ob|bei|sur|upon|on)[\s-]/iu)[0];

  return isNamed(town) ? 'full' : short !== town && isNamed(short) ? 'short' : null;
}

/** "East 42nd" against "West 42nd", or "Park Avenue" against "Park Place". */
function conflicts(query: readonly string[], street: readonly string[], kind: ReadonlySet<string>): boolean {
  const asked = query.filter((token) => kind.has(token));
  const found = street.filter((token) => kind.has(token));

  return without(asked, found).length > 0 && without(found, asked).length > 0;
}

function countryName(code: string): string | undefined {
  return /^[A-Z]{2}$/.test(code)
    ? new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(code)
    : undefined;
}

/** Judge one hit. Null means it does not answer the query. */
export function matchPlace(rawQuery: string, place: PhotonProperties): PhotonMatch | null {
  const address = rawQuery.replace(UNIT, ' ');
  const query = tokenize(address);
  const isArea = AREA_TYPES.has(place.type ?? '');
  const venue = isArea || place.type === 'street' ? undefined : place.name;
  const street = tokenize(isArea ? undefined : place.type === 'street' ? place.name : place.street);
  const number = tokenize(place.housenumber);

  const postcode = tokenize(place.postcode);
  const postcodeMatches =
    postcode.length > 0 &&
    (postcode.every((token) => without(query, number).includes(token)) || query.includes(postcode.join('')));

  const country = place.countrycode?.toUpperCase() ?? '';
  const state = place.state ?? (place.type === 'state' ? place.name : undefined);
  const stateCode = Object.entries(STATE_CODES[country] ?? {}).find(([, name]) => name === state)?.[0];
  const countryWords = [place.country, country, countryName(country), country === 'GB' ? 'UK' : ''].flatMap(
    tokenize,
  );
  const towns = [place.locality, place.district, place.city];
  const known = [
    ...[place.name, stateCode?.toLowerCase(), state, place.county, ...towns].flatMap(tokenize),
    ...countryWords,
    ...street,
    ...number,
    ...postcode,
    ...(postcodeMatches ? [postcode.join('')] : []),
    // "Luxembourg City", "United States of America"
    ...(isArea ? [place.type ?? ''] : ['city']),
    ...(country === 'US' ? ['america'] : []),
  ];

  // Particles can hide a state code ("Newark, DE"), so codes are read from the raw text.
  const code = [...address.matchAll(country === 'US' ? US_CODE : US_CODE_AFTER_COMMA)]
    .map((match) => match[1].toUpperCase())
    .findLast((found) => Object.hasOwn(STATE_CODES.US, found) && !street.includes(tokenize(found)[0]));
  const isCountryNamed = countryWords.some((token) => query.includes(token));
  if (
    code &&
    code !== stateCode &&
    (country === 'US' ? Boolean(state) : !isCountryNamed && !postcodeMatches)
  ) {
    return null;
  }

  // Single letters are initials, unit letters and "L-1661"; other countries' region
  // codes ("Milano MI, Italy") cannot be checked, so they pass once the country does.
  const unexplained = query.filter(
    (token) => !PARTICLES.has(token) && !/^[a-z]$/.test(token) && !isExplained(token, known),
  );
  const strangers = unexplained.filter((token) =>
    /^\p{L}+$/u.test(token) || CJK.test(token)
      ? !(/^[a-z]{2}$/.test(token) && !STATE_CODES[country] && (isCountryNamed || postcodeMatches))
      : false,
  );
  const partial = unexplained.length > 0;

  if (isArea) {
    if (strangers.length > 0 || !namesTown(query, place.name)) {
      return null;
    }

    // Is anything said about where it is, beyond its own name?
    const own = [...tokenize(place.name), place.type ?? '', 'city'];
    const isPlaced = query.some(
      (token) => !PARTICLES.has(token) && !isExplained(token, own) && !unexplained.includes(token),
    );

    // A code such as DE counts even when it would be dropped as a particle.
    // Repeating a country after a same-named airport can also locate it.
    const qualifiedByCountry = countryWords.some((word) => without(query, own).includes(word));
    if (isPlaced || (code && code === stateCode) || qualifiedByCountry) {
      return { locationType: 'APPROXIMATE', partial, streetOnly: false };
    }

    return place.osm_key === 'place' && KNOWN_BY_NAME.has(place.osm_value ?? '')
      ? { locationType: 'APPROXIMATE', partial, streetOnly: false, bareName: true }
      : null;
  }

  // What the query says about the street, without the town's or the venue's own words.
  const elsewhere = [venue, place.city].flatMap(tokenize);
  const aboutStreet = without(query, elsewhere);
  const streetText = place.type === 'street' ? place.name : place.street;
  const streetMatches =
    names(query, streetText) &&
    !conflicts(aboutStreet, street, STREET_TYPES) &&
    !conflicts(aboutStreet, street, DIRECTIONS);
  // A station named after its town must not turn a street-only request into a building.
  const venueMatches = names(query, venue) && !(streetMatches && venue === place.city);
  if (!streetMatches && !venueMatches) {
    return null;
  }

  // "30-12" is one house number in Queens, but "10-12" is two houses elsewhere, and
  // a query for either of those means the building.
  const numbers = without(query, street);
  const numberMatches =
    streetMatches &&
    number.some((token) => /\d/.test(token)) &&
    (number.every((token) => numbers.includes(token)) ||
      (!/\d\s*-\s*\d/.test(address.replace(/\b\d{5}-\d{4}\b/, '')) &&
        number.some((token) => /\d/.test(token) && numbers.includes(token))));

  // Another town's "Main St" explains no word it does not have, except when the
  // full postcode vouches for it: post towns and map towns often differ.
  if (strangers.some((token) => !isGeneric(token)) && !(postcodeMatches && numberMatches)) {
    return null;
  }

  // Does the query say where this is? The words that matched the venue or street
  // do not count, or a station called Luxembourg would locate itself.
  const locate = (own: readonly string[]) => {
    const rest = without(query, own);
    const found = towns.map((town) => namesTown(rest, town));

    return postcodeMatches || found.includes('full') || (CITY_STATES.has(country) && isCountryNamed)
      ? 'full'
      : found.find(Boolean);
  };

  const located = (streetMatches && locate(street)) || (venueMatches && locate(tokenize(venue)));

  if (!located && !(venueMatches && numberMatches)) {
    // There is a "Rue Principale" in every village and a "Lobby" or "Starbucks" in
    // every city, and nothing in the response says which one is well known.
    return null;
  }

  const hasOtherPostcode =
    postcode.length > 0 && !postcodeMatches && unexplained.some((t) => /^\d{4,}$/.test(t));
  const hasOtherDirection = !postcodeMatches && unexplained.some((token) => DIRECTIONS.has(token));
  const hasOtherNumber =
    !numberMatches && number.length > 0 && unexplained.some((token) => /^\d/.test(token));
  const isRough = located === 'short' || hasOtherPostcode || hasOtherDirection;
  const streetOnly =
    streetMatches && !numberMatches && place.type !== 'street' && (!venueMatches || hasOtherNumber);

  if (isRough || streetOnly || hasOtherNumber) {
    return { locationType: 'APPROXIMATE', partial: true, streetOnly };
  }

  return { locationType: numberMatches ? 'ROOFTOP' : 'GEOMETRIC_CENTER', partial, streetOnly };
}
