import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { z } from 'zod/v3';

import { Context, type RequestContext } from '@ci/common/context';
import { CAPTURE_SCOPE, RequireCapability, RequireScopes, WRITE_CAPABILITY } from '@ci/common/decorators';
import { JwtOrApiKeyAuthGuard, JwtOrPortalAuthGuard } from '@ci/common/guards';

import { serveSpaceMcp } from './SpaceMcp';
import { answer, SpaceError, SpaceStore } from './SpaceStore';

function identity(ctx: RequestContext) {
  if (!ctx.userId) {
    throw new UnauthorizedException();
  }

  return ctx.userId;
}

function secret(req: Request) {
  const value = req.headers.authorization?.match(/^Bearer (space_[a-zA-Z0-9_-]{43})$/);
  if (!value) {
    throw new UnauthorizedException();
  }

  return value[1]!;
}

async function handle<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof SpaceError) {
      const { status, message, currentRevision } = e;
      throw new HttpException(
        currentRevision === undefined ? message : { statusCode: status, message, currentRevision },
        status,
      );
    }

    if (e instanceof z.ZodError) {
      throw new HttpException('Invalid space request.', 400);
    }

    throw e;
  }
}

@Controller('spaces')
export class SpaceController {
  private readonly store: SpaceStore;

  constructor(@InjectDataSource() db: DataSource) {
    this.store = new SpaceStore(db);
  }

  // The Hub's capture key can append a reviewed snapshot. It cannot open the
  // library, read a published snapshot, share it or mint another credential.
  @Post('publish')
  @UseGuards(JwtOrApiKeyAuthGuard)
  @RequireScopes(CAPTURE_SCOPE)
  @RequireCapability(WRITE_CAPABILITY)
  publish(@Context() ctx: RequestContext, @Body() input: unknown) {
    return handle(() => this.store.publish(identity(ctx), input));
  }

  @Get()
  @UseGuards(JwtOrPortalAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  list(@Context() ctx: RequestContext) {
    return handle(() => this.store.list(identity(ctx)));
  }

  @Post(':id/ask')
  @UseGuards(JwtOrPortalAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  ask(@Context() ctx: RequestContext, @Param('id') space: string, @Body() input: unknown) {
    return handle(async () => answer(await this.store.read({ space, userId: identity(ctx) }), input));
  }

  @Post(':id/compare')
  @UseGuards(JwtOrPortalAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  compare(@Context() ctx: RequestContext, @Param('id') space: string, @Body() input: unknown) {
    return handle(() => this.store.compare(identity(ctx), space, input));
  }

  @Post(':id/preview')
  @HttpCode(200)
  @UseGuards(JwtOrPortalAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  preview(@Context() ctx: RequestContext, @Param('id') space: string, @Body() input: unknown) {
    return handle(() => this.store.preview(identity(ctx), space, input));
  }

  @Get(':id/viewer')
  @UseGuards(JwtOrPortalAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  viewer(
    @Context() ctx: RequestContext,
    @Param('id') space: string,
    @Headers('x-spatial-account') account: string | undefined,
  ) {
    const user = identity(ctx);
    // The current signed session is authoritative. A selection made before an
    // account change cannot be replayed against the new account.
    if (account !== user) {
      throw new ForbiddenException('Memory account changed. Reconnect before continuing.');
    }

    return handle(() => this.store.viewer(user, space));
  }

  @Post(':id/share')
  @UseGuards(JwtOrPortalAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  share(@Context() ctx: RequestContext, @Param('id') space: string, @Body() input: unknown) {
    return handle(() => this.store.share(identity(ctx), space, input));
  }

  @Get(':id/grants')
  @UseGuards(JwtOrPortalAuthGuard)
  @Header('Cache-Control', 'private, no-store')
  grants(@Context() ctx: RequestContext, @Param('id') space: string) {
    return handle(() => this.store.grants(identity(ctx), space));
  }

  @Delete(':id/grants/:grant')
  @UseGuards(JwtOrPortalAuthGuard)
  revoke(@Context() ctx: RequestContext, @Param('id') space: string, @Param('grant') grant: string) {
    return handle(() => this.store.revoke(identity(ctx), space, grant));
  }

  @Delete(':id/:revision')
  @UseGuards(JwtOrPortalAuthGuard)
  remove(@Context() ctx: RequestContext, @Param('id') space: string, @Param('revision') rev: string) {
    return handle(() => this.store.remove(identity(ctx), space, Number(rev)));
  }

  @Get('compass')
  @Header('Cache-Control', 'private, no-store')
  compass(@Req() req: Request) {
    return handle(() => this.store.compass(secret(req)));
  }

  @Get('mcp')
  stream() {
    throw new HttpException('Use Streamable HTTP POST.', 405);
  }

  @Post('mcp')
  @Header('Cache-Control', 'private, no-store')
  async mcp(@Req() req: Request, @Res() res: Response) {
    const token = secret(req);
    const load = () => this.store.read({ token, purpose: 'agent' });
    // No reusable MCP session or transport. Check expiry on every RPC including tools/list.
    const current = await load().catch((e) => {
      if (e instanceof SpaceError) {
        throw new UnauthorizedException();
      }

      throw e;
    });

    return serveSpaceMcp(req, res, load, current);
  }
}
