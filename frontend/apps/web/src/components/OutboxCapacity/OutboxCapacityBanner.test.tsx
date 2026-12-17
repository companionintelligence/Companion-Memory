import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { OutboxCapacityBanner } from './OutboxCapacityBanner';

const h = vi.hoisted(() => ({ queue: {} as Record<string, unknown> }));

vi.mock('@ci/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ci/common')>()),
  useOutboxQueue: () => h.queue,
}));

const room = (used: number, max: number) => ({ used, max, warnAt: max * 0.8 });

function show(positionCapacity: unknown, capacity: unknown) {
  h.queue = { positionCapacity, capacity };
  render(<OutboxCapacityBanner />);
}

describe('OutboxCapacityBanner', () => {
  it.each([
    ['there is no queue', null, null],
    ['there is plenty of room', room(79_999, 100_000), room(3, 5_000)],
  ])('shows nothing when %s', (_name, positions, others) => {
    show(positions, others);

    expect(screen.queryByTestId('outbox-capacity-notice')).not.toBeInTheDocument();
  });

  it('warns before locations run out of room', () => {
    show(room(80_000, 100_000), room(0, 5_000));

    expect(screen.getByRole('status')).toHaveTextContent(/80,000 locations are waiting.*can hold 100,000/);
  });

  it('says new locations are not being saved once full', () => {
    show(room(100_000, 100_000), room(5_000, 5_000));

    expect(screen.getByRole('status')).toHaveTextContent(/full of locations.*new ones aren’t being saved/);
  });

  it('covers everything else too, and a phone app from before the split', () => {
    show(null, room(5_000, 5_000));

    expect(screen.getByRole('status')).toHaveTextContent(/full of items/);
  });
});
