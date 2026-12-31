import type { INestApplication } from '@nestjs/common';
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import type { NextFunction, Request, Response } from 'express';

export const HOMES_ORIGIN = 'https://homes.ci.computer';
// Hub forwards cookie-free app authentication requests on this prefix to
// Memory. The grant, session, owner and origin checks still run in Memory.
export const SYNC_PATH = '/authenticate/lantern-quay/sync';
const quayRoute = /^\/(?:authenticate\/)?lantern-quay\//i;
// Compass on the web, which "Show in Compass" opens, and the one route it reads. That route accepts
// only the key made for one Place (SpaceController), never a signed-in session.
const COMPASS_ORIGIN = 'https://xr.ci.computer';
const COMPASS_PATH = '/spaces/compass';

/** Only the narrow grant may cross origins. In particular Homes must not
 * receive credentialed CORS on the routes that start a session or approve it. */
export function configureLanternQuayCors(app: INestApplication, defaults: CorsOptions) {
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (quayRoute.test(req.path)) {
      res.set('Cache-Control', 'private, no-store');
    }

    next();
  });

  app.enableCors((req: Request, callback: (err: Error | null, options: CorsOptions) => void) => {
    if (req.path === SYNC_PATH && req.headers.origin === HOMES_ORIGIN) {
      callback(null, {
        origin: [HOMES_ORIGIN],
        credentials: false,
        methods: ['POST'],
        allowedHeaders: ['Content-Type', 'Authorization'],
      });
    } else if (req.path === COMPASS_PATH && req.headers.origin === COMPASS_ORIGIN) {
      callback(null, {
        origin: [COMPASS_ORIGIN],
        credentials: false,
        methods: ['GET'],
        allowedHeaders: ['Authorization'],
      });
    } else if (quayRoute.test(req.path) || req.headers.origin === HOMES_ORIGIN) {
      callback(null, { origin: false });
    } else {
      callback(null, defaults);
    }
  });
}
