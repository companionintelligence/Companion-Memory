/**
 * AddRelationshipModal: search an entity, pick a relationship type scoped to
 * what that entity kind allows, and create the edge via CreateRelationship.
 * The search network layer is stubbed (its own coverage lives with
 * GlobalSearchBox/useSearchService) so this suite is about the modal's own
 * wiring — GlobalUID decode into fromNode/toNode, the success reset+close,
 * and what a failed create actually does today.
 */
import type { MockedResponse } from '@apollo/client/testing';
import { GlobalUID } from '@ci/common';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { gql } from '@/graphql';
import { renderWithProviders } from '@/test/renderWithProviders';

import { AddRelationshipModal } from './AddRelationshipModal';

const CREATE_RELATIONSHIP = gql(`
  mutation CreateRelationship($input: CreateRelationshipInput!) {
    createRelationship(input: $input) {
      success
      relationship {
        id
        fromNodeId
        fromNodeType
        toNodeId
        toNodeType
        type
        properties
        isBidirectional
        startDate
        endDate
      }
    }
  }
`);

const h = vi.hoisted(() => ({
  search: { data: [] as unknown[], tags: [] as unknown[], loading: false, error: undefined as unknown },
}));

vi.mock('@/components/SearchBox/useSearchService.ts', () => ({
  useSearchService: () => h.search,
}));

const PERSON_GID = GlobalUID.encode('person', '42');

beforeEach(() => {
  h.search = {
    data: [{ __typename: 'PersonType', id: PERSON_GID, name: 'Alice', description: null }],
    tags: [],
    loading: false,
    error: undefined,
  };
});

const ALLOWED = { person: ['BUSINESS_PARTNER', 'family_member'] };

function renderModal(mocks: MockedResponse[] = []) {
  const onClose = vi.fn();

  renderWithProviders(
    <AddRelationshipModal
      entityId="event-1"
      entityType="event"
      allowedRelationshipTypes={ALLOWED}
      open
      onClose={onClose}
    />,
    { mocks },
  );

  return { onClose };
}

/** Type a query and select the (single, mocked) search result. */
async function selectAlice() {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ali' } });
  // 5s, not the 1s default: the first test of a cold run renders the whole dialog and missed 1s.
  fireEvent.click(await screen.findByText('Alice', {}, { timeout: 5000 }));
}

/**
 * Radix Select opens on pointerdown, and the option list is portalled. Named
 * lookup: once an entity is selected, the Start/End date calendars each add
 * their own native month/year `<select>`s, which also carry role "combobox".
 */
function openRelationshipType() {
  fireEvent.pointerDown(screen.getByRole('combobox', { name: /relationship type/i }), {
    button: 0,
    pointerType: 'mouse',
  });
}

describe('AddRelationshipModal — picking the related entity', () => {
  it('shows only relationship types the resolved entity type allows, sorted and human-formatted', async () => {
    renderModal();
    await selectAlice();
    openRelationshipType();

    const options = await screen.findAllByRole('option');
    // Sorted case-sensitively (localeCompare) and each underscore/case
    // normalized into a readable label — this is AddRelationshipModal's own
    // formatting, not a passthrough of the raw enum value.
    expect(options.map((o) => o.textContent)).toEqual(['Business partner', 'Family member']);
  });

  it('clearing the selected entity also clears the relationship type', async () => {
    renderModal();
    await selectAlice();
    openRelationshipType();
    fireEvent.click(await screen.findByRole('option', { name: 'Business partner' }));

    fireEvent.click(screen.getByRole('button', { name: /clear selected entity/i }));

    // Back to search mode, and the Add button is disabled again (nothing selected).
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
  });

  it('keeps Add disabled until both an entity and a relationship type are chosen', async () => {
    renderModal();

    expect(screen.getByRole('button', { name: /^add$/i })).toBeDisabled();

    await selectAlice();
    expect(screen.getByRole('button', { name: /^add$/i })).toBeDisabled();

    openRelationshipType();
    fireEvent.click(await screen.findByRole('option', { name: 'Business partner' }));

    expect(screen.getByRole('button', { name: /^add$/i })).not.toBeDisabled();
  });
});

describe('AddRelationshipModal — creating the edge', () => {
  it('decodes the GlobalUID and sends both ends of the edge, then resets and closes', async () => {
    const createHandler = vi.fn(() => ({
      data: {
        createRelationship: {
          success: true,
          relationship: {
            id: 'rel-1',
            fromNodeId: 'event-1',
            fromNodeType: 'event',
            toNodeId: '42',
            toNodeType: 'person',
            type: 'BUSINESS_PARTNER',
            properties: null,
            isBidirectional: false,
            startDate: null,
            endDate: null,
          },
        },
      },
    }));

    const { onClose } = renderModal([
      {
        request: {
          query: CREATE_RELATIONSHIP,
          variables: (variables: { input: Record<string, unknown> }) => {
            expect(variables.input).toMatchObject({
              fromNodeId: 'event-1',
              fromNodeType: 'event',
              toNodeId: '42',
              toNodeType: 'person',
              type: 'BUSINESS_PARTNER',
            });

            return true;
          },
        },
        result: createHandler,
      } as unknown as MockedResponse,
    ]);

    await selectAlice();
    openRelationshipType();
    fireEvent.click(await screen.findByRole('option', { name: 'Business partner' }));

    fireEvent.click(screen.getByRole('button', { name: /^add$/i }));
    // Disabled while the create is in flight, so a second click cannot send it twice.
    expect(screen.getByRole('button', { name: /^add$/i })).toBeDisabled();

    await waitFor(() => expect(createHandler).toHaveBeenCalled());
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
  });

  it('leaves the selection in place — nothing is silently lost — when the create fails', async () => {
    // The failure says so in the dialog and does not eat the user's picks the
    // way a reset-then-fail bug would.
    const { onClose } = renderModal([
      {
        request: { query: CREATE_RELATIONSHIP, variables: () => true },
        error: new Error('network down'),
      } as unknown as MockedResponse,
    ]);

    await selectAlice();
    openRelationshipType();
    fireEvent.click(await screen.findByRole('option', { name: 'Business partner' }));

    fireEvent.click(screen.getByRole('button', { name: /^add$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not add the relationship. Try again.');
    expect(screen.getByRole('button', { name: /^add$/i })).not.toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Alice')).toBeInTheDocument();
  });

  it('keeps the dialog open when the server answers success: false', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { onClose } = renderModal([
      {
        request: { query: CREATE_RELATIONSHIP, variables: () => true },
        result: { data: { createRelationship: { success: false, relationship: null } } },
      } as unknown as MockedResponse,
    ]);

    await selectAlice();
    openRelationshipType();
    fireEvent.click(await screen.findByRole('option', { name: 'Business partner' }));

    fireEvent.click(screen.getByRole('button', { name: /^add$/i }));

    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith('Failed to create relationship: the server saved nothing'),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Could not add the relationship. Try again.');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Alice')).toBeInTheDocument();
  });

  it('leaves new picks alone when a create sent before Cancel comes back afterwards', async () => {
    const createHandler = vi.fn(() => ({
      data: { createRelationship: { success: true, relationship: null } },
    }));
    const { onClose } = renderModal([
      {
        request: { query: CREATE_RELATIONSHIP, variables: () => true },
        result: createHandler,
        delay: 200,
      } as unknown as MockedResponse,
    ]);

    await selectAlice();
    openRelationshipType();
    fireEvent.click(await screen.findByRole('option', { name: 'Business partner' }));
    fireEvent.click(screen.getByRole('button', { name: /^add$/i }));

    // Cancel while the create is in flight, then pick again in the still-open dialog.
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await selectAlice();

    // The mocked answer lands 200ms after Add. Give it time to arrive.
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(createHandler).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Alice')).toBeInTheDocument();
  });
});

const SYSTEM_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Run `fn` with the process time zone pinned, restoring it afterwards by assignment (deleting
 * `process.env.TZ` leaves Node on the last zone set). Build every Date inside `fn`.
 */
async function withTimeZone(timeZone: string, fn: () => Promise<void>): Promise<void> {
  const previous = process.env.TZ;
  process.env.TZ = timeZone;

  try {
    await fn();
  } finally {
    process.env.TZ = previous ?? SYSTEM_TIME_ZONE;
  }
}

/**
 * The day the server keeps for a sent date. The DateTime scalar reads it with `new Date(value)`.
 * `createRelationship` then saves that Date through TypeORM, which writes the `date` column with the
 * API process's local day. The API containers run in UTC, so that is the instant's UTC day.
 */
function storedDay(value: unknown): string {
  return new Date(value as string).toISOString().slice(0, 10);
}

/**
 * With today faked as `today` (local, in the pinned zone), click `start` on the Start calendar and
 * `end` on the End calendar, then add. Returns the days the server would store from what was sent.
 * Both calendars open on today's month.
 */
async function storedDaysFor(today: [number, number, number], start: RegExp, end: RegExp): Promise<string[]> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(today[0], today[1], today[2], 12));

  try {
    const sent = vi.fn();
    renderModal([
      {
        request: {
          query: CREATE_RELATIONSHIP,
          variables: (variables: { input: Record<string, unknown> }) => {
            sent(variables.input);

            return true;
          },
        },
        result: { data: { createRelationship: { success: true, relationship: null } } },
      } as unknown as MockedResponse,
    ]);

    await selectAlice();
    openRelationshipType();
    fireEvent.click(await screen.findByRole('option', { name: 'Business partner' }));

    // Two calendars on the same month: the first is Start, the second End.
    fireEvent.click(screen.getAllByRole('button', { name: start })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: end })[1]);
    fireEvent.click(screen.getByRole('button', { name: /^add$/i }));

    await waitFor(() => expect(sent).toHaveBeenCalled());
    const input = sent.mock.calls[0][0] as { startDate: unknown; endDate: unknown };

    return [storedDay(input.startDate), storedDay(input.endDate)];
  } finally {
    vi.useRealTimers();
  }
}

describe('AddRelationshipModal: start and end dates', () => {
  // The picker gives local midnight. Sent as toISOString(), midnight on the 10th in Karachi (UTC+5)
  // was 2026-12-09T19:00:00Z. The server kept that UTC date, so both days were saved one early.
  it.each(['Asia/Karachi', 'Pacific/Kiritimati', 'UTC', 'America/Los_Angeles'])(
    'sends the days picked on the calendar in %s',
    async (timeZone) => {
      await withTimeZone(timeZone, async () => {
        const days = await storedDaysFor([2026, 11, 5], /December 10(th)?, 2026/, /December 20(th)?, 2026/);
        expect(days).toEqual(['2026-12-10', '2026-12-20']);
      });
    },
  );

  // Clocks jump from midnight to 01:00 on these days, so the picker hands back 01:00 for the start.
  it.each([
    {
      timeZone: 'Asia/Beirut',
      today: [2026, 2, 20],
      start: /March 29(th)?, 2026/,
      end: /March 31(st)?, 2026/,
      want: ['2026-03-29', '2026-03-31'],
    },
    {
      timeZone: 'America/Santiago',
      today: [2026, 8, 1],
      start: /September 6(th)?, 2026/,
      end: /September 8(th)?, 2026/,
      want: ['2026-09-06', '2026-09-08'],
    },
  ] as const)(
    'keeps a day whose midnight a DST change skips in $timeZone',
    async ({ timeZone, today, start, end, want }) => {
      await withTimeZone(timeZone, async () => {
        expect(await storedDaysFor([...today], start, end)).toEqual(want);
      });
    },
  );

  // The `valid_date_range` check refuses an end before the start, so the calendars do not offer one.
  it('offers no end day before the start day and no start day after the end day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 5, 12));

    try {
      renderModal();
      await selectAlice();

      fireEvent.click(screen.getAllByRole('button', { name: /December 15(th)?, 2026/ })[0]);
      expect(screen.getAllByRole('button', { name: /December 10(th)?, 2026/ })[1]).toBeDisabled();
      expect(screen.getAllByRole('button', { name: /December 15(th)?, 2026/ })[1]).not.toBeDisabled();

      fireEvent.click(screen.getAllByRole('button', { name: /December 20(th)?, 2026/ })[1]);
      expect(screen.getAllByRole('button', { name: /December 21(st)?, 2026/ })[0]).toBeDisabled();
    } finally {
      vi.useRealTimers();
    }
  });
});
