import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mockChartLayout } from '@/test/mockChartLayout';

import { SpendChart } from './LifeCharts';
import type { SpendRow } from './useStatsService';

function spendRow(overrides: Partial<SpendRow> & { merchant: string }): SpendRow {
  return {
    count: 1,
    totalMinor: 1000,
    avgMinor: 1000,
    currency: 'USD',
    sources: ['venmo'],
    ...overrides,
  };
}

let restoreLayout = () => {};

beforeEach(() => {
  restoreLayout = mockChartLayout(500, 280);
});

afterEach(() => restoreLayout());

describe('SpendChart', () => {
  it('says so when there is nothing to show, rather than an empty chart', () => {
    render(<SpendChart rows={[]} />);

    expect(screen.getByText(/No parseable payment amounts in this range/i)).toBeInTheDocument();
  });

  it('draws merchant bars, not a scatter plot, below the 3-row threshold', () => {
    const { container } = render(
      <SpendChart
        rows={[
          spendRow({ merchant: 'Cafe Nero', totalMinor: 2800, count: 4 }),
          spendRow({ merchant: 'Corner Store', totalMinor: 1200, count: 2 }),
        ]}
      />,
    );

    expect(screen.getByText('Cafe Nero')).toBeInTheDocument();
    expect(screen.getByText('Corner Store')).toBeInTheDocument();
    expect(container.querySelector('.recharts-scatter')).not.toBeInTheDocument();
  });

  it('switches to a scatter plot at 3 rows, plotting one point per merchant', async () => {
    const rows = [
      spendRow({ merchant: 'Cafe Nero', count: 4, totalMinor: 2800, avgMinor: 700 }),
      spendRow({ merchant: 'Corner Store', count: 2, totalMinor: 1200, avgMinor: 600 }),
      spendRow({ merchant: 'Big Box Warehouse', count: 1, totalMinor: 15999, avgMinor: 15999 }),
    ];

    const { container } = render(<SpendChart rows={rows} />);

    // Neither merchant-bars row label nor its container renders in this branch.
    expect(screen.queryByText('Cafe Nero')).not.toBeInTheDocument();

    await waitFor(() => expect(container.querySelectorAll('.recharts-scatter-symbol')).toHaveLength(3));
    const points = container.querySelectorAll('.recharts-scatter-symbol');
    expect(points).toHaveLength(3);

    // Named, labelled axes — "Payments" (frequency) on X, "Amount" on Y — not
    // a chart with no context for what it's showing.
    expect(screen.getByText('Payments')).toBeInTheDocument();
    expect(screen.getByText('Amount')).toBeInTheDocument();
  });

  it('converts minor units (cents) to major units for the Y axis, not raw cents', async () => {
    // A single very round total makes the resulting tick value predictable:
    // totalMinor 10000 -> $100.00, so at least one Y-axis tick should land on
    // (or straddle) a dollar amount, never a four-digit cent reading like "10000".
    const rows = [
      spendRow({ merchant: 'A', count: 3, totalMinor: 10000, avgMinor: 3333 }),
      spendRow({ merchant: 'B', count: 2, totalMinor: 2000, avgMinor: 1000 }),
      spendRow({ merchant: 'C', count: 5, totalMinor: 5000, avgMinor: 1000 }),
    ];

    render(<SpendChart rows={rows} />);

    // The Y axis is tick-formatted through `formatMinorUnits(Math.round(value * 100))` —
    // every rendered tick is therefore a currency string, and none is a bare
    // multi-digit number (which is what an un-converted cents value would look like).
    await waitFor(() =>
      expect(document.querySelectorAll('.recharts-yAxis-tick-labels text').length).toBeGreaterThan(0),
    );
    const tickTexts = Array.from(document.querySelectorAll('.recharts-yAxis-tick-labels text'))
      .map((el) => el.textContent ?? '')
      .filter(Boolean);

    expect(tickTexts.length).toBeGreaterThan(0);
    tickTexts.forEach((text) => expect(text).toMatch(/^\$[\d,]+\.\d{2}$/));
  });
});
