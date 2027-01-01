import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { z } from 'zod/v3';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import {
  SpatialOperation,
  type SpatialRequest,
  SpatialVisitGuard,
} from '@ci/common/guards/SpatialVisitGuard';
import { ValidationPipe } from '@ci/common/pipes';

import { answerRoomQuestion, roomQuestion } from '../roomQuestions';
import { SpatialActivityService } from '../services/SpatialActivityService';
import { SpatialVisitService } from '../services/SpatialVisitService';
import { activityOrigin, activityVisit, type ActivityVisit } from '../spatialActivity';
import { designRead, designSave, type DesignRequest } from '../spatialDesign';
import {
  dialogueAppend,
  dialogueClear,
  dialoguePlans,
  dialogueRead,
  type DialogueRequest,
} from '../spatialDialogue';
import { reviewHandle, reviewSelection, SpatialReviews } from '../spatialReview';
import { roomRead, roomSave, type RoomRequest } from '../spatialRoom';
import {
  spatialId,
  spatialRevision,
  spatialVisitSchema,
  uploadOnly,
  type SpatialVisit,
} from '../spatialVisit';

const pair = z
  .object({
    schema: z.literal('companion.visits.v1'),
    visits: z.tuple([spatialVisitSchema, spatialVisitSchema]),
  })
  .strict();
const positiveInt = z
  .string()
  .max(10)
  .regex(/^[1-9]\d*$/)
  .transform(Number);
const page = z
  .object({
    limit: positiveInt.pipe(z.number().int().min(1).max(50)).default('20'),
    cursor: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    placeId: spatialId.optional(),
    roomId: spatialId.optional(),
    summary: z.enum(['1', '2']).optional(),
  })
  .strict();
const comparison = z.object({ before: spatialId, after: spatialId }).strict();
const withdrawal = z.object({ revision: positiveInt.pipe(spatialRevision) }).strict();
const ask = roomQuestion
  .merge(comparison)
  .extend({ beforeRevision: spatialRevision, afterRevision: spatialRevision })
  .strict();
const noStore = () => Header('Cache-Control', 'private, no-store');

// Reuse the existing owner-only guard policy for all review operations.
// A history permission must never be allowed to open or renew a review.
function reviewOwner(context: RequestContext, request: SpatialRequest) {
  if (request.spatialAccess !== 'owner') {
    throw new ForbiddenException();
  }

  return toServiceContext(context);
}

@Controller('v1/spatial')
@UseGuards(SpatialVisitGuard)
export class SpatialVisitController {
  private readonly reviews: SpatialReviews;

  constructor(
    private readonly visits: SpatialVisitService,
    private readonly modules?: ModuleRef,
    private readonly activities?: SpatialActivityService,
  ) {
    this.reviews = new SpatialReviews(visits);
  }

  @Get('session')
  @SpatialOperation('session')
  @noStore()
  async session(@Context() context: RequestContext, @Req() request: SpatialRequest) {
    const access = request.spatialAccess;

    return {
      version: 1,
      accountId: toServiceContext(context).userId,
      canRead: access === 'owner' || access === 'history',
      canSummarize: access === 'owner' || access === 'history',
      timedSummaries: access === 'owner' || access === 'history',
      canWrite: access === 'owner' || access === 'capture',
      canAsk: access === 'owner',
      ...(access === 'owner' && { canDialogue: true }),
      ...(access === 'owner' &&
        this.activities && {
          canTwins: true,
          scanOrigin: activityOrigin(process.env.CI_ACTIVITY_SCAN_ORIGIN),
        }),
      ...(access === 'owner' &&
        (await this.activities?.enabled()) && {
          canActivities: true,
          avatarOrigin: activityOrigin(process.env.CI_ACTIVITY_AVATAR_ORIGIN),
          compassOrigin: activityOrigin(process.env.CI_ACTIVITY_COMPASS_ORIGIN),
        }),
    };
  }

  @Post('visits')
  @SpatialOperation('publish')
  @HttpCode(200)
  @noStore()
  publish(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(z.union([spatialVisitSchema, activityVisit])))
    visit: SpatialVisit | ActivityVisit,
    @Req() request: SpatialRequest,
  ) {
    if ('simulated' in visit) {
      if (!this.activities) {
        throw new ForbiddenException();
      }

      return this.activities.publish(reviewOwner(context, request), visit);
    }

    return this.visits.publish(toServiceContext(context), visit);
  }

  @Post('pair')
  @SpatialOperation('publish')
  @HttpCode(200)
  @noStore()
  publishPair(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(pair)) input: z.infer<typeof pair>,
  ) {
    return this.visits.publishPair(toServiceContext(context), input.visits);
  }

  @Get('visits')
  @SpatialOperation('read')
  @noStore()
  list(@Context() context: RequestContext, @Query(new ValidationPipe(page)) input: z.infer<typeof page>) {
    return this.visits.list(toServiceContext(context), input);
  }

  // An opaque Scan identifier, not a UUID column.
  @Get('visits/:visit')
  @SpatialOperation('read')
  @noStore()
  get(@Context() context: RequestContext, @Param('visit', new ValidationPipe(spatialId)) visit: string) {
    return this.visits.get(toServiceContext(context), visit);
  }

  @Get('compare')
  @SpatialOperation('read')
  @noStore()
  compare(
    @Context() context: RequestContext,
    @Query(new ValidationPipe(comparison)) input: z.infer<typeof comparison>,
  ) {
    return this.visits.compare(toServiceContext(context), input.before, input.after);
  }

  @Post('review')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  review(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(reviewSelection)) selection: z.infer<typeof reviewSelection>,
  ) {
    return this.reviews.open(reviewOwner(context, request), selection);
  }

  @Post('review/check')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  checkReview(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(reviewHandle)) handle: z.infer<typeof reviewHandle>,
  ) {
    return this.reviews.check(reviewOwner(context, request), handle);
  }

  @Post('review/close')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  closeReview(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(reviewHandle)) handle: z.infer<typeof reviewHandle>,
  ) {
    return this.reviews.close(reviewOwner(context, request), handle);
  }

  private dialogue(context: RequestContext, request: SpatialRequest, input: DialogueRequest) {
    const owner = reviewOwner(context, request);

    return this.visits.dialogue(owner, input, this.reviews.dialogueAccess(owner, input));
  }

  @Post('dialogue/read')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  readDialogue(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(dialogueRead)) input: z.infer<typeof dialogueRead>,
  ) {
    return this.dialogue(context, request, input);
  }

  @Post('dialogue/append')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  appendDialogue(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(dialogueAppend)) input: z.infer<typeof dialogueAppend>,
  ) {
    return this.dialogue(context, request, input);
  }

  @Post('dialogue/clear')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  clearDialogue(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(dialogueClear)) input: z.infer<typeof dialogueClear>,
  ) {
    return this.dialogue(context, request, input);
  }

  @Post('dialogue/plans')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  saveDialoguePlans(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(dialoguePlans)) input: z.infer<typeof dialoguePlans>,
  ) {
    return this.dialogue(context, request, input);
  }

  private design(context: RequestContext, request: SpatialRequest, input: DesignRequest) {
    const owner = reviewOwner(context, request);

    return this.visits.design(owner, input, this.reviews.dialogueAccess(owner, input, 'design'));
  }

  @Post('dialogue/design-read')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  readDesign(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(designRead)) input: z.infer<typeof designRead>,
  ) {
    return this.design(context, request, input);
  }

  @Post('dialogue/design-save')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  saveDesign(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(designSave)) input: z.infer<typeof designSave>,
  ) {
    return this.design(context, request, input);
  }

  private room(context: RequestContext, request: SpatialRequest, input: RoomRequest) {
    const owner = reviewOwner(context, request);

    return this.visits.room(owner, input, this.reviews.dialogueAccess(owner, input, 'room'));
  }

  @Post('dialogue/room-read')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  readRoom(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(roomRead)) input: z.infer<typeof roomRead>,
  ) {
    return this.room(context, request, input);
  }

  @Post('dialogue/room-save')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  saveRoom(
    @Context() context: RequestContext,
    @Req() request: SpatialRequest,
    @Body(new ValidationPipe(roomSave)) input: z.infer<typeof roomSave>,
  ) {
    return this.room(context, request, input);
  }

  @Post('ask')
  @HttpCode(200)
  @SpatialOperation('ask')
  @noStore()
  ask(@Context() context: RequestContext, @Body(new ValidationPipe(ask)) input: z.infer<typeof ask>) {
    return answerRoomQuestion(this.modules, context, input, async () => {
      const { before, after, changes } = await this.visits.compare(
        toServiceContext(context),
        input.before,
        input.after,
      );
      if (input.beforeRevision !== before.revision || input.afterRevision !== after.revision) {
        throw new NotFoundException();
      }

      // v1 carries upload-time provenance in the room name. The model sees
      // only the projected facts and cannot distinguish upload order from
      // capture order. Check both stored records before projecting anything.
      if ([before, after].some(uploadOnly)) {
        throw new BadRequestException('Upload times cannot establish scan order. Use the on-device guide.');
      }

      // Preserve the existing confirmation, alignment and measurement error rules.
      return changes.map(({ objectId, label, status, distanceM }) => ({
        id: objectId,
        label,
        status,
        distanceM,
      }));
    });
  }

  @Delete('visits/:visit')
  @SpatialOperation('withdraw')
  @noStore()
  withdraw(
    @Context() context: RequestContext,
    @Param('visit', new ValidationPipe(spatialId)) visit: string,
    @Query(new ValidationPipe(withdrawal)) input: z.infer<typeof withdrawal>,
  ) {
    return this.visits.withdraw(toServiceContext(context), visit, input.revision);
  }
}
