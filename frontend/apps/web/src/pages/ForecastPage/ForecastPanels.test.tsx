import { render, screen } from '@testing-library/react';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { ForecastBucket } from '@/api/useForecastService';

import {
  BranchTexturePanel,
  CalibrationPanel,
  DivergenceHeatmapPanel,
  OccupancyHonestyPanel,
  SaccadePanel,
} from './ForecastPanels';

const ORIGINAL_TZ = process.env.TZ;

beforeEach(() => {
  process.env.TZ = 'UTC';
});
afterAll(() => {
  process.env.TZ = ORIGINAL_TZ;
});

function probs(...entries: [string, number][]) {
  return entries.map(([label, probability]) => ({ label, probability }));
}

const history = [
  {
    date: '2026-07-13',
    buckets: [
      {
        bucketIndex: 18,
        issuedL0: 'WORK',
        decisionPolicy: 'argmax-v1',
        predictedL0: probs(['WORK', 0.8]),
        actualL0: 'WORK',
      },
      {
        bucketIndex: 20,
        issuedL0: 'WORK',
        decisionPolicy: 'argmax-v1',
        predictedL0: probs(['WORK', 0.7]),
        actualL0: 'LEISURE',
      },
      {
        bucketIndex: 22,
        issuedL0: 'WORK',
        decisionPolicy: 'argmax-v1',
        predictedL0: probs(['WORK', 0.6]),
        actualL0: null,
      },
    ],
  },
  {
    date: '2026-07-14',
    buckets: [
      {
        bucketIndex: 18,
        issuedL0: 'SLEEP',
        decisionPolicy: 'argmax-v1',
        predictedL0: probs(['SLEEP', 0.9]),
        actualL0: 'SOCIAL',
      },
    ],
  },
];

const forecastBuckets = [
  {
    bucketIndex: 0,
    startTime: '2026-07-15T00:00:00Z',
    l0Probs: probs(['SLEEP', 0.9]),
    l1Probs: [],
    l2Probs: null,
    q10: 0,
    q50: 0.9,
    q90: 1,
  },
] as ForecastBucket[];

describe('OccupancyHonestyPanel', () => {
  it('says one winner per quarter-hour', () => {
    render(<OccupancyHonestyPanel />);

    expect(screen.getByTestId('occupancy-honesty')).toHaveTextContent('One winner per quarter-hour');
    expect(screen.getByText(/Anchor events beat ambient/)).toBeInTheDocument();
  });
});

describe('BranchTexturePanel', () => {
  it('opens on the mixed slot and withholds the commit', () => {
    const now = Date.parse('2026-07-15T00:00:00Z');
    render(
      <BranchTexturePanel
        nowMs={now}
        buckets={[
          {
            ...forecastBuckets[0],
            bucketIndex: 0,
            startTime: '2026-07-15T01:00:00Z',
            l0Probs: probs(['SLEEP', 0.95], ['WORK', 0.05]),
          },
          {
            ...forecastBuckets[0],
            bucketIndex: 20,
            startTime: '2026-07-15T10:00:00Z',
            l0Probs: probs(['WORK', 0.5], ['LEISURE', 0.5]),
            l1Probs: probs(['standup', 0.6], ['docs', 0.4]),
          },
        ]}
      />,
    );

    expect(screen.getByTestId('branch-texture')).toHaveTextContent('not ready');
    expect(screen.getByText('standup')).toBeInTheDocument();
  });
});

describe('SaccadePanel', () => {
  it('ranks the disagreeing day first', () => {
    const now = Date.parse('2026-07-15T00:00:00Z');
    render(
      <SaccadePanel
        nowMs={now}
        buckets={[
          {
            ...forecastBuckets[0],
            bucketIndex: 18,
            startTime: '2026-07-15T09:00:00Z',
            l0Probs: probs(['WORK', 0.8], ['LEISURE', 0.2]),
          },
        ]}
        historyDays={history}
      />,
    );

    const rows = screen.getByTestId('saccade-panel').textContent ?? '';
    expect(rows.indexOf('Tue 7/14')).toBeLessThan(rows.indexOf('Mon 7/13'));
  });
});

describe('CalibrationPanel', () => {
  const score = { l0Top1Acc: 0.65, ece: 0.015, driftFlag: false };

  it('explains that a logit score compares inferred labels', () => {
    render(<CalibrationPanel family="logit" score={score} />);

    expect(screen.getByText(/most recently logged forecast used Logit/)).toBeInTheDocument();
    expect(screen.getByText(/label inferred later/)).toBeInTheDocument();
    expect(screen.queryByText(/baseline/)).not.toBeInTheDocument();
  });

  it('separates issued choice agreement from raw top-1 agreement, including zero', () => {
    render(
      <CalibrationPanel
        family="logit"
        score={{
          ...score,
          scoringMethod: 'first-eligible-utc-day-completion-v1',
          nBuckets: 9,
          issuedDecisionCount: 4,
          issuedDecisionAgreement: 0,
        }}
      />,
    );
    expect(screen.getByText('Issued activity match · 0% across 4 slots')).toBeInTheDocument();
    expect(screen.getByText('Highest probability match · 65% across 9 slots')).toBeInTheDocument();
  });

  it('never attributes decision evidence to an unversioned score', () => {
    render(
      <CalibrationPanel
        family="logit"
        score={{ ...score, issuedDecisionCount: 4, issuedDecisionAgreement: 0.5 }}
      />,
    );
    expect(screen.getByText(/Earlier score/)).toBeInTheDocument();
    expect(screen.queryByText(/Issued activity match/)).not.toBeInTheDocument();
  });

  it('reports a missing issued denominator without treating it as zero accuracy', () => {
    render(
      <CalibrationPanel
        family="hmt"
        score={{
          ...score,
          scoringMethod: 'first-eligible-utc-day-completion-v1',
          nBuckets: 9,
          issuedDecisionCount: 0,
          issuedDecisionAgreement: null,
        }}
      />,
    );

    expect(screen.getByText(/No recorded choices are available/)).toBeInTheDocument();
    expect(screen.getByText('Highest probability match · 65% across 9 slots')).toBeInTheDocument();
    expect(screen.queryByText(/Issued activity match/)).not.toBeInTheDocument();
  });

  it('identifies a baseline score as a replay', () => {
    render(<CalibrationPanel family="b1" score={score} />);

    expect(screen.getByText(/replays the B1 baseline/)).toBeInTheDocument();
  });
});

describe('DivergenceHeatmapPanel', () => {
  it('rings only the quarter-hours when the labels and forecasts differ', () => {
    render(<DivergenceHeatmapPanel historyDays={history} buckets={forecastBuckets} />);

    expect(screen.getAllByTestId('heatmap-cell-divergent')).toHaveLength(2);
    expect(
      screen.getByText('Forecasts and inferred labels differed in 2 of 3 slots (67%).'),
    ).toBeInTheDocument();
  });

  it('distinguishes forecast and inferred label in the cell title', () => {
    render(<DivergenceHeatmapPanel historyDays={history} buckets={[]} />);

    const [miss] = screen.getAllByTestId('heatmap-cell-divergent');

    expect(miss.getAttribute('title')).toContain('predicted WORK (70%), inferred LEISURE');
  });

  it('explains corrected choices and exclusions without turning probability-only history into misses', () => {
    render(
      <DivergenceHeatmapPanel
        family="logit"
        historyDays={[
          {
            date: '2026-07-14',
            buckets: [
              {
                bucketIndex: 0,
                issuedL0: 'WORK',
                decisionPolicy: 'prior-corrected-v1',
                predictedL0: probs(['SLEEP', 0.7], ['WORK', 0.3]),
                actualL0: 'WORK',
              },
              { bucketIndex: 1, predictedL0: probs(['SLEEP', 0.7]), actualL0: 'WORK' },
              {
                bucketIndex: 2,
                issuedL0: 'WORK',
                decisionPolicy: 'argmax-v1',
                predictedL0: probs(['WORK', 0.7]),
                actualL0: null,
              },
            ],
          },
        ]}
      />,
    );
    expect(
      screen.getByTitle(/predicted WORK \(30%\), highest probability SLEEP \(70%\), inferred WORK/),
    ).toBeInTheDocument();
    expect(screen.getByTitle(/choice unavailable, highest probability SLEEP/)).toBeInTheDocument();
    expect(
      screen.getByText(/1 past slot has no verified choice. 1 choice has no usable inferred label/),
    ).toBeInTheDocument();
    expect(screen.getByText(/differed in 0 of 1 slot/)).toBeInTheDocument();
    expect(screen.queryByTestId('heatmap-cell-divergent')).not.toBeInTheDocument();
  });

  it('draws a row per logged day plus the day ahead, with a seam between them', () => {
    render(<DivergenceHeatmapPanel historyDays={history} buckets={forecastBuckets} />);

    expect(screen.getByText('Mon 7/13')).toBeInTheDocument();
    expect(screen.getByText('Tue 7/14')).toBeInTheDocument();
    expect(screen.getByText('Wed 7/15')).toBeInTheDocument();
    expect(screen.getByRole('separator')).toBeInTheDocument();
  });

  it('omits the seam when there is nothing ahead to separate', () => {
    render(<DivergenceHeatmapPanel historyDays={history} buckets={[]} />);

    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
    expect(screen.queryByText('Wed 7/15')).not.toBeInTheDocument();
  });

  it('says so plainly when no day has been scored yet', () => {
    render(
      <DivergenceHeatmapPanel
        historyDays={[
          { date: '2026-07-14', buckets: [{ bucketIndex: 18, predictedL0: probs(['WORK', 0.8]) }] },
        ]}
        buckets={[]}
      />,
    );

    expect(screen.queryAllByTestId('heatmap-cell-divergent')).toHaveLength(0);
    expect(screen.getByText(/No comparisons yet. Each slot needs a recorded choice/)).toBeInTheDocument();
  });

  it('renders nothing at all before the engine has logged anything', () => {
    const { container } = render(<DivergenceHeatmapPanel historyDays={[]} buckets={[]} />);

    expect(container).toBeEmptyDOMElement();
  });
});
