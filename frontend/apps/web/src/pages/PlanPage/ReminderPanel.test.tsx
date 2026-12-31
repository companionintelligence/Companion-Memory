import { MockedProvider } from '@apollo/client/testing/react';
import { fireEvent, render, screen } from '@testing-library/react';
import { parse } from 'graphql';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { reminderNotificationId } from '@/lib/reminderNotifications';

import { GET_REMINDERS, ReminderPanel } from './ReminderPanel';

const native = vi.hoisted(() => ({
  schedule: vi.fn(),
  cancel: vi.fn(),
  exact: vi.fn(),
  openSettings: vi.fn(),
}));
vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  isNativePlatform: () => true,
  scheduleLocalNotification: native.schedule,
  cancelLocalNotification: native.cancel,
  canScheduleExactNotifications: native.exact,
  hasNotificationPermission: async () => true,
  openExactNotificationSettings: native.openSettings,
  requestNotificationPermission: async () => true,
}));
vi.mock('@/hooks', () => ({ useCurrentUser: () => ({ user: { id: 'owner' } }) }));

const CONFIRM = parse(
  'mutation PlanConfirmDeviceReminder($id: ID!) { confirmReminderDeviceSchedule(id: $id) { id status } }',
);
const CREATE = parse(
  'mutation PlanCreateReminder($input: CreateReminderInput!) { createReminder(input: $input) { success reminder { id fireAt status deliveryMode } } }',
);
const FIRE_AT = '2099-01-01T09:00';

beforeEach(() => {
  localStorage.clear();
  native.schedule.mockReset().mockResolvedValue(true);
  native.cancel.mockReset().mockResolvedValue(true);
  native.exact.mockReset().mockResolvedValue(true);
  native.openSettings.mockReset().mockResolvedValue(true);
});

function showReminder() {
  return render(
    <MockedProvider
      mocks={[
        {
          request: { query: GET_REMINDERS },
          maxUsageCount: 10,
          result: {
            data: {
              reminders: [
                {
                  __typename: 'ReminderType',
                  id: 'reminder',
                  taskId: 'task',
                  blockId: null,
                  fireAt: new Date(Date.now() + 3_600_000).toISOString(),
                  status: 'pending',
                  deliveryMode: 'device',
                  attempts: 0,
                  nextAttemptAt: null,
                  lastError: null,
                },
              ],
              pushPublicKey: null,
            },
          },
        },
        {
          request: { query: CONFIRM, variables: { id: 'reminder' } },
          result: { data: { confirmReminderDeviceSchedule: null } },
        },
        {
          request: {
            query: CREATE,
            variables: {
              input: { taskId: 'task', fireAt: new Date(FIRE_AT).toISOString(), deliveryMode: 'device' },
            },
          },
          result: {
            data: {
              createReminder: {
                __typename: 'CreateReminderResult',
                success: true,
                reminder: {
                  __typename: 'ReminderType',
                  id: 'new',
                  fireAt: new Date(FIRE_AT).toISOString(),
                  status: 'pending',
                  deliveryMode: 'device',
                },
              },
            },
          },
        },
        {
          request: { query: CONFIRM, variables: { id: 'new' } },
          result: {
            data: {
              confirmReminderDeviceSchedule: { __typename: 'ReminderType', id: 'new', status: 'scheduled' },
            },
          },
        },
      ]}
    >
      <ReminderPanel tasks={[{ id: 'task', title: 'Private task' }]} />
    </MockedProvider>,
  );
}

describe('phone reminder confirmation', () => {
  it('removes a phone alarm if the server no longer accepts its schedule', async () => {
    showReminder();
    fireEvent.click(await screen.findByText(/Reminders/));
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule on this phone' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Its phone notification was removed');
    expect(native.cancel).toHaveBeenCalledWith(reminderNotificationId('reminder'));
    expect(JSON.parse(localStorage.getItem('ci.memory.local-reminders.v1:owner')!)).toEqual([]);
    expect(screen.queryByText('Reminder scheduled on this phone.')).not.toBeInTheDocument();
  });

  it('retains a failed cancellation receipt and clearly warns about the remaining alarm', async () => {
    native.cancel.mockResolvedValue(false);
    showReminder();
    fireEvent.click(await screen.findByText(/Reminders/));
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule on this phone' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('phone notification could not be removed');
    expect(JSON.parse(localStorage.getItem('ci.memory.local-reminders.v1:owner')!)).toHaveLength(1);
  });
});

describe('exact times on Android', () => {
  async function addReminder() {
    showReminder();
    fireEvent.click(await screen.findByText(/Reminders ·/));
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'task' } });
    fireEvent.change(screen.getByLabelText('Your local date and time'), { target: { value: FIRE_AT } });
    fireEvent.click(screen.getByRole('button', { name: 'Add reminder' }));
  }

  it('says that a reminder can be late, and opens no system page when one is added', async () => {
    native.exact.mockResolvedValue(false);
    await addReminder();

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Reminder scheduled on this phone. It can come an hour late, sometimes more.',
    );
    expect(native.openSettings).not.toHaveBeenCalled();
  });

  it('says nothing about delays where exact times are allowed', async () => {
    await addReminder();

    expect((await screen.findByRole('status')).textContent).toBe('Reminder scheduled on this phone.');
    expect(screen.queryByRole('button', { name: 'Allow exact times' })).not.toBeInTheDocument();
  });

  it('explains the system page before its button, and sets the reminders again afterwards', async () => {
    native.exact.mockResolvedValue(false);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    localStorage.setItem(
      'ci.memory.local-reminders.v1:owner',
      JSON.stringify([{ id: 'reminder', at, title: 'Private task' }]),
    );
    showReminder();
    fireEvent.click(await screen.findByText(/Reminders ·/));
    const button = await screen.findByRole('button', { name: 'Allow exact times' });
    expect(button).toHaveAccessibleDescription(/an hour late, sometimes more.*Alarms & reminders/);

    fireEvent.click(button);

    expect(await screen.findByRole('status')).toHaveTextContent('now come at their exact time');
    expect(native.schedule).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Allow exact times' })).not.toBeInTheDocument();
  });

  it('says that times stay inexact when the person comes back without allowing them', async () => {
    native.exact.mockResolvedValue(false);
    native.openSettings.mockResolvedValue(false);
    showReminder();
    fireEvent.click(await screen.findByText(/Reminders ·/));
    fireEvent.click(await screen.findByRole('button', { name: 'Allow exact times' }));

    expect(await screen.findByRole('status')).toHaveTextContent('they can come late');
    expect(screen.getByRole('button', { name: 'Allow exact times' })).toBeInTheDocument();
  });
});
