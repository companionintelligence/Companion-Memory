import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod/v3';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { FULL_CAPABILITY } from '@ci/common/decorators';
import {
  apiKeyCapabilityOf,
  type ApiKeyScopedRequest,
  isScopeLimitedApiKey,
  JwtOrApiKeyAuthGuard,
} from '@ci/common/guards';
import { ValidationPipe } from '@ci/common/pipes';

import { PortalRegistrationService } from '../services/PortalRegistrationService';
import { SIGN_IN_PROVENANCE } from '../types';
import { isSelfHostedDeviceId } from '../utils/applianceAudience';

/** The settings page the callback returns the browser to, with `?registration=<result>`. */
const SETTINGS_PAGE = '/settings/companion-account';

const startRegistrationSchema = z.object({
  url: z.string().max(2048).optional(),
  name: z.string().trim().max(80).optional(),
});

/** A query value given once, or undefined. */
function single(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * A signed-in person: a session, a Portal bearer with their authority here, or the key the phone or
 * desktop app signed them in with (after a Companion sign-in, Memory Desktop holds no other
 * credential). Not a key made for a tool or an installed app.
 */
function requireSignedInPerson(req: ApiKeyScopedRequest): void {
  if (req.apiKeyScopes === undefined) {
    return;
  }

  const signInKey =
    req.apiKeyManagedBy === SIGN_IN_PROVENANCE &&
    !isScopeLimitedApiKey(req) &&
    apiKeyCapabilityOf(req) === FULL_CAPABILITY;

  if (!signInKey) {
    throw new ForbiddenException('Sign in to Companion Memory to manage this. An API key cannot.');
  }
}

/**
 * `/portal-registration`: adding a Memory that no Hub installed to its owner's Companion account
 * (see {@link PortalRegistrationService}).
 */
@Controller('portal-registration')
export class PortalRegistrationController {
  constructor(private readonly registrations: PortalRegistrationService) {}

  @Post('start')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtOrApiKeyAuthGuard)
  async start(
    @Context() context: RequestContext,
    @Req() req: ApiKeyScopedRequest,
    @Body(new ValidationPipe(startRegistrationSchema)) input: { url?: string; name?: string },
    @Headers('origin') browserOrigin: string | undefined,
  ): Promise<{ redirectUrl: string }> {
    requireSignedInPerson(req);

    return this.registrations.start(toServiceContext(context).userId, input, browserOrigin);
  }

  /**
   * The Portal's answer, as a page load in whatever browser the person confirmed in. No sign-in:
   * the single-use state is the credential, and it names the user it was issued to.
   */
  @Get('callback')
  async callback(
    @Query('state') state: unknown,
    @Query('device_id') deviceId: unknown,
    @Query('error') error: unknown,
    @Query('token_algs') tokenAlgs: unknown,
    @Query('token_alg') tokenAlg: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.registrations.complete({
      state: single(state),
      deviceId: single(deviceId),
      error: single(error),
      tokenAlgs: single(tokenAlgs),
      tokenAlg: single(tokenAlg),
    });

    res.redirect(`${SETTINGS_PAGE}?registration=${result}`);
  }

  /**
   * `origin` is the page asking, so its address can be offered: a browser sends no `Origin` header
   * on a same-origin GET. `start` checks the header itself.
   */
  @Get()
  @UseGuards(JwtOrApiKeyAuthGuard)
  async status(
    @Context() context: RequestContext,
    @Req() req: ApiKeyScopedRequest,
    @Query('origin') origin: unknown,
  ) {
    requireSignedInPerson(req);

    return this.registrations.status(toServiceContext(context).userId, single(origin));
  }

  /** Forget this account's registration `device_id`, or all of them when none is named. */
  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtOrApiKeyAuthGuard)
  async remove(
    @Context() context: RequestContext,
    @Req() req: ApiKeyScopedRequest,
    @Query('device_id') deviceId: unknown,
  ): Promise<void> {
    requireSignedInPerson(req);

    // A value that is no id is refused, never read as "all of them".
    if (deviceId !== undefined && (typeof deviceId !== 'string' || !isSelfHostedDeviceId(deviceId))) {
      throw new BadRequestException('device_id is not a registration id');
    }

    await this.registrations.remove(toServiceContext(context).userId, deviceId);
  }
}
