import { carriesPlaceToGoogle } from '../placeToGoogle';

describe('carriesPlaceToGoogle', () => {
  it.each([
    // Maps paths and hosts, across country domains and spellings
    'https://www.google.com/maps',
    'https://google.com/maps/place//data=!4m2!3m1!1s0x0:0xc7a6fa0ca15362b3',
    'https://www.google.com/maps/@37.77,-122.41,15z',
    'https://WWW.GOOGLE.COM./Maps/search/?api=1&query=some+place',
    'https://www.google.com//maps/place/Cafe',
    'https://www.google.co.uk/maps/@51.5,-0.12,15z',
    'https://www.google.com.au/maps/dir/Sydney/Melbourne',
    'https://google.cat/maps',
    'https://www.google.off.ai/maps',
    'http://maps.google.com/?cid=2552432144292227829',
    'https://maps.google.de/?q=Berlin',
    'https://maps.google.co.jp/maps/api/staticmap?center=35.6,139.7',
    'https://maps.googleapis.com/maps/api/staticmap?center=51.5,-0.12&zoom=15',
    'https://www.googlemaps.com/maps/place/Cafe',
    'https://mt1.google.com/vt/lyrs=m&x=1&y=2&z=3',
    'https://earth.google.com/web/@51.5,-0.12,100a',
    'https://local.google.com/place?id=1',
    'https://www.google.com/local/reviews?placeid=ChIJ',
    'https://www.google.com/travel/hotels/entity/CgoI',
    'https://www.google.com/flights',
    // Short links that stand for a place
    'https://maps.app.goo.gl/AbCd1234',
    'https://earth.app.goo.gl/AbCd1234',
    'https://goo.gl/maps/AbCd1234',
    'https://app.goo.gl/maps/AbCd1234',
    'https://g.page/some-cafe',
    'https://g.co/kgs/AbCd',
    'https://plus.codes/8FVC9G8F+6X',
    // Google Search links with a query
    'https://www.google.com/search?q=coffee+near+me',
    'https://google.fr/search?client=safari&q=boulangerie',
    'https://www.google.com/search?kgmid=/g/11abc',
    'https://www.google.com/?q=hotels+in+lisbon',
    'https://www.google.com/webhp?q=pizza',
    'https://encrypted.google.com/search?q=pizza',
    'https://images.google.com/?q=eiffel+tower',
    'https://news.google.com/search?q=lisbon',
    'https://scholar.google.com/scholar?q=air+quality+in+delhi',
    // Google addresses that hand on a place
    'https://www.google.com/url?sa=t&q=dentist+main+street&url=https%3A%2F%2Fexample.com',
    'https://www.google.com/url?q=https%3A%2F%2Fmaps.google.com%2F%3Fq%3DBerlin&sa=D',
    'https://www.google.com/url?url=https%3A%2F%2Fmaps.app.goo.gl%2FAbCd',
    'https://consent.google.com/ml?continue=https%3A%2F%2Fwww.google.com%2Fmaps%2Fplace%2FCafe',
    'https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fwww.google.com%2Fmaps',
  ])('refuses %s', (url) => {
    expect(carriesPlaceToGoogle(url)).toBe(true);
  });

  it.each([
    // The rest of Google keeps its previews
    'https://www.google.com/',
    'https://www.google.com/search',
    'https://www.google.com/search/howsearchworks/?hl=en',
    'https://www.google.com/chrome/?hl=en',
    'https://www.google.com/intl/en/about/',
    'https://docs.google.com/document/d/abc/edit',
    'https://drive.google.com/file/d/abc/view',
    'https://photos.google.com/photo/AF1Qip',
    'https://play.google.com/store/apps/details?id=com.example',
    'https://support.google.com/maps/answer/144361?hl=en',
    'https://developers.google.com/maps/documentation',
    'https://cloud.google.com/maps-platform',
    'https://books.google.com/books?id=abc&q=whales',
    'https://www.google.com/url?q=https%3A%2F%2Fzoom.us%2Fj%2F123&sa=D',
    // Not Google, however much it looks like it
    'https://google.example.com/maps',
    'https://notgoogle.com/maps',
    'https://google.com.example.net/maps',
    'https://example.com/search?q=maps.google.com',
    'https://maps.apple.com/?q=Berlin',
    'https://www.openstreetmap.org/#map=15/51.5/-0.12',
    'https://en.wikipedia.org/wiki/Google_Maps',
    'not a url',
  ])('allows %s', (url) => {
    expect(carriesPlaceToGoogle(url)).toBe(false);
  });
});
