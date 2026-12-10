import { describe, expect, it } from 'vitest';

import { fitPadding, pinFitPadding } from './framing';

describe('fitPadding', () => {
  it('leaves 60px all round when nothing covers the map', () => {
    expect(fitPadding()).toEqual({ paddingTopLeft: [60, 60], paddingBottomRight: [60, 60] });
  });

  it('adds the width of a panel over the left edge to the left side only', () => {
    expect(fitPadding(300)).toEqual({ paddingTopLeft: [360, 60], paddingBottomRight: [60, 60] });
  });

  it('takes a different edge, keeping the panel on the left', () => {
    expect(fitPadding(300, 0)).toEqual({ paddingTopLeft: [300, 0], paddingBottomRight: [0, 0] });
  });

  it('adds what the top row of buttons and the playback bar cover to the top and bottom', () => {
    expect(fitPadding(300, 60, { top: 56, bottom: 74 })).toEqual({
      paddingTopLeft: [360, 116],
      paddingBottomRight: [60, 134],
    });
  });
});

describe('pinFitPadding', () => {
  // A pin's head rises 62 px above the point it marks; 12 px more keeps it off the edge.
  it('leaves room above the points for the highest pin head', () => {
    expect(pinFitPadding()).toEqual({ paddingTopLeft: [60, 74], paddingBottomRight: [60, 60] });
  });

  it('puts that room below the top row of buttons and keeps the playback bar at the bottom', () => {
    expect(pinFitPadding(300, 60, { top: 56, bottom: 74 })).toEqual({
      paddingTopLeft: [360, 130],
      paddingBottomRight: [60, 134],
    });
  });

  it('keeps an edge that already leaves room for the head', () => {
    expect(pinFitPadding(0, 100)).toEqual({ paddingTopLeft: [100, 100], paddingBottomRight: [100, 100] });
  });
});
