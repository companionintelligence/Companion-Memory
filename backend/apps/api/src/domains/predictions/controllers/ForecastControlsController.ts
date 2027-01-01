import { Body, Controller, ForbiddenException, Get, Post, UseGuards } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { z } from 'zod/v3';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { FeatureService, forecastPatch, ForecastAccessService } from '@ci/common/feature';
import { JwtAuthGuard } from '@ci/common/guards';
import { ValidationPipe } from '@ci/common/pipes';

import { compareForecasts } from '../services/forecastComparison';
import { ForecastHistoryService } from '../services/ForecastHistoryService';

const rating = z
  .object({ id: z.string().uuid(), vote: z.enum(['useful', 'interruption', 'neither']) })
  .strict();

// An assistant key can never opt its owner into training or rate itself.
@UseGuards(JwtAuthGuard)
@Controller('forecast')
export class ForecastControlsController {
  constructor(
    private readonly access: ForecastAccessService,
    private readonly history: ForecastHistoryService,
    private readonly features: FeatureService,
    @InjectDataSource() private readonly database: DataSource,
  ) {}

  @Get('preferences')
  async read(@Context() context: RequestContext) {
    return this.access.preferences(toServiceContext(context).userId);
  }

  @Post('preferences')
  async update(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(forecastPatch)) patch: z.infer<typeof forecastPatch>,
  ) {
    return this.access.save(toServiceContext(context).userId, patch);
  }

  @Get('review')
  async review(@Context() context: RequestContext) {
    const owner = toServiceContext(context);
    const settings = await this.access.preferences(owner.userId);
    if (settings.paused || !(await this.features.isFeatureEnabled('hbpe'))) {
      throw new ForbiddenException();
    }

    const days = await this.history.getRecentDays(owner, 14);
    const [row] = await this.database.query(
      'SELECT forecast_feedback, forecast_last_shared_at, forecast_last_shared_with FROM ci.users WHERE id = $1 AND deleted_at IS NULL',
      [owner.userId],
    );
    if (!row) {
      throw new ForbiddenException();
    }

    const calendar = settings.calendar
      ? await this.database.query(
          `SELECT start_time AS starts, end_time AS ends, updated_at AS updated
       FROM ci.events
       WHERE user_id = $1 AND NOT is_deleted AND event_type IN ('calendar_event', 'meeting', 'appointment', 'event')
         AND NOT COALESCE(is_all_day, false) AND COALESCE(status, '') NOT IN ('cancelled', 'canceled')
         AND start_time >= now() - interval '9 days' AND start_time < now()
         AND end_time > start_time AND end_time < start_time + interval '1 day'`,
          [owner.userId],
        )
      : null;

    const current = await this.access.preferences(owner.userId);
    if (current.paused || (settings.calendar && !current.calendar)) {
      throw new ForbiddenException();
    }

    return {
      ...compareForecasts(days, calendar, row.forecast_feedback),
      lastShared: row.forecast_last_shared_at,
      lastSharedWith: row.forecast_last_shared_with,
    };
  }

  @Post('review')
  async rate(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(rating)) input: z.infer<typeof rating>,
  ) {
    const current = await this.review(context);
    // Only a receipt actually issued to this person can receive their vote.
    if (current.latest?.id !== input.id) {
      throw new ForbiddenException();
    }

    const [row] = await this.database.query(
      `WITH feedback AS (
        UPDATE ci.users SET forecast_feedback = forecast_feedback || jsonb_build_object($2::text, $3::text)
        WHERE id = $1 AND deleted_at IS NULL AND NOT forecast_preferences @> '{"paused": true}'
        RETURNING 1
      ) SELECT * FROM feedback`,
      [toServiceContext(context).userId, input.id, input.vote],
    );
    if (!row) {
      throw new ForbiddenException();
    }

    return this.review(context);
  }
}
