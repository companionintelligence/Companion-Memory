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
    ['Luxembourg', { ...museum, name: 'Luxembourg' }, 'APPROXIMATE'],
    ['Mudam', museum, 'APPROXIMATE'],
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
    ['München', { type: 'city', name: 'München', country: 'Deutschland', countrycode: 'DE' }, 'APPROXIMATE'],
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
    ['a room', 'Conference Room B', { ...LUX, type: 'house', name: 'Conference Center' }],
    ['nothing to compare', '#4', house],
    ['an unnamed place', 'Luxembourg', { type: 'house', housenumber: '1' }],
  ])('rejects %s', (_why, query, place) => {
    expect(matchPlace(query, place)).toBeNull();
  });

  it('says when part of the query was not found', () => {
    expect(matchPlace('15 Rue de Strasbourg, Luxembourg', house)?.partial).toBe(false);
    expect(matchPlace('9999 Rue de Strasbourg, Luxembourg', house)).toEqual({
      locationType: 'GEOMETRIC_CENTER',
      partial: true,
    });
  });
});
