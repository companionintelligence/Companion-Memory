import {
  Body,
  Controller,
  Delete,
  type ExecutionContext,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { z } from 'zod/v3';

import { Context, ContextService, type RequestContext, toServiceContext } from '@ci/common/context';
import { JwtOrPortalAuthGuard } from '@ci/common/guards/JwtOrPortalAuthGuard';
import {
  PORTAL_TOKEN_VERIFIER,
  type PortalPrincipal,
  type PortalTokenVerifier,
} from '@ci/common/guards/PortalTokenVerifier';
import { ValidationPipe } from '@ci/common/pipes';

import { SpatialTwinService } from '../services/SpatialTwinService';
import { activityOrigin, removeTwin, saveTwin, type SaveTwin } from '../spatialTwin';

const session = Reflector.createDecorator<boolean>();
const noStore = () => Header('Cache-Control', 'private, no-store');

// Keep the installed release's JWT and Portal verifier. Reject limited,
// delegated and legacy Portal principals, API keys and account switches.
@Injectable()
class SpatialTwinGuard extends JwtOrPortalAuthGuard {
  constructor(
    @Inject(PORTAL_TOKEN_VERIFIER) verifier: PortalTokenVerifier,
    private readonly reflector: Reflector,
  ) {
    super(verifier);
  }

  protected override admits(principal: PortalPrincipal) {
    return principal.admin && super.admits(principal);
  }

  override async canActivate(context: ExecutionContext) {
    if (!(await super.canActivate(context))) {
      return false;
    }

    const account = ContextService.getUserId();
    const supplied = this.getRequest(context).headers['x-spatial-account'];
    const handshake = this.reflector.get(session, context.getHandler());
    if (!account || (supplied !== account && !(handshake && supplied === undefined))) {
      throw new ForbiddenException();
    }

    return true;
  }
}

@Controller('v1/spatial')
@UseGuards(SpatialTwinGuard)
export class SpatialTwinController {
  constructor(private readonly twins: SpatialTwinService) {}

  @Get('twin-session')
  @session(true)
  @noStore()
  handshake(@Context() ctx: RequestContext) {
    return {
      version: 1,
      accountId: toServiceContext(ctx).userId,
      canTwins: true,
      // Handoffs stay off until the operator configures the trusted Scan origin.
      scanOrigin: activityOrigin(process.env.CI_ACTIVITY_SCAN_ORIGIN),
    };
  }

  @Get('activities/twins')
  @noStore()
  list(@Context() ctx: RequestContext) {
    return this.twins.twins(toServiceContext(ctx));
  }

  @Post('activities/twins')
  @HttpCode(200)
  @noStore()
  save(@Context() ctx: RequestContext, @Body(new ValidationPipe(saveTwin)) input: SaveTwin) {
    return this.twins.saveTwin(toServiceContext(ctx), input);
  }

  @Delete('activities/twins/:id')
  @noStore()
  remove(
    @Context() ctx: RequestContext,
    @Param('id', new ValidationPipe(z.string().uuid())) id: string,
    @Query(new ValidationPipe(removeTwin)) input: z.infer<typeof removeTwin>,
  ) {
    return this.twins.removeTwin(toServiceContext(ctx), id, input.version);
  }
}
