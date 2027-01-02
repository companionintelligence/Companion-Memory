import { type ExecutionContext, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { ContextService } from '@ci/common/context';
import { CAPTURE_SCOPE, HISTORY_SCOPE, READ_CAPABILITY, WRITE_CAPABILITY } from '@ci/common/decorators';

import { type GuardedRequest, userOrUnauthorized } from './guardRequest';
import { JwtAuthGuard } from './JwtAuthGuard';
import { acceptPortalBearer, bindPortalPrincipal } from './portalBearer';
import { PORTAL_TOKEN_VERIFIER, type PortalPrincipal, type PortalTokenVerifier } from './PortalTokenVerifier';

type Access = 'owner' | 'history' | 'capture';
type Operation = 'session' | 'read' | 'publish' | 'withdraw' | 'ask' | 'activity';
export const SpatialOperation = Reflector.createDecorator<Operation>();

export interface SpatialRequest extends GuardedRequest {
  spatialAccess?: Access;
}

// The marker for addressed capture is deliberately narrower than "capture"
// alone. Neither a service account nor an unaddressed token gets this marker.
function accessFor(principal: PortalPrincipal): Access {
  const { limits } = principal;
  if (!limits && principal.admin && principal.credentialRoutes) {
    return 'owner';
  }

  if (limits?.scopes.length === 1) {
    if (limits.scopes[0] === HISTORY_SCOPE && limits.capability === READ_CAPABILITY) {
      return 'history';
    }

    if (
      principal.mintsCaptureKeys &&
      limits.scopes[0] === CAPTURE_SCOPE &&
      limits.capability === WRITE_CAPABILITY
    ) {
      return 'capture';
    }
  }

  throw new ForbiddenException('Sign in to the selected Memory');
}

/** Only interactive sessions or addressed Portal grants. The shared Hub
 * credential and personal API keys are never tried by the JWT strategy. */
@Injectable()
export class SpatialVisitGuard extends JwtAuthGuard {
  constructor(
    @Inject(PORTAL_TOKEN_VERIFIER) private readonly verifier: PortalTokenVerifier,
    private readonly reflector: Reflector,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request: SpatialRequest = this.getRequest(context);
    const principal = await acceptPortalBearer(this.verifier, request);
    let access: Access;
    if (principal) {
      access = accessFor(principal);
      bindPortalPrincipal(request, principal);
    } else {
      if (!(await super.canActivate(context))) {
        return false;
      }

      access = 'owner';
    }

    request.spatialAccess = access;
    const action = this.reflector.get(SpatialOperation, context.getHandler());
    const account = ContextService.getUserId();
    if (!account || !action) {
      return false;
    }

    if (action === 'session') {
      return true;
    }

    // Never derive the owner from this header. It binds queued requests to
    // the account selected when the person approved the operation.
    if (request.headers['x-spatial-account'] !== account) {
      throw new ForbiddenException('Memory account changed. Reconnect before continuing.');
    }

    return (
      access === 'owner' ||
      (access === 'history' && action === 'read') ||
      (access === 'capture' && action === 'publish')
    );
  }

  handleRequest<TUser = unknown>(err: unknown, user: TUser): TUser {
    return userOrUnauthorized(err, user);
  }
}
