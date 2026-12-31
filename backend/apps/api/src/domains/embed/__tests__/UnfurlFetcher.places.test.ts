jest.mock('undici', () => ({ __esModule: true, ...jest.requireActual('undici'), fetch: jest.fn() }));

import { type DataSource } from 'typeorm';
import { fetch as undiciFetch } from 'undici';

import { type UserServiceContext } from '@ci/common/context';
import { type LoggerService } from '@ci/common/logging';
import { type FileService } from '@ci/domains/files';

import { resolveTargetFor } from '../resolveKey';
import { OpenGraphResolver } from '../resolvers/OpenGraphResolver';
import { UnfurlFetcher } from '../services/UnfurlFetcher';
import { UnfurlService } from '../services/UnfurlService';

/**
 * `fetch` is stubbed, so nothing here reaches the network: each test asserts the
 * exact list of URLs the appliance would have requested.
 */

const fetchMock = undiciFetch as unknown as jest.Mock;
const logger = { setContext: jest.fn(), warn: jest.fn() } as unknown as LoggerService;
const ctx = { userId: 'user-1' } as UserServiceContext;

const STATIC_MAP = 'https://maps.googleapis.com/maps/api/staticmap?center=51.5,-0.12&zoom=15';

const page = (head: string) => () =>
  new Response(`<html><head>${head}</head><body></body></html>`, {
    headers: { 'content-type': 'text/html' },
  });
const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
const jpeg = () => new Response(new Uint8Array([0xff, 0xd8]), { headers: { 'content-type': 'image/jpeg' } });

/** The fake web: anything not listed answers 404. */
function serve(pages: Record<string, () => Response>): void {
  fetchMock.mockImplementation(
    async (url: URL) => pages[String(url)]?.() ?? new Response('', { status: 404 }),
  );
}

const requested = (): string[] => fetchMock.mock.calls.map(([url]) => String(url));

beforeEach(() => fetchMock.mockReset());

describe('link previews never send a place to Google', () => {
  it.each([
    ['a Takeout saved place', 'http://maps.google.com/?cid=2552432144292227829'],
    [
      'a Takeout saved place with only an address',
      'http://maps.google.com/?q=213+S+12th+St,+San+Jose,+CA+95112&ftid=0x808fccc72eebf787:0xeed4e0b5cc57f124',
    ],
    ['a Takeout review', 'https://www.google.com/maps/place//data=!4m2!3m1!1s0x0:0xc7a6fa0ca15362b3'],
    ['a chat location pin', 'https://maps.google.com/?q=37.7749,-122.4194'],
    ['a Maps short link', 'https://maps.app.goo.gl/AbCd1234'],
    ['a bookmark on a country domain', 'https://www.google.co.uk/maps/@51.5,-0.12,15z'],
    ['a search from browsing history', 'https://www.google.de/search?q=cafe+alexanderplatz'],
    [
      'an add-to-calendar button from an invitation',
      'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Dentist&location=12+Main+St,+Springfield',
    ],
    ['a Google Photos search', 'https://photos.google.com/search/lisbon'],
    ['a shared Waze destination', 'https://waze.com/ul?ll=45.6906,-120.8109&navigate=yes'],
    ['a link shared from the Google app', 'https://share.google/AbCd1234EfGh'],
    ['an older link shared from the Google app', 'https://search.app/AbCd1234'],
    ['a "review us" link', 'https://search.google.com/local/writereview?placeid=ChIJ'],
  ])('requests nothing for %s', async (_what, url) => {
    serve({});
    const target = resolveTargetFor({ url });

    const outcome = await new OpenGraphResolver().resolve(target!, new UnfurlFetcher(logger));

    expect(outcome).toEqual({ status: 'blocked' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'https://www.google.com/maps/dir/Home/Office',
    'https://maps.app.goo.gl/AbCd1234',
    'https://google.com/search?q=home+address',
    'https://consent.google.com/ml?continue=https%3A%2F%2Fwww.google.com%2Fmaps',
    'https://calendar.google.com/calendar/render?action=TEMPLATE&location=12+Main+St',
    'https://photos.google.com/search/lisbon',
    'https://waze.com/ul?ll=45.6906,-120.8109',
    'https://share.google/AbCd1234EfGh',
    'https://search.app/AbCd1234',
    'https://goo.gl/AbCd12',
  ])('does not follow a redirect into %s', async (location) => {
    serve({ 'https://short.example/go': redirect(location) });

    const outcome = await new UnfurlFetcher(logger).get('https://short.example/go');

    expect(outcome).toEqual({ kind: 'blocked', url: location });
    expect(requested()).toEqual(['https://short.example/go']);
  });

  it('does not ask for an oEmbed document a page advertises on Google Maps', async () => {
    serve({
      'https://blog.example/post': page(
        '<meta property="og:title" content="A walk">' +
          '<link rel="alternate" type="application/json+oembed" href="https://maps.google.com/oembed?q=Berlin">',
      ),
    });
    const target = resolveTargetFor({ url: 'https://blog.example/post' });

    const outcome = await new OpenGraphResolver().resolve(target!, new UnfurlFetcher(logger));

    expect(outcome).toMatchObject({ status: 'ok', data: { title: 'A walk' } });
    expect(requested()).toEqual(['https://blog.example/post']);
  });

  it.each(['https://news.example/article', 'https://docs.google.com/document/d/abc/pub'])(
    'still previews %s',
    async (url) => {
      serve({ [url]: page('<meta property="og:title" content="Still here">') });

      const outcome = await new OpenGraphResolver().resolve(
        resolveTargetFor({ url })!,
        new UnfurlFetcher(logger),
      );

      expect(outcome).toMatchObject({ status: 'ok', data: { title: 'Still here' } });
      expect(requested()).toEqual([url]);
    },
  );
});

describe('poster copies', () => {
  /** The service over a store holding `cached`, with writes echoed back. */
  function makeService(cached: object[] = []) {
    const create = jest.fn(async () => ({ id: 'file-1' }));
    const queryBuilder = {
      where: () => queryBuilder,
      andWhere: () => queryBuilder,
      getMany: async () => cached,
    };
    const dataSource = {
      getRepository: () => ({ createQueryBuilder: () => queryBuilder }),
      query: async (_sql: string, params: unknown[]) => [
        { id: 'row-1', resolveKey: params[1], status: params[3], thumbnailUrl: params[10] },
      ],
    } as unknown as DataSource;
    const service = new UnfurlService(
      dataSource,
      new UnfurlFetcher(logger),
      { create } as unknown as FileService,
      logger,
    );

    return { service, create };
  }

  const target = resolveTargetFor({ url: 'https://blog.example/post' })!;

  it('copies an ordinary og:image (the control for the next two)', async () => {
    serve({
      'https://blog.example/post': page('<meta property="og:image" content="https://img.example/a.jpg">'),
      'https://img.example/a.jpg': jpeg,
    });
    const { service, create } = makeService();

    await service.resolveMany(ctx, [target]);

    expect(requested()).toEqual(['https://blog.example/post', 'https://img.example/a.jpg']);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not fetch a Google map used as a page og:image', async () => {
    serve({ 'https://blog.example/post': page(`<meta property="og:image" content="${STATIC_MAP}">`) });
    const { service, create } = makeService();

    await service.resolveMany(ctx, [target]);

    expect(requested()).toEqual(['https://blog.example/post']);
    expect(create).not.toHaveBeenCalled();
  });

  it('does not repair the poster of a row cached before this rule', async () => {
    serve({});
    const { service, create } = makeService([
      { id: 'row-1', resolveKey: target.key, status: 'ok', thumbnailUrl: STATIC_MAP, posterFileId: null },
    ]);

    await service.resolveMany(ctx, [target]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('does not repair the poster of a link that led to a place before this rule', async () => {
    serve({});
    const { service, create } = makeService([
      {
        id: 'row-1',
        resolveKey: target.key,
        status: 'ok',
        canonicalUrl: 'https://www.google.com/maps/place/Cafe',
        thumbnailUrl: 'https://lh5.googleusercontent.com/p/AF1QipPlace=w900',
        posterFileId: null,
      },
    ]);

    await service.resolveMany(ctx, [target]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('does not repair the poster of a place link previewed before this rule', async () => {
    serve({});
    const placeLink = resolveTargetFor({ url: 'https://www.google.com/maps/place/Cafe' })!;
    const thumbnailUrl = 'https://lh5.googleusercontent.com/p/AF1QipPlace=w900';
    const { service, create } = makeService([
      { id: 'row-1', resolveKey: placeLink.key, status: 'ok', thumbnailUrl, posterFileId: null },
    ]);

    await service.resolveMany(ctx, [placeLink]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
