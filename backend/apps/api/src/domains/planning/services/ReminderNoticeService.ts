import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { type UserServiceContext } from '@ci/common/context';
import { CalendarEventService } from '@ci/domains/memory';

import { ReminderEntity } from '../entities/ReminderEntity';

import { TaskService } from './TaskService';

/** The text a reminder notification shows, fetched by the service worker (see `../reminderNotice.ts`). */
export interface ReminderNoticeText {
  title: string;
  body: string;
  /** Always `/plan` for now: no deep link to the specific task or block yet. */
  url: string;
}

/**
 * Reads a reminder's notification text for its owner. This used to be built at send time and put
 * in the push itself; since ADR 005 decision 5 the push carries none, and the service worker asks
 * for it here, through `ReminderNoticeController`.
 */
@Injectable()
export class ReminderNoticeService {
  constructor(
    @InjectRepository(ReminderEntity)
    private readonly reminders: Repository<ReminderEntity>,
    private readonly taskService: TaskService,
    private readonly calendarEventService: CalendarEventService,
  ) {}

  /** The text for `reminderId`, or null when `userId` holds no such reminder. */
  async textFor(userId: string, reminderId: string): Promise<ReminderNoticeText | null> {
    const reminder = await this.reminders.findOne({ where: { id: reminderId, userId } });

    if (!reminder) {
      return null;
    }

    const context = { userId } as UserServiceContext;

    if (reminder.taskId) {
      const task = await this.taskService.findById(context, reminder.taskId);

      return { title: 'Task reminder', body: task?.title || 'A task is due', url: '/plan' };
    }

    if (reminder.blockId) {
      const block = await this.calendarEventService.findById(context, reminder.blockId);

      return { title: 'Upcoming block', body: block?.title || 'A block is starting', url: '/plan' };
    }

    return null;
  }
}
