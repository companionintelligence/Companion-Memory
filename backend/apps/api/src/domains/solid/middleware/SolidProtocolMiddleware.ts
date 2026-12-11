import { Injectable, type NestMiddleware, RequestMethod } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { FeatureService } from '@ci/common/feature';
import { RouteSwitchedOffException } from '@ci/common/filters';

/** Every address under `/solid`, whatever the method. */
export const SOLID_ROUTES = { path: 'solid/*path', method: RequestMethod.ALL };

/**
 * Answers every address under `/solid` like an address with no route while `solid.protocol` is off.
 *
 * A guard or a handler is too late for that: the app-wide `IdFormatGuard` runs before any controller's
 * own guards and answers a `:userId` or `:entityId` that is not a uuid with a 404 of its own, so
 * `/solid/profile/x` was told apart from a missing route even with the switch off. Middleware runs before
 * every guard. `SolidProtocolGuard` and the controllers keep their own checks.
 */
@Injectable()
export class SolidProtocolMiddleware implements NestMiddleware {
  constructor(private readonly features: FeatureService) {}

  async use(_req: Request, _res: Response, next: NextFunction): Promise<void> {
    if (!(await this.features.isFeatureEnabled('solid.protocol'))) {
      throw new RouteSwitchedOffException();
    }

    next();
  }
}
