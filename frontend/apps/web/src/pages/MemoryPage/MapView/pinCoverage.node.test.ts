import { describe, expect, it } from 'vitest';

import { pinCoverage } from './pinCoverage';

const none = {
  shown: 0,
  totalCount: 0,
  truncated: false,
  loading: false,
  error: false,
  moreSharedResults: false,
};

describe('pinCoverage', () => {
  it('distinguishes a slow or failed first load from a confirmed empty map', () => {
    expect(pinCoverage({ ...none, loading: true })).toMatchObject({
      loading: true,
      empty: false,
      notice: null,
    });
    expect(pinCoverage({ ...none, error: true })).toMatchObject({ error: true, empty: false, notice: null });
    expect(pinCoverage(none)).toMatchObject({ loading: false, error: false, empty: true, notice: null });
  });

  it('does not claim an empty map when the loaded shared page has no located rows', () => {
    expect(pinCoverage({ ...none, moreSharedResults: true })).toMatchObject({ empty: false, notice: null });
  });

  it('reports the located count separately from a partial or empty plotted set', () => {
    expect(pinCoverage({ ...none, shown: 1, totalCount: 1 }).notice).toBe('1 pin loaded');
    const capped = pinCoverage({ ...none, shown: 10_000, totalCount: 13_000, truncated: true });
    expect(capped.notice).toContain(
      `${(10_000).toLocaleString()} of ${(13_000).toLocaleString()} pins loaded`,
    );
    const incomplete = pinCoverage({ ...none, totalCount: 5 });
    expect(incomplete.empty).toBe(false);
    expect(incomplete.notice).toContain('0 of 5 pins loaded');
  });

  it('keeps cached pins visible but does not silently represent a stale answer as fresh', () => {
    const partial = { ...none, shown: 4, totalCount: 10, truncated: true };
    expect(pinCoverage({ ...partial, loading: true }).notice).toBe('4 of 10 pins loaded · Refreshing…');
    expect(pinCoverage({ ...partial, error: true }).notice).toBe(
      '4 of 10 pins loaded · Couldn’t update pins',
    );

    const cached = { ...none, shown: 4, totalCount: 4 };
    expect(pinCoverage({ ...cached, loading: true })).toMatchObject({
      loading: false,
      notice: '4 pins loaded · Refreshing…',
    });
    expect(pinCoverage({ ...cached, error: true })).toMatchObject({
      error: false,
      notice: '4 pins loaded · Couldn’t update pins',
    });
  });
});
