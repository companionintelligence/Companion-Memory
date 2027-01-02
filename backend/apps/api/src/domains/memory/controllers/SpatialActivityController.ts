import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod/v3';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { SpatialOperation, SpatialVisitGuard } from '@ci/common/guards/SpatialVisitGuard';
import { ValidationPipe } from '@ci/common/pipes';

import { SpatialActivityService } from '../services/SpatialActivityService';
import {
  activityId,
  activitySource,
  activityVisit,
  createActivity,
  activityAction,
  type ActivityAction,
  type ActivitySource,
  type ActivityVisit,
  type CreateActivity,
} from '../spatialActivity';
import { saveTwin, removeTwin, type SaveTwin } from '../spatialTwin';
import { spatialId, spatialRevision } from '../spatialVisit';

const noStore = () => Header('Cache-Control', 'private, no-store');
const withdrawal = z
  .object({
    revision: z
      .string()
      .regex(/^[1-9]\d{0,9}$/)
      .transform(Number)
      .pipe(spatialRevision),
  })
  .strict();

@Controller('v1/spatial/activities')
@UseGuards(SpatialVisitGuard)
export class SpatialActivityController {
  constructor(private readonly activities: SpatialActivityService) {}

  @Get()
  @SpatialOperation('activity')
  @noStore()
  list(@Context() ctx: RequestContext) {
    return this.activities.list(toServiceContext(ctx));
  }

  @Post()
  @HttpCode(200)
  @SpatialOperation('activity')
  @noStore()
  create(@Context() ctx: RequestContext, @Body(new ValidationPipe(createActivity)) input: CreateActivity) {
    return this.activities.create(toServiceContext(ctx), input);
  }

  @Get('twins')
  @SpatialOperation('activity')
  @noStore()
  twins(@Context() ctx: RequestContext) {
    return this.activities.twins(toServiceContext(ctx));
  }

  @Post('twins')
  @HttpCode(200)
  @SpatialOperation('activity')
  @noStore()
  saveTwin(@Context() ctx: RequestContext, @Body(new ValidationPipe(saveTwin)) input: SaveTwin) {
    return this.activities.saveTwin(toServiceContext(ctx), input);
  }

  @Delete('twins/:id')
  @SpatialOperation('activity')
  @noStore()
  removeTwin(
    @Context() ctx: RequestContext,
    @Param('id', new ValidationPipe(activityId)) id: string,
    @Query(new ValidationPipe(removeTwin)) input: z.infer<typeof removeTwin>,
  ) {
    return this.activities.removeTwin(toServiceContext(ctx), id, input.version);
  }

  @Get('task-ids')
  @SpatialOperation('activity')
  @noStore()
  taskIds(@Context() ctx: RequestContext) {
    return this.activities.taskIds(toServiceContext(ctx));
  }

  @Post('preview')
  @HttpCode(200)
  @SpatialOperation('activity')
  @noStore()
  preview(@Context() ctx: RequestContext, @Body(new ValidationPipe(activitySource)) source: ActivitySource) {
    return this.activities.preview(toServiceContext(ctx), source);
  }

  @Get('sources')
  @SpatialOperation('activity')
  @noStore()
  sources(@Context() ctx: RequestContext) {
    return this.activities.sources(toServiceContext(ctx));
  }

  @Post('sources')
  @HttpCode(200)
  @SpatialOperation('activity')
  @noStore()
  publish(@Context() ctx: RequestContext, @Body(new ValidationPipe(activityVisit)) input: ActivityVisit) {
    return this.activities.publish(toServiceContext(ctx), input);
  }

  @Delete('sources/:visit')
  @SpatialOperation('activity')
  @noStore()
  withdraw(
    @Context() ctx: RequestContext,
    @Param('visit', new ValidationPipe(spatialId)) visit: string,
    @Query(new ValidationPipe(withdrawal)) input: z.infer<typeof withdrawal>,
  ) {
    return this.activities.withdraw(toServiceContext(ctx), visit, input.revision);
  }

  @Post(':id/action')
  @HttpCode(200)
  @SpatialOperation('activity')
  @noStore()
  act(
    @Context() ctx: RequestContext,
    @Param('id', new ValidationPipe(activityId)) id: string,
    @Body(new ValidationPipe(activityAction)) input: ActivityAction,
  ) {
    return this.activities.act(toServiceContext(ctx), id, input);
  }
}
