import { StagedWriter } from '../StagedWriter';

/**
 * A parser's report of what its file held (`ImportPipeline.contents`) lands on
 * the writer's totals, which ParseStage spreads into `detail.sources[]` for the
 * run view. Nothing is written, so no manager is needed.
 */

const SCOPE = {
  userId: '33333333-3333-4333-8333-333333333333',
  runId: '11111111-1111-4111-8111-111111111111',
  dataSource: 'google_timeline',
};

function writer(): StagedWriter {
  return new StagedWriter({} as never, SCOPE);
}

describe('StagedWriter contents', () => {
  it('is absent until a parser reports', () => {
    expect(writer().totals).not.toHaveProperty('contents');
  });

  it('adds counts and widens the time range across reports', () => {
    const staged = writer();
    staged.contents({
      counts: { visits: 3, points: 10 },
      firstTime: new Date('2019-06-01T07:00:00Z'),
      lastTime: new Date('2019-06-30T20:00:00Z'),
    });
    staged.contents({
      counts: { visits: 2, activities: 4 },
      firstTime: new Date('2019-07-01T07:00:00Z'),
      lastTime: new Date('2019-07-31T20:00:00Z'),
    });
    staged.contents({ counts: { points: Number.NaN } });

    expect(staged.totals.contents).toEqual({
      counts: { visits: 5, points: 10, activities: 4 },
      firstTime: '2019-06-01T07:00:00.000Z',
      lastTime: '2019-07-31T20:00:00.000Z',
    });
  });

  it('ignores a time that is not a date and hands out a copy', () => {
    const staged = writer();
    staged.contents({ counts: { visits: 1 }, firstTime: new Date('nonsense') });

    const totals = staged.totals;
    expect(totals.contents).toEqual({ counts: { visits: 1 } });
    (totals.contents as { counts: Record<string, number> }).counts.visits = 99;
    expect(staged.totals.contents?.counts.visits).toBe(1);
  });
});
