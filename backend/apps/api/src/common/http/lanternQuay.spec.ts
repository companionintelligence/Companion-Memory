import { Controller, Get, Headers, type INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { configureLanternQuayCors, HOMES_ORIGIN } from './lanternQuay';

const COMPASS = 'https://xr.ci.computer';

@Controller('spaces')
class Spaces {
  @Get()
  library() {
    return { spaces: [] };
  }

  @Get('compass')
  compass(@Headers('authorization') key?: string) {
    if (!key) {
      throw new NotFoundException();
    }

    return { features: [] };
  }
}

/** Compass on the web, which "Show in Compass" opens, reads a Place with the key made for it. */
describe('cross-origin requests to Scanned Places', () => {
  let app: INestApplication;
  /** The same server after its operator listed both Companion web apps in CORS_ALLOWED_ORIGINS. */
  let listed: INestApplication;

  const start = async (origin: string[]) => {
    const module = await Test.createTestingModule({ controllers: [Spaces] }).compile();
    const server = module.createNestApplication();

    configureLanternQuayCors(server, { origin, credentials: true });

    return server.init();
  };

  beforeAll(async () => {
    app = await start(['https://localhost']);
    listed = await start(['https://localhost', COMPASS, HOMES_ORIGIN]);
  });

  afterAll(async () => {
    await app?.close();
    await listed?.close();
  });

  const preflight = (path: string, origin: string, server = app) =>
    request(server.getHttpServer())
      .options(path)
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization');
  const get = (path: string, origin: string) => request(app.getHttpServer()).get(path).set('Origin', origin);

  it('lets Compass on the web read a Place with a key, and never with cookies', async () => {
    const asked = await preflight('/spaces/compass', COMPASS).expect(204);
    const answered = await get('/spaces/compass', COMPASS).set('Authorization', 'Bearer key').expect(200);
    // Compass can only tell a refused key from a server that is away when it may read the refusal.
    const refused = await get('/spaces/compass', COMPASS).expect(404);

    for (const { headers } of [asked, answered, refused]) {
      expect(headers['access-control-allow-origin']).toBe(COMPASS);
      expect(headers['access-control-allow-credentials']).toBeUndefined();
    }

    expect(asked.headers['access-control-allow-methods']).toBe('GET');
    expect(asked.headers['access-control-allow-headers']).toBe('Authorization');
  });

  it.each([
    ['any other route for Compass', '/spaces', COMPASS],
    ['this route for another address', '/spaces/compass', COMPASS + '.invalid'],
  ])('does not open %s', async (_case, path, origin) => {
    for (const { headers } of [await preflight(path, origin), await get(path, origin)]) {
      expect(headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  // docs/api/auth-and-conventions.md, "CORS", describes these three cases.
  it.each([
    ['opens the other routes to Compass', '/spaces', COMPASS, COMPASS, 'true'],
    ['keeps cookies out of the route for Compass', '/spaces/compass', COMPASS, COMPASS, undefined],
    ['opens nothing more to Homes', '/spaces', HOMES_ORIGIN, undefined, undefined],
  ])('an entry in the list %s', async (_case, path, origin, allowed, credentials) => {
    const { headers } = await preflight(path, origin, listed);

    expect(headers['access-control-allow-origin']).toBe(allowed);
    expect(headers['access-control-allow-credentials']).toBe(credentials);
  });

  it('answers the installed apps and the listed addresses as before', async () => {
    for (const path of ['/spaces', '/spaces/compass']) {
      const { headers } = await preflight(path, 'https://localhost').expect(204);

      expect(headers['access-control-allow-origin']).toBe('https://localhost');
      expect(headers['access-control-allow-credentials']).toBe('true');
    }
  });
});
