/**
 * AddRelationshipModal: how far the Start and End calendars reach. Both show
 * month and year dropdowns. Left to react-day-picker's defaults those stopped at
 * the end of the current year, so a relationship ending next year could not be
 * entered. The search layer is stubbed as in AddRelationshipModal.test.tsx.
 */
import { GlobalUID } from '@ci/common';
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '@/test/renderWithProviders';

import { AddRelationshipModal } from './AddRelationshipModal';

const h = vi.hoisted(() => ({
  search: { data: [] as unknown[], tags: [] as unknown[], loading: false, error: undefined as unknown },
}));

vi.mock('@/components/SearchBox/useSearchService.ts', () => ({
  useSearchService: () => h.search,
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 12, 12));
  h.search = {
    data: [
      { __typename: 'PersonType', id: GlobalUID.encode('person', '42'), name: 'Alice', description: null },
    ],
    tags: [],
    loading: false,
    error: undefined,
  };
});

afterEach(() => {
  vi.useRealTimers();
});

/** Open the dialog and pick the related person, which brings up both calendars (Start, then End). */
async function openCalendars() {
  renderWithProviders(
    <AddRelationshipModal
      entityId="person-1"
      entityType="person"
      allowedRelationshipTypes={{ person: ['FRIENDS_WITH'] }}
      open
      onClose={vi.fn()}
    />,
  );

  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ali' } });
  fireEvent.click(await screen.findByText('Alice', {}, { timeout: 5000 }));

  const years = screen.getAllByRole('combobox', { name: 'Choose the Year' });
  expect(years).toHaveLength(2);

  return years;
}

describe('AddRelationshipModal: how far the date calendars reach', () => {
  it('offers 1900 to ten years ahead on both the Start and End calendars', async () => {
    for (const year of await openCalendars()) {
      const offered = within(year)
        .getAllByRole('option')
        .map((option) => (option as HTMLOptionElement).value);

      expect([offered[0], offered.at(-1)]).toEqual(['1900', '2036']);
    }
  });

  it('pages the End calendar past December and picks a day next year', async () => {
    await openCalendars();

    const next = screen.getAllByRole('button', { name: 'Go to the Next Month' })[1];
    expect(next).not.toHaveAttribute('aria-disabled');
    fireEvent.click(next);
    fireEvent.click(screen.getByRole('button', { name: /January 15th, 2027/ }));

    expect(screen.getByText(new Date(2027, 0, 15).toLocaleDateString())).toBeInTheDocument();
  });

  it('picks a start day decades back from the year dropdown', async () => {
    const [startYear] = await openCalendars();

    fireEvent.change(startYear, { target: { value: '1900' } });
    fireEvent.click(screen.getByRole('button', { name: /December 3rd, 1900/ }));

    expect(screen.getByText(new Date(1900, 11, 3).toLocaleDateString())).toBeInTheDocument();
  });
});
