import {
  type ExecutionContext,
  HttpException,
  InternalServerErrorException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';

import type { ApiKeyScopedRequest } from './apiKeyScopeEnforcement';
import type { PortalPrincipalMarker } from './PortalTokenVerifier';

/** The request as the auth guards see it, with everything a strategy or the Portal path may leave on it. */
export type GuardedRequest = ApiKeyScopedRequest & PortalPrincipalMarker & { user?: unknown };

/**
 * The request behind an execution context, for a guard that serves REST and
 * GraphQL alike. `guardName` goes into the error for a context type the guards
 * do not handle (a websocket, say), so the failure names who refused it.
 *
 * Every passport-backed guard overrides `getRequest` with this: the mixin's own
 * version only knows HTTP.
 */
export function requestFromContext(context: ExecutionContext, guardName: string): GuardedRequest {
  if (context.getType<string>() === 'graphql') {
    const { req } = GqlExecutionContext.create(context).getContext<{ req?: GuardedRequest }>();

    if (req == null) {
      throw new InternalServerErrorException('Request object not found in GraphQL context');
    }

    return req;
  }

  if (context.getType<string>() === 'http') {
    return context.switchToHttp().getRequest();
  }

  throw new InternalServerErrorException(`${guardName} does not support context type: ${context.getType()}`);
}

/** What a caller is told when its credential could not be checked at all. */
export const CREDENTIAL_CHECK_UNAVAILABLE = 'Memory cannot check credentials right now. Try again shortly.';

/**
 * Passport's `handleRequest` for the session and api-key guards.
 *
 * No user is a 401 with nothing about why in the response. So is a refusal a
 * strategy raised on purpose (an `HttpException`). Any other error means the
 * strategy could not check the credential at all, most often because the
 * database is down. That is a 503. A 401 there told every api-key client its
 * key was bad. A client that drops its key on a 401 then had to be set up
 * again after a short outage. The 503 never lets a request through: there is
 * still no user.
 */
export function userOrUnauthorized<TUser>(err: unknown, user: TUser): TUser {
  if (err && !(err instanceof HttpException)) {
    throw new ServiceUnavailableException(CREDENTIAL_CHECK_UNAVAILABLE, { cause: err });
  }

  if (err || !user) {
    throw new UnauthorizedException();
  }

  return user;
}
