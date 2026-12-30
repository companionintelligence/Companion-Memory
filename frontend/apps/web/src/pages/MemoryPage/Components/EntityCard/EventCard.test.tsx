import { Tooltip } from '@ci/shadcn';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { makeFragmentData } from '@/graphql';
import { renderWithProviders } from '@/test/renderWithProviders';

import { EVENT_FRAGMENT as ROW_FRAGMENT, EventRow } from '../../ListView/rows/EventRow';

import { EVENT_FRAGMENT, EventCard } from './EventCard';

const setActiveEntity = vi.hoisted(() => vi.fn());

vi.mock('../../useEntityService', () => ({
  useEntityService: () => [{}, { setActiveEntity }],
}));

vi.mock('../EntityDetails/EntityDetailScaffold', () => ({
  resolveStaticUrl: () => undefined,
}));

function renderPreviews(description: string | null) {
  const event = {
    __typename: 'EventType' as const,
    id: 'invite',
    title: 'Lunch',
    startTime: '2026-10-05T12:30:00Z',
    description,
    tags: [],
  };

  return renderWithProviders(
    <Tooltip.Provider>
      <EventCard entity={makeFragmentData(event, EVENT_FRAGMENT)} />
      <EventRow event={makeFragmentData(event, ROW_FRAGMENT)} />
    </Tooltip.Provider>,
    { route: '/memory/events?view=map' },
  );
}

describe('event descriptions in the map timeline and list', () => {
  it('shows the invitation text and keeps the original for the detail drawer', () => {
    const description =
      '<div>Fish &amp; chips<br>At <a href="https://example.com">the beach</a></div>' +
      '<p>Bring <b>water</b></p>';
    renderPreviews(description);

    const previews = screen.getAllByText('Fish & chips At the beach Bring water');
    expect(previews).toHaveLength(2);
    fireEvent.click(previews[0]);
    expect(setActiveEntity).toHaveBeenCalledWith(expect.objectContaining({ id: 'invite', description }));
  });

  it('renders no imported elements and treats encoded examples as text', () => {
    const { container } = renderPreviews(
      '<html><head><style>p{display:none}</style></head><body><font face="Arial"><span onclick="bad()">See &lt;b&gt;</span></font>' +
        '<img src="https://tracker.example/pixel"><script>bad()</script><iframe></iframe></body></html>',
    );

    expect(screen.getAllByText('See <b>')).toHaveLength(2);
    expect(container.querySelector('b, font, img, iframe, script')).toBeNull();
    expect(container).not.toHaveTextContent(/bad\(\)|display:none|tracker/);
  });

  it.each([
    'x < y && y > z',
    'x <i && j > 1',
    'List<T> and Map<K, V>',
    'List<B>',
    'Send to <p.smith@example.com>',
    'I <3 lunch',
  ])('keeps plain text intact (%s)', (description) => {
    renderPreviews(description);
    expect(screen.getAllByText(description)).toHaveLength(2);
  });

  it('separates lines even if a break is the only tag', () => {
    renderPreviews('First<br/>Second');
    expect(screen.getAllByText('First Second')).toHaveLength(2);
  });

  it.each([null, '<p>&nbsp;</p><br>', '<script>bad()</script>'])(
    'omits an empty description (%s)',
    (description) => {
      const { container } = renderPreviews(description);

      expect(screen.getByTestId('entity-row-title').nextElementSibling).toBeNull();
      expect(container.querySelector('p')).toBeNull();
    },
  );
});
