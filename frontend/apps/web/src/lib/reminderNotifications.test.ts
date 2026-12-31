import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ schedule: vi.fn(), cancel: vi.fn(), permitted: vi.fn() }));
vi.mock('@ci/common', () => ({
  scheduleLocalNotification: native.schedule,
  cancelLocalNotification: native.cancel,
  hasNotificationPermission: native.permitted,
  isNativePlatform: () => true,
}));

import {
  cancelDeviceReminder,
  clearDeviceReminders,
  reconcileDeviceReminders,
  reminderNotificationId,
  renewDeviceReminders,
  scheduleDeviceReminder,
} from './reminderNotifications';

const future = () => new Date(Date.now() + 3_600_000).toISOString();
const key = (user: string) => 'ci.memory.local-reminders.v1:' + user;

beforeEach(() => {
  localStorage.clear();
  native.schedule.mockReset().mockResolvedValue(true);
  native.cancel.mockReset().mockResolvedValue(true);
  native.permitted.mockReset().mockResolvedValue(true);
});

describe('phone reminder reconciliation', () => {
  it('records only schedules the native OS accepted and refuses past dates', async () => {
    expect(await scheduleDeviceReminder('owner', { id: 'past', at: '2000-01-01', title: 'Past' })).toBe(
      false,
    );
    native.schedule.mockResolvedValueOnce(false);
    expect(await scheduleDeviceReminder('owner', { id: 'r1', at: future(), title: 'Task' })).toBe(false);
    expect(localStorage.getItem(key('owner'))).toBeNull();
    expect(await scheduleDeviceReminder('owner', { id: 'r1', at: future(), title: 'Task' })).toBe(true);
    expect(JSON.parse(localStorage.getItem(key('owner'))!)).toHaveLength(1);
    expect(native.schedule).toHaveBeenLastCalledWith(
      'Task reminder',
      'Task',
      expect.objectContaining({ id: reminderNotificationId('r1'), at: expect.any(Date) }),
    );
  });

  it('cancels remote removals for this account and retains failed cancellations for retry', async () => {
    await scheduleDeviceReminder('owner', { id: 'keep', at: future(), title: 'Keep' });
    await scheduleDeviceReminder('owner', { id: 'remove', at: future(), title: 'Remove' });
    await scheduleDeviceReminder('another', { id: 'other', at: future(), title: 'Other' });
    native.cancel.mockResolvedValueOnce(false);
    expect(await reconcileDeviceReminders('owner', new Set(['keep']))).toBe(false);
    expect(JSON.parse(localStorage.getItem(key('owner'))!)).toHaveLength(2);
    expect(await reconcileDeviceReminders('owner', new Set(['keep']))).toBe(true);
    expect(JSON.parse(localStorage.getItem(key('owner'))!).map((row: { id: string }) => row.id)).toEqual([
      'keep',
    ]);
    expect(JSON.parse(localStorage.getItem(key('another'))!)).toHaveLength(1);
    expect(native.cancel).toHaveBeenCalledTimes(2);
  });

  it('replaces a local schedule consistently and cancellation clears its receipt', async () => {
    await scheduleDeviceReminder('owner', { id: 'r1', at: future(), title: 'Old' });
    await scheduleDeviceReminder('owner', { id: 'r1', at: future(), title: 'Edited' });
    expect(JSON.parse(localStorage.getItem(key('owner'))!)).toEqual([
      expect.objectContaining({ id: 'r1', title: 'Edited' }),
    ]);
    expect(await cancelDeviceReminder('owner', 'r1')).toBe(true);
    expect(JSON.parse(localStorage.getItem(key('owner'))!)).toEqual([]);
  });
});

describe('identity cleanup', () => {
  it('clears alarms across remembered accounts while retaining failed cancellations for a retry', async () => {
    await scheduleDeviceReminder('old-owner', { id: 'old', at: future(), title: 'Private old task' });
    await scheduleDeviceReminder('current-owner', { id: 'current', at: future(), title: 'Current task' });
    native.cancel.mockResolvedValueOnce(false);

    expect(await clearDeviceReminders()).toBe(false);
    expect(JSON.parse(localStorage.getItem(key('old-owner'))!)).toHaveLength(1);
    expect(localStorage.getItem(key('current-owner'))).toBeNull();
    expect(await clearDeviceReminders()).toBe(true);
    expect(localStorage.getItem(key('old-owner'))).toBeNull();
  });
});

describe('signing out while a reminder is being added', () => {
  it('waits for the new alarm and removes it too', async () => {
    let added = () => {};

    native.schedule.mockImplementation(() => new Promise((resolve) => (added = () => resolve(true))));

    const adding = scheduleDeviceReminder('owner', { id: 'new', at: future(), title: 'Private task' });
    const clearing = clearDeviceReminders();
    await vi.waitFor(() => expect(native.schedule).toHaveBeenCalled());
    // Time for the removal to go as far as it can while the alarm is being set.
    await new Promise((resolve) => setTimeout(resolve, 0));
    added();

    expect(await adding).toBe(true);
    expect(await clearing).toBe(true);
    expect(native.cancel).toHaveBeenCalledWith(reminderNotificationId('new'));
    expect(localStorage.getItem(key('owner'))).toBeNull();
  });
});

describe('setting the alarms again', () => {
  it('sets coming reminders with their page and leaves past ones alone', async () => {
    await scheduleDeviceReminder('owner', { id: 'coming', at: future(), title: 'Coming' });
    localStorage.setItem(
      key('another'),
      JSON.stringify([{ id: 'past', at: '2000-01-01T00:00:00Z', title: 'Past' }]),
    );
    native.schedule.mockClear();

    await renewDeviceReminders();

    expect(native.schedule).toHaveBeenCalledTimes(1);
    expect(native.schedule).toHaveBeenCalledWith('Task reminder', 'Coming', {
      id: reminderNotificationId('coming'),
      at: expect.any(Date),
      path: '/plan',
    });
  });

  it('does nothing without the notification permission, so nobody is asked out of the blue', async () => {
    await scheduleDeviceReminder('owner', { id: 'r1', at: future(), title: 'Task' });
    native.schedule.mockClear();
    native.permitted.mockResolvedValue(false);

    await renewDeviceReminders();

    expect(native.schedule).not.toHaveBeenCalled();
  });

  it('does not bring back a reminder that is being removed at the same moment', async () => {
    await scheduleDeviceReminder('owner', { id: 'r1', at: future(), title: 'Private task' });
    native.schedule.mockClear();
    let removed = () => {};

    native.cancel.mockImplementation(() => new Promise((resolve) => (removed = () => resolve(true))));

    const clearing = clearDeviceReminders();
    const renewing = renewDeviceReminders();
    await vi.waitFor(() => expect(native.cancel).toHaveBeenCalled());
    // Time for the renewal to go as far as it can while the alarm is being removed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    removed();

    expect(await clearing).toBe(true);
    await renewing;
    expect(native.schedule).not.toHaveBeenCalled();
  });
});
