import { type INestApplication, NotFoundException } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { FeatureService } from '@ci/common/feature';
import { IdFormatGuard } from '@ci/common/guards';
import config from '@ci/configuration';
import { signCompanionLink } from '@ci/domains/auth/utils/companionLink';

import { ReminderNoticeController } from '../controllers/ReminderNoticeController';
import { REMINDER_NOTICE_TTL_MS, signReminderNotice, verifyReminderNotice } from '../reminderNotice';
import { ReminderNoticeService } from '../services/ReminderNoticeService';

const SECRET = 'test-secret-for-reminder-notices';
const REMINDER = '00000000-0000-4000-8000-0000000000a1';
const OTHER_REMINDER = '00000000-0000-4000-8000-0000000000b2';
const USER = '00000000-0000-4000-8000-0000000000c3';

describe('reminder notices', () => {
  const now = Date.UTC(2026, 11, 21, 12);

  it('names the owner of the reminder it was made for', () => {
    expect(verifyReminderNotice(SECRET, signReminderNotice(SECRET, REMINDER, USER, now), REMINDER, now)).toBe(
      USER,
    );
  });

  it('is refused for another reminder', () => {
    expect(
      verifyReminderNotice(SECRET, signReminderNotice(SECRET, REMINDER, USER, now), OTHER_REMINDER, now),
    ).toBeNull();
  });

  it('works for a week and no longer', () => {
    const notice = signReminderNotice(SECRET, REMINDER, USER, now);

    expect(verifyReminderNotice(SECRET, notice, REMINDER, now + REMINDER_NOTICE_TTL_MS - 1)).toBe(USER);
    expect(verifyReminderNotice(SECRET, notice, REMINDER, now + REMINDER_NOTICE_TTL_MS)).toBeNull();
  });

  it('is refused under another secret, or changed in any way', () => {
    const notice = signReminderNotice(SECRET, REMINDER, USER, now);
    const [body, tag] = notice.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ r: REMINDER, u: 'someone-else', e: now + 1000 })).toString(
      'base64url',
    );
    const flipped = `${tag.slice(0, -2)}${tag.endsWith('AA') ? 'AB' : 'AA'}`;

    expect(verifyReminderNotice('another-secret', notice, REMINDER, now)).toBeNull();
    expect(verifyReminderNotice(SECRET, `${forged}.${tag}`, REMINDER, now)).toBeNull();
    expect(verifyReminderNotice(SECRET, `${body}.${flipped}`, REMINDER, now)).toBeNull();
    expect(verifyReminderNotice(SECRET, `${notice}.extra`, REMINDER, now)).toBeNull();
  });

  it('refuses anything that is not a notice', () => {
    for (const value of [undefined, null, 42, '', '.', 'abc', 'a.b', 'x'.repeat(600)]) {
      expect(verifyReminderNotice(SECRET, value, REMINDER, now)).toBeNull();
    }
  });

  it('does not accept another token the API signs with the same secret', () => {
    const companionLink = signCompanionLink(SECRET, USER, 'session-token', now);

    expect(verifyReminderNotice(SECRET, companionLink, REMINDER, now)).toBeNull();
  });
});

describe('ReminderNoticeService', () => {
  function serviceWith(reminder: Record<string, unknown> | null, titles: { task?: string; block?: string }) {
    const reminders = { findOne: jest.fn(async () => reminder) };
    const taskService = {
      findById: jest.fn(async () => (titles.task === undefined ? null : { title: titles.task })),
    };
    const calendarEventService = {
      findById: jest.fn(async () => (titles.block === undefined ? null : { title: titles.block })),
    };
    const service = new ReminderNoticeService(
      reminders as never,
      taskService as never,
      calendarEventService as never,
    );

    return { service, reminders, taskService, calendarEventService };
  }

  it("gives a task reminder its task's title, looked up as the owner", async () => {
    const { service, reminders, taskService } = serviceWith(
      { id: REMINDER, userId: USER, taskId: 'task-1', blockId: null },
      { task: 'Call the dentist' },
    );

    await expect(service.textFor(USER, REMINDER)).resolves.toEqual({
      title: 'Task reminder',
      body: 'Call the dentist',
      url: '/plan',
    });
    expect(reminders.findOne).toHaveBeenCalledWith({ where: { id: REMINDER, userId: USER } });
    expect(taskService.findById).toHaveBeenCalledWith({ userId: USER }, 'task-1');
  });

  it("gives a block reminder its block's title", async () => {
    const { service, calendarEventService } = serviceWith(
      { id: REMINDER, userId: USER, taskId: null, blockId: 'event-1' },
      { block: 'Standup' },
    );

    await expect(service.textFor(USER, REMINDER)).resolves.toEqual({
      title: 'Upcoming block',
      body: 'Standup',
      url: '/plan',
    });
    expect(calendarEventService.findById).toHaveBeenCalledWith({ userId: USER }, 'event-1');
  });

  it('falls back to plain words when the task or block has gone', async () => {
    await expect(
      serviceWith({ id: REMINDER, userId: USER, taskId: 'task-1', blockId: null }, {}).service.textFor(
        USER,
        REMINDER,
      ),
    ).resolves.toMatchObject({ body: 'A task is due' });
    await expect(
      serviceWith({ id: REMINDER, userId: USER, taskId: null, blockId: 'event-1' }, {}).service.textFor(
        USER,
        REMINDER,
      ),
    ).resolves.toMatchObject({ body: 'A block is starting' });
  });

  it('gives nothing when the owner holds no such reminder', async () => {
    await expect(serviceWith(null, { task: 'x' }).service.textFor(USER, REMINDER)).resolves.toBeNull();
  });
});

describe('ReminderNoticeController', () => {
  const secret = config.auth.jwt.authTokenSecret;
  const TEXT = { title: 'Task reminder', body: 'Call the dentist', url: '/plan' };

  function controllerWith(text: typeof TEXT | null = TEXT, planningEnabled = true) {
    const noticeService = { textFor: jest.fn(async () => text) };
    const featureService = { isFeatureEnabled: jest.fn(async () => planningEnabled) };
    const controller = new ReminderNoticeController(noticeService as never, featureService as never);

    return { controller, noticeService, featureService };
  }

  it('returns the text for a genuine notice, read as the owner it names', async () => {
    const { controller, noticeService, featureService } = controllerWith();

    await expect(controller.notice(REMINDER, signReminderNotice(secret, REMINDER, USER))).resolves.toEqual(
      TEXT,
    );
    expect(noticeService.textFor).toHaveBeenCalledWith(USER, REMINDER);
    expect(featureService.isFeatureEnabled).toHaveBeenCalledWith('planning.enabled');
  });

  it('answers 404, reading nothing, with no notice, a bad one or one for another reminder', async () => {
    for (const notice of [
      undefined,
      'nonsense',
      signReminderNotice('another-secret', REMINDER, USER),
      signReminderNotice(secret, OTHER_REMINDER, USER),
    ]) {
      const { controller, noticeService } = controllerWith();

      await expect(controller.notice(REMINDER, notice)).rejects.toBeInstanceOf(NotFoundException);
      expect(noticeService.textFor).not.toHaveBeenCalled();
    }
  });

  it('answers 404 when planning is off, or the reminder is gone', async () => {
    const notice = signReminderNotice(secret, REMINDER, USER);

    await expect(controllerWith(TEXT, false).controller.notice(REMINDER, notice)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(controllerWith(null).controller.notice(REMINDER, notice)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('GET /reminders/:reminderId/notice over HTTP', () => {
  const secret = config.auth.jwt.authTokenSecret;
  const TEXT = { title: 'Task reminder', body: 'Call the dentist', url: '/plan' };
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ReminderNoticeController],
      providers: [
        { provide: APP_GUARD, useClass: IdFormatGuard },
        { provide: ReminderNoticeService, useValue: { textFor: async () => TEXT } },
        { provide: FeatureService, useValue: { isFeatureEnabled: async () => true } },
      ],
    }).compile();

    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers a genuine notice with no session at all, and is never cached', async () => {
    const response = await request(app.getHttpServer())
      .get(`/reminders/${REMINDER}/notice`)
      .set('x-reminder-notice', signReminderNotice(secret, REMINDER, USER))
      .expect(200);

    expect(response.body).toEqual(TEXT);
    expect(response.headers['cache-control']).toBe('private, no-store');
  });

  it('answers 404 without the header, or with the notice in the query string', async () => {
    const notice = signReminderNotice(secret, REMINDER, USER);

    await request(app.getHttpServer()).get(`/reminders/${REMINDER}/notice`).expect(404);
    await request(app.getHttpServer())
      .get(`/reminders/${REMINDER}/notice`)
      .query({ 'x-reminder-notice': notice })
      .expect(404);
  });
});
