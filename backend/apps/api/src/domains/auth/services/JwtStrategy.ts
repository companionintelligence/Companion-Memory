import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import type { Request } from 'express';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { z } from 'zod/v3';

import { ContextService, SYSTEM_USER } from '@ci/common/context';
import config from '@ci/configuration';
import { UserService } from '@ci/domains/user';

import { RUN_TOKEN_PURPOSE, runTokenMayAuthenticate } from '../runTokenAccess';
import { JwtPayload } from '../types';

import { AuthService } from './AuthService';

const jwtPayloadSchema = z.object({
  sub: z.string(),
  purpose: z.unknown().optional(),
  sid: z.string().min(1).optional(),
});

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly userService: UserService,
    private readonly authService: AuthService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.auth.jwt.authTokenSecret,
      passReqToCallback: true,
    });
  }

  async validate(req: Request, payload: JwtPayload) {
    const result = jwtPayloadSchema.safeParse(payload);

    if (!result.success) {
      return null;
    }

    // A session token carries no `purpose`. Anything else signed with this secret was minted for one
    // job and is not a sign-in: only a Python run token, and only for the read queries the sidecars
    // send (`runTokenAccess.ts`).
    if (
      result.data.purpose !== undefined &&
      !(result.data.purpose === RUN_TOKEN_PURPOSE && runTokenMayAuthenticate(req))
    ) {
      return null;
    }

    // A token minted for a session ends with it: signing out or a password change elsewhere deletes the
    // row, and the token stops working then rather than when it expires. A refresh keeps the row, so
    // this never ends a session that is still signed in. A token with no `sid` has no session to ask.
    const sessionId = result.data.sid;
    const [user, sessionLive] = await Promise.all([
      this.userService.findById({ userId: SYSTEM_USER }, payload.sub),
      sessionId === undefined ? true : this.authService.isSessionLive(payload.sub, sessionId),
    ]);

    if (
      !user ||
      !sessionLive ||
      (user.credentialsResetAt &&
        (typeof payload.issuedAtMs !== 'number' ||
          !Number.isFinite(payload.issuedAtMs) ||
          payload.issuedAtMs <= user.credentialsResetAt.getTime()))
    ) {
      return null;
    }

    ContextService.set({
      userId: user.id,
    });

    return user;
  }
}
