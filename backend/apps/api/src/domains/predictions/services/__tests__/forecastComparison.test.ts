import { compareForecasts } from '../forecastComparison';
import type { ForecastHistoryBucket, ForecastHistoryDay } from '../ForecastHistoryService';

const now = new Date('2027-01-15T18:00:00Z');

function day(
  date: string,
  labels: (string | null)[],
  overrides: Partial<ForecastHistoryBucket> = {},
): ForecastHistoryDay {
  return {
    date,
    buckets: labels.map((actualL0, bucketIndex) => ({
      actualL0,
      bucketIndex,
      forecastId: date,
      predictedL0: [],
      issuedL0: 'WORK',
      modelFamily: 'hmt',
      decisionPolicy: 'argmax-v1',
      issuedAt: new Date(Date.parse(date + 'T00:00:00Z') - 3600000).toISOString(),
      ...overrides,
    })),
  };
}

const prior = day('2027-01-01', ['WORK', 'SLEEP', 'UNKNOWN', null]);
const issued = day('2027-01-08', ['WORK', 'WORK', 'SLEEP', 'SLEEP', 'WORK']);
const event = {
  starts: new Date('2027-01-08T00:00:00Z'),
  ends: new Date('2027-01-08T00:15:00Z'),
  updated: new Date('2027-01-07T19:00:00Z'),
};

describe('Retrospective binary WORK baseline', () => {
  it('scores only paired UTC quarter hours with eligible observations and counts each owner vote once', () => {
    const review = compareForecasts(
      [issued, prior, day('2027-01-15', ['WORK'])],
      [event],
      {
        '2027-01-01': 'useful',
        '2027-01-08': 'interruption',
        other: 'useful',
      },
      now,
    );
    expect(review).toMatchObject({
      total: 5,
      scored: 2,
      model: 2,
      routine: 1,
      calendar: 1,
      rated: 1,
      interruptions: 1,
      useful: 0,
      latest: { id: '2027-01-08', vote: 'interruption' },
    });
  });

  it.each([null, 'UNKNOWN', 'NEW_CLASS'])(
    'does not score or reward a missing or unsupported %s label as non-work',
    (missing) => {
      const current = day('2027-01-08', ['SLEEP', missing], { issuedL0: 'SLEEP' });
      current.buckets[0]!.issuedL0 = missing;
      expect(compareForecasts([prior, current], [event], {}, now)).toMatchObject({
        total: 2,
        scored: 0,
        model: 0,
        routine: 0,
        calendar: null,
      });
    },
  );

  it('excludes late issues and slots outside the UTC day', () => {
    expect(
      compareForecasts(
        [
          prior,
          day('2027-01-08', ['WORK'], { issuedAt: '2027-01-08T00:01:00Z' }),
          day('2027-01-09', ['WORK'], { bucketIndex: 96 }),
        ],
        null,
        {},
        now,
      ),
    ).toMatchObject({ total: 0, latest: null });
  });

  it('cannot infer a free calendar from disconnection, no matching events or an edit after issue', () => {
    const edited = { ...event, updated: new Date('2027-01-08T01:00:00Z') };
    const timely = { ...event, starts: event.ends, ends: new Date('2027-01-08T00:30:00Z') };
    for (const unavailable of [null, [], [edited], [edited, timely]]) {
      expect(compareForecasts([prior, issued], unavailable, {}, now)).toMatchObject({
        scored: 2,
        calendar: null,
      });
    }
  });
});
