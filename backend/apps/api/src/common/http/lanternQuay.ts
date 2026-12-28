import type { INestApplication } from '@nestjs/common';
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import type { NextFunction, Request, Response } from 'express';

export const HOMES_ORIGIN = 'https://homes.ci.computer';
export const SYNC_PATH = '/lantern-quay/sync';

/** Only the narrow grant may cross origins. In particular Homes must not
 * receive credentialed CORS on the routes that start a session or approve it. */
export function configureLanternQuayCors(app: INestApplication, defaults: CorsOptions) {
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (/^\/lantern-quay\//i.test(req.path)) {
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
    } else if (/^\/lantern-quay\//i.test(req.path) || req.headers.origin === HOMES_ORIGIN) {
      callback(null, { origin: false });
    } else {
      callback(null, defaults);
    }
  });
}
