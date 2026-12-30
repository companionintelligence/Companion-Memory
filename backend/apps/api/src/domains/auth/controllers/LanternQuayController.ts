import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { JwtAuthGuard } from '@ci/common/guards';
import { extractBearerToken } from '@ci/common/guards/bearerToken';
import { HOMES_ORIGIN, SYNC_PATH } from '@ci/common/http/lanternQuay';
import config from '@ci/configuration';

import { lanternQuayOperation } from '../lanternQuay';
import { AuthService } from '../services/AuthService';
import { LanternQuayService } from '../services/LanternQuayService';

function grant(req: Request) {
  const value = /^Quay ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '');
  if (!value) {
    throw new UnauthorizedException();
  }

  return value[1];
}

@Controller()
export class LanternQuayController {
  constructor(
    private readonly auth: AuthService,
    private readonly jwt: JwtService,
    private readonly quay: LanternQuayService,
  ) {}

  @Post('lantern-quay/approve')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async approve(@Context() context: RequestContext, @Req() req: Request) {
    const { userId } = toServiceContext(context);
    const cookie = req.cookies?.[config.auth.cookies.sessionTokenName];
    const bearer = extractBearerToken(req.headers.authorization);
    if (!bearer || typeof cookie !== 'string') {
      throw new UnauthorizedException();
    }

    // JwtAuthGuard verified the bearer. Also require the live cookie for the
    // very same session. Never approve an account switch in a background tab.
    const sid = this.jwt.decode<{ sid?: string }>(bearer)?.sid;
    const session = await this.auth.resolveLiveSession(cookie);
    if (!session || session.userId !== userId || session.sessionId !== sid) {
      throw new UnauthorizedException();
    }

    if (req.headers['x-spatial-account'] !== userId) {
      throw new ForbiddenException('Memory account changed. Reconnect before continuing.');
    }

    return this.quay.approve(userId, session.sessionId);
  }

  /** Memory cancels an approval that never reached the waiting visitor. */
  @Post('lantern-quay/revoke')
  @HttpCode(200)
  revoke(@Req() req: Request) {
    return this.quay.sync(grant(req), { op: 'disconnect' });
  }

  @Post(SYNC_PATH)
  @HttpCode(200)
  sync(@Req() req: Request, @Body() body: unknown) {
    if (req.path !== SYNC_PATH || req.headers.origin !== HOMES_ORIGIN || req.headers.cookie) {
      throw new ForbiddenException();
    }

    const token = grant(req);
    const result = lanternQuayOperation.safeParse(body);
    if (!req.is('application/json') || !result.success) {
      throw new BadRequestException('Invalid Lantern Quay operation.');
    }

    return this.quay.sync(token, result.data);
  }
}
