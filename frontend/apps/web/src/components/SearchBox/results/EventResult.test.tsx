import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { makeFragmentData } from '@/graphql';
import { renderWithProviders } from '@/test/renderWithProviders';

import { EVENT_FRAGMENT, EventResult } from './EventResult';

function makeEvent(overrides: Record<string, unknown> = {}) {
  return makeFragmentData(
    {
      __typename: 'EventType' as const,
      id: 'e1',
      title: 'Visit',
      startTime: '2026-07-11T09:00:00Z',
      eventType: 'visit',
      locationName: 'Praça do Comércio, Lisboa',
      ...overrides,
    },
    EVENT_FRAGMENT,
  );
}

describe('EventResult', () => {
  it('names an unnamed visit by its place', () => {
    renderWithProviders(<EventResult event={makeEvent()} />);

    expect(screen.getByText('Praça do Comércio, Lisboa')).toBeInTheDocument();
    expect(screen.queryByText('Visit')).not.toBeInTheDocument();
  });

  it('keeps "Visit" while the place has no name', () => {
    renderWithProviders(<EventResult event={makeEvent({ locationName: null })} />);

    expect(screen.getByText('Visit')).toBeInTheDocument();
  });

  it('keeps the title of any other event', () => {
    renderWithProviders(<EventResult event={makeEvent({ title: 'Dentist', eventType: 'meeting' })} />);

    expect(screen.getByText('Dentist')).toBeInTheDocument();
  });
});
