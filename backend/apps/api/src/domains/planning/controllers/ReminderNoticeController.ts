import { Controller, Get, Header, Headers, NotFoundException, Param } from '@nestjs/common';

import { FeatureService } from '@ci/common/feature';
import config from '@ci/configuration';

import { REMINDER_NOTICE_HEADER, verifyReminderNotice } from '../reminderNotice';
import { ReminderNoticeService, type ReminderNoticeText } from '../services/ReminderNoticeService';

/**
 * Where the PWA's service worker fetches a reminder's text after a push (ADR 005 decision 5; see
 * `../reminderNotice.ts`). The planning domain is otherwise GraphQL only; this one route is REST
 * because a service worker has no session it can send: the web app's session is an httpOnly
 * cookie that needs a CSRF header the worker cannot read.
 *
 * No login guard: the notice in `x-reminder-notice` is the credential. It names one reminder and
 * its owner, and expires in a week. Every refusal is the same `404`, so nothing tells a caller
 * whether a reminder exists.
 */
@Controller('reminders')
export class ReminderNoticeController {
  constructor(
    private readonly noticeService: ReminderNoticeService,
    private readonly featureService: FeatureService,
  ) {}

  @Get(':reminderId/notice')
  @Header('Cache-Control', 'private, no-store')
  async notice(
    @Param('reminderId') reminderId: string,
    @Headers(REMINDER_NOTICE_HEADER) notice: string | undefined,
  ): Promise<ReminderNoticeText> {
    const userId = verifyReminderNotice(config.auth.jwt.authTokenSecret, notice, reminderId);

    if (!userId || !(await this.featureService.isFeatureEnabled('planning.enabled'))) {
      throw new NotFoundException();
    }

    const text = await this.noticeService.textFor(userId, reminderId);

    if (!text) {
      throw new NotFoundException();
    }

    return text;
  }
}
