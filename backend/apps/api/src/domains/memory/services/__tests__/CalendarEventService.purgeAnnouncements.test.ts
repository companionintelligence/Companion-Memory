import { Logger } from '@nestjs/common';

import type { UserServiceContext } from '@ci/common/context';
import { FileRemovedEvent } from '@ci/domains/files/events';

import { ContentRemovedEvent, EventRemovedEvent } from '../../events';
import { CalendarEventService } from '../CalendarEventService';
import type { PurgedEventAggregates } from '../eventPurge';
import { nothingWrapped } from '../wrappedFilePurge';

import { noopGraphDeltaWriter } from './harness/noopGraphDeltaWriter';

/**
 * `CalendarEventService.purge` announces what it removed once its transaction has committed. Deleting a
 * captured photo now calls it on every delete, so one announcement that fails must not stop the others
 * (HBPE's re-serialise, the other open calendars) or turn a purge that is done into an error.
 */
describe('CalendarEventService.purge, after the commit', () => {
  const context = { userId: 'user-1' } as UserServiceContext;
  const startA = new Date('2026-08-19T17:00:00Z');
  const startB = new Date('2026-08-20T09:00:00Z');

  let signalling: { send: jest.Mock };
  let hbpeNotify: { notifyEvents: jest.Mock };
  let liveChanges: { publish: jest.Mock };
  let errors: jest.SpyInstance;
  let service: CalendarEventService;

  function build(purged: PurgedEventAggregates): void {
    // The transaction is the database's part, covered by the integration suites: here it hands back what
    // a committed purge removed.
    const repo = { manager: { transaction: jest.fn(async () => purged) } };

    service = new CalendarEventService(
      repo as never,
      {} as never,
      signalling as never,
      {} as never,
      noopGraphDeltaWriter() as never,
      hbpeNotify as never,
      undefined,
      undefined,
      liveChanges as never,
    );
  }

  const removed: PurgedEventAggregates = {
    events: [
      { id: 'event-a', startTime: startA },
      { id: 'event-b', startTime: startB },
    ],
    contentIds: ['content-a'],
    files: { ...nothingWrapped(), wrappedFileIds: ['file-a'], fileIds: ['file-a'] },
  };

  beforeEach(() => {
    signalling = { send: jest.fn(async () => undefined) };
    hbpeNotify = { notifyEvents: jest.fn(async () => undefined) };
    liveChanges = { publish: jest.fn(async () => undefined) };
    errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errors.mockRestore();
  });

  it('makes every announcement when one removal notice fails, and still answers what it purged', async () => {
    signalling.send.mockImplementation(async (name: string, payload: { eventId?: string }) => {
      if (name === EventRemovedEvent && payload.eventId === 'event-a') {
        throw new Error('queue unavailable');
      }
    });
    build(removed);

    const result = await service.purge(context, ['event-a', 'event-b']);

    expect(result.eventIds).toEqual(['event-a', 'event-b']);
    expect(signalling.send.mock.calls).toEqual([
      [EventRemovedEvent, { eventId: 'event-a' }],
      [EventRemovedEvent, { eventId: 'event-b' }],
      [ContentRemovedEvent, { contentId: 'content-a' }],
      [FileRemovedEvent, { fileId: 'file-a' }],
    ]);
    expect(hbpeNotify.notifyEvents).toHaveBeenCalledWith('user-1', [startA, startB]);
    expect(liveChanges.publish).toHaveBeenCalledWith('user-1', 'calendar');
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain(`${EventRemovedEvent} event-a`);
    expect(String(errors.mock.calls[0][0])).toContain('queue unavailable');
  });

  it('still refreshes the calendars when HBPE cannot be told', async () => {
    hbpeNotify.notifyEvents.mockRejectedValue(new Error('hbpe down'));
    build(removed);

    await expect(service.purge(context, ['event-a', 'event-b'])).resolves.toMatchObject({
      eventIds: ['event-a', 'event-b'],
    });

    expect(liveChanges.publish).toHaveBeenCalledWith('user-1', 'calendar');
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('hbpe down');
  });

  it('answers without an error when the calendar refresh fails last', async () => {
    liveChanges.publish.mockRejectedValue(new Error('redis gone'));
    build(removed);

    await expect(service.purge(context, ['event-a', 'event-b'])).resolves.toMatchObject({
      eventIds: ['event-a', 'event-b'],
    });

    expect(signalling.send).toHaveBeenCalledTimes(4);
    expect(errors).toHaveBeenCalledTimes(1);
  });
});
