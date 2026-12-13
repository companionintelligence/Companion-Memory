import { type CanActivate, Injectable } from '@nestjs/common';

import { FeatureService } from '@ci/common/feature';
import { RouteSwitchedOffException } from '@ci/common/filters';

/**
 * Ensures Solid protocol routes fail closed BEFORE auth guards run when `solid.protocol` is disabled,
 * with the 404 an address that has no route gets.
 */
@Injectable()
export class SolidProtocolGuard implements CanActivate {
  constructor(private readonly features: FeatureService) {}

  async canActivate(): Promise<boolean> {
    if (!(await this.features.isFeatureEnabled('solid.protocol'))) {
      throw new RouteSwitchedOffException();
    }

    return true;
  }
}
