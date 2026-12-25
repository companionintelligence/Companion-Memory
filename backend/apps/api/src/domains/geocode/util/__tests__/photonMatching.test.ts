import { matchPlace, type PhotonProperties } from '../photonMatching';

const LUX = { country: 'Luxembourg', countrycode: 'LU', city: 'Luxembourg', county: 'Canton Luxembourg' };
const US = { country: 'United States', countrycode: 'US' };

const house: PhotonProperties = {
  ...LUX, type: 'house', housenumber: '15', street: 'Rue de Strasbourg', district: 'Gare', postcode: '2561',
}; // prettier-ignore
const museum: PhotonProperties = {
  ...LUX, type: 'house', name: 'MUDAM', housenumber: '3', street: 'Park Dräi Eechelen', postcode: '1499',
}; // prettier-ignore
const mainStreet = (city: string, state: string): PhotonProperties => ({
  ...US, type: 'house', housenumber: '15', street: 'Main Street', city, state, postcode: '01608',
}); // prettier-ignore

describe('matchPlace', () => {
  it.each<[string, PhotonProperties, string]>([
    ['15 Rue de Strasbourg, Luxembourg', house, 'ROOFTOP'],
    ['15 Rue de Strasbourg, Apt 4B, L-2561 Luxembourg', house, 'ROOFTOP'],
    ['Mudam Luxembourg, 3 Park Drai Eechelen, 1499 Luxembourg', museum, 'ROOFTOP'],
    ['Mudam, Luxembourg', museum, 'GEOMETRIC_CENTER'],
    // A building named after its own town.
    ['3 Park Drai Eechelen, Luxembourg', { ...museum, name: 'Luxembourg' }, 'ROOFTOP'],
    [
      '9999 Rue de Strasbourg, Luxembourg',
      { ...LUX, type: 'street', name: 'Rue de Strasbourg' },
      'GEOMETRIC_CENTER',
    ],
    ['15 Main St, Worcester, MA 01608', mainStreet('Worcester', 'Massachusetts'), 'ROOFTOP'],
    ['San Francisco, CA', { ...US, type: 'city', name: 'San Francisco', state: 'California' }, 'APPROXIMATE'],
    ['St. Paul, MN', { ...US, type: 'city', name: 'Saint Paul', state: 'Minnesota' }, 'APPROXIMATE'],
    ['Toronto, CA', { type: 'city', name: 'Toronto', country: 'Canada', countrycode: 'CA' }, 'APPROXIMATE'],
    [
      'Milano, MI, Italy',
      { type: 'city', name: 'Milano', country: 'Italy', countrycode: 'IT' },
      'APPROXIMATE',
    ],
    [
      'München',
      {
        osm_key: 'place',
        osm_value: 'city',
        type: 'city',
        name: 'München',
        country: 'Deutschland',
        countrycode: 'DE',
      },
      'APPROXIMATE',
    ],
    [
      '東京都渋谷区',
      { type: 'city', name: '渋谷区', state: '東京都', country: '日本', countrycode: 'JP' },
      'APPROXIMATE',
    ],
  ])('accepts %s', (query, place, locationType) => {
    expect(matchPlace(query, place)?.locationType).toBe(locationType);
  });

  it.each<[string, string, PhotonProperties]>([
    // The first two are what a real server answered.
    [
      'a different name',
      'San Francisco, CA',
      { ...LUX, type: 'house', name: 'San Marco', street: 'Rue Émile Mark' },
    ],
    [
      'a private label',
      "Mom's house",
      { ...LUX, type: 'house', name: 'Sakura House', street: 'An der Olek' },
    ],
    [
      'a category',
      'Dentist',
      { ...LUX, type: 'house', name: 'Marthe Diederich', street: 'Rue de Mühlenbach' },
    ],
    ['another street', '15 Rue de Paris, Luxembourg', house],
    ['another town', '15 Main St, Boston', mainStreet('Worcester', 'Massachusetts')],
    ['another town in the same state', '15 Main St, Boston, MA', mainStreet('Worcester', 'Massachusetts')],
    ['another state', '15 Main St, Springfield, IL', mainStreet('Springfield', 'Massachusetts')],
    [
      'a state code read as a country',
      'Detroit, MI',
      { type: 'city', name: 'Detroit', country: 'Italy', countrycode: 'IT' },
    ],
    ['one word of a name', 'Office', { ...LUX, type: 'house', name: 'Post Office Kirchberg' }],
    [
      'a longer phrase',
      'Paris Baguette',
      { type: 'city', name: 'Paris', country: 'France', countrycode: 'FR' },
    ],
    // What a planet database answered. Any of these could be anywhere.
    ['a venue by name alone', 'Mudam', museum],
    ['a venue named after its town', 'Luxembourg', { ...museum, name: 'Luxembourg' }],
    [
      'a hamlet by name alone',
      'Home',
      { ...US, osm_key: 'place', osm_value: 'hamlet', type: 'district', name: 'Home', state: 'Washington' },
    ],
    [
      'a retail park by name alone',
      'Costco',
      { ...US, osm_key: 'landuse', osm_value: 'retail', type: 'locality', name: 'Costco', city: 'Tulsa' },
    ],
    ['a room', 'Conference Room B', { ...LUX, type: 'house', name: 'Conference Center' }],
    ['nothing to compare', '#4', house],
    ['an unnamed place', 'Luxembourg', { type: 'house', housenumber: '1' }],
  ])('rejects %s', (_why, query, place) => {
    expect(matchPlace(query, place)).toBeNull();
  });

  it('takes a hamlet once the query says where it is', () => {
    const home = { ...US, osm_key: 'place', osm_value: 'hamlet', type: 'district', name: 'Home' };

    expect(matchPlace('Home, WA', { ...home, state: 'Washington' })?.locationType).toBe('APPROXIMATE');
  });

  it('says when part of the query was not found', () => {
    expect(matchPlace('15 Rue de Strasbourg, Luxembourg', house)?.partial).toBe(false);
    expect(matchPlace('9999 Rue de Strasbourg, Luxembourg', house)?.partial).toBe(true);
  });

  // Every pair below came out of a review of an earlier, looser version of these rules.
  describe('told apart by one word', () => {
    const at = (housenumber: string, street: string, more: PhotonProperties): PhotonProperties => ({
      type: 'house',
      housenumber,
      street,
      ...more,
    });
    const de = { country: 'Deutschland', countrycode: 'DE' };
    const ny = { ...US, city: 'New York', state: 'New York' };
    const jp = { country: '日本', countrycode: 'JP', type: 'city' };
    const village = (city: string, county: string) => ({
      country: 'Luxembourg',
      countrycode: 'LU',
      city,
      county,
    });

    it.each<[string, PhotonProperties]>([
      ['5 Grand Rue, Echternach', at('5', 'Grand-Rue', village('Beaufort', 'Canton Echternach'))],
      [
        '10 Rue de la Gare, Luxembourg',
        at('10', 'Rue de la Gare', village('Helmsange', 'Canton Luxembourg')),
      ],
      [
        '15 Main St, San Jose, CA',
        at('15', 'Main Street', { ...US, city: 'San Diego', state: 'California' }),
      ],
      ['Hauptstraße 5, Frankfurt am Main', at('5', 'Hauptstraße', { ...de, city: 'Frankfurt (Oder)' })],
      [
        '123 Main St, Springfield, Illinois 62701',
        at('123', 'Main Street', { ...US, city: 'Springfield', state: 'Massachusetts', postcode: '01105' }),
      ],
      [
        '123 Main St Springfield IL 62701',
        at('123', 'Main Street', { ...US, city: 'Springfield', state: 'Massachusetts', postcode: '01105' }),
      ],
      ['Portland, Maine, USA', { ...US, type: 'city', name: 'Portland', state: 'Oregon' }],
      ['Newark, DE', { ...US, type: 'city', name: 'Newark', state: 'New Jersey' }],
      [
        '15 High Street, Newport, Wales',
        at('15', 'High Street', {
          city: 'Newport',
          state: 'England',
          country: 'United Kingdom',
          countrycode: 'GB',
        }),
      ],
      ['10 Rue Victor Hugo, 1750 Luxembourg', at('10', 'Avenue Victor Hugo', { ...LUX, postcode: '1750' })],
      ['100 W 42nd St, New York, NY 10036', at('100', 'East 42nd Street', { ...ny, postcode: '10017' })],
      ['200 Park Ave, New York, NY 10166', at('200', 'Park Place', { ...ny, postcode: '11238' })],
      ['120 5th St, Brooklyn, NY', at('120', '5th Avenue', { ...ny, district: 'Brooklyn' })],
      ['New York Pizza', { ...US, type: 'city', name: 'New York', state: 'New York' }],
      ['Buenos Aires Grill', { type: 'city', name: 'Buenos Aires', country: 'Argentina', countrycode: 'AR' }],
      ['大阪市中央区', { ...jp, name: '中央区', state: '東京都' }],
      [
        'Restaurant Luxembourg',
        { ...LUX, city: 'Kopstal', type: 'house', name: 'Op der Breck', street: 'Rue de Luxembourg' },
      ],
    ])('rejects %s', (query, place) => {
      expect(matchPlace(query, place)).toBeNull();
    });

    it.each<[string, PhotonProperties]>([
      ['Friedrichstr. 43, 10117 Berlin', at('43', 'Friedrichstraße', { ...de, city: 'Berlin', postcode: '10117' })],
      ['Hauptstr. 12, 69117 Heidelberg, Germany', at('12', 'Hauptstraße', { ...de, city: 'Heidelberg', postcode: '69117' })],
      ['12 Rue Ste Catherine, 33000 Bordeaux', at('12', 'Rue Sainte-Catherine', { city: 'Bordeaux', postcode: '33000', country: 'France', countrycode: 'FR' })],
      ['1000 Rue Ste-Catherine, Montréal, QC', at('1000', 'Rue Sainte-Catherine', { city: 'Montreal', state: 'Quebec', country: 'Canada', countrycode: 'CA' })],
      ['1600 Pennsylvania Avenue NW, Washington, D.C. 20500', at('1600', 'Pennsylvania Avenue Northwest', { ...US, city: 'Washington', state: 'District of Columbia', postcode: '20500' })],
      ['350 Fifth Avenue, Suite 200, New York, NY 10118', at('350', '5th Avenue', { ...ny, postcode: '10118' })],
      ['100 Ocean Dr, Miami Beach, FL 33139', at('100', 'Ocean Drive', { ...US, city: 'Miami Beach', state: 'Florida', postcode: '33139' })],
      // The post office's town is not always the map's.
      ['12 Oak Rd, Smallville, TX 75001', at('12', 'Oak Road', { ...US, city: 'Addison', state: 'Texas', postcode: '75001' })],
      ['10 Downing St, London, UK', at('10', 'Downing Street', { city: 'London', country: 'United Kingdom', countrycode: 'GB' })],
      ['10 Orchard Road, Singapore', at('10', 'Orchard Road', { country: 'Singapore', countrycode: 'SG' })],
    ])('finds %s', (query, place) => {
      expect(matchPlace(query, place)?.locationType).toBe('ROOFTOP');
    }); // prettier-ignore

    it('keeps only the street of a building at another number', () => {
      const shop = at('85', 'Grand-Rue', { ...LUX, name: 'Luxora', postcode: '1661' });

      expect(matchPlace('5 Grand Rue, L-1661 Luxembourg', shop)).toEqual({
        locationType: 'APPROXIMATE',
        partial: true,
        streetOnly: true,
      });
    });

    it('is only roughly sure of a town named in short', () => {
      const zeil = at('1', 'Zeil', { ...de, city: 'Frankfurt am Main' });

      expect(matchPlace('Zeil 1, Frankfurt', zeil)?.locationType).toBe('APPROXIMATE');
      expect(matchPlace('Zeil 1, Frankfurt am Main', zeil)?.locationType).toBe('ROOFTOP');
    });

    it('is only roughly sure when the postcode is another one', () => {
      const main = at('15', 'Main Street', {
        ...US,
        city: 'Worcester',
        state: 'Massachusetts',
        postcode: '01608',
      });

      expect(matchPlace('15 Main St, Worcester, MA 01610', main)?.locationType).toBe('APPROXIMATE');
    });
  });
});
