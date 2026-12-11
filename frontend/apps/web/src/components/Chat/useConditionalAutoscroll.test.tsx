import { useRef } from 'react';

import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useConditionalAutoscroll } from './useConditionalAutoscroll';

type Autoscroll = ReturnType<typeof useConditionalAutoscroll<HTMLDivElement>>;

/**
 * A scroller with a settable layout (jsdom has none): `height` is the content's scrollHeight in a 500 px view.
 * `scrollTo` only records the call, the way a smooth scroll starts and lands later.
 */
function setup() {
  let api: Autoscroll | null = null;

  function Harness() {
    const ref = useRef<HTMLDivElement>(null);
    const autoscroll = useConditionalAutoscroll(ref, { threshold: 10 });

    api = autoscroll;

    return <div ref={ref} data-testid="scroller" onScroll={autoscroll.onScroll} />;
  }

  const { getByTestId } = render(<Harness />);
  const el = getByTestId('scroller');
  const layout = { height: 1000, top: 500 };

  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 500 });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => layout.height });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => layout.top,
    set: (value: number) => {
      layout.top = value;
    },
  });
  const scrollTo = vi.fn();
  el.scrollTo = scrollTo as unknown as typeof el.scrollTo;

  /** The view lands at `top` and the browser says so. */
  const scrollAt = (top: number) => {
    layout.top = top;
    fireEvent.scroll(el);
  };

  /** A chunk of the reply arrives and grows the page to `height`. */
  const chunk = (height: number) => {
    layout.height = height;
    api!.maybeAutoScroll();
  };

  const lastTarget = () => (scrollTo.mock.calls.at(-1)?.[0] as ScrollToOptions | undefined)?.top;

  return { el, scrollAt, chunk, scrollTo, lastTarget };
}

beforeEach(() => {
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0);

    return 0;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useConditionalAutoscroll', () => {
  it('follows a reply that grows the page while its own smooth scroll is still on the way down', () => {
    const { scrollAt, chunk, scrollTo, lastTarget } = setup();

    scrollAt(500); // at the bottom
    chunk(1100);
    expect(lastTarget()).toBe(600);

    // Part way down, 80 px above the bottom: the scroll the hook started, not the reader.
    scrollAt(520);
    chunk(1200);

    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(lastTarget()).toBe(700);
  });

  it('keeps following to the end after the reader comes back to the bottom', () => {
    const { scrollAt, chunk, scrollTo, lastTarget } = setup();

    scrollAt(200); // the reader scrolled up a screen
    chunk(1100);
    expect(scrollTo).not.toHaveBeenCalled();

    scrollAt(600); // and back to the very bottom
    for (const height of [1200, 1300, 1400, 1500]) {
      chunk(height);
      // Each smooth scroll fires on its way down, 30 px into it.
      scrollAt(Math.min(height - 500, (lastTarget() ?? 0) - 70));
    }

    expect(lastTarget()).toBe(1000);
  });

  it('stops following when the reader moves up during a smooth scroll, wheel or not', () => {
    const { scrollAt, chunk, scrollTo } = setup();

    scrollAt(500);
    chunk(1100);
    scrollAt(540);
    // Dragging the scrollbar or Page Up: no wheel or touch event, only a move up.
    scrollAt(300);
    chunk(1200);

    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('stops following on a wheel during a smooth scroll', () => {
    const { el, scrollAt, chunk, scrollTo } = setup();

    scrollAt(500);
    chunk(1100);
    fireEvent.wheel(el);
    scrollAt(550);
    chunk(1200);

    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('drops a scroll still waiting for its frame when the reader wheels up first', () => {
    const frames: FrameRequestCallback[] = [];

    vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => frames.push(callback));
    const { el, scrollAt, chunk, scrollTo } = setup();

    scrollAt(500); // at the bottom
    chunk(1100); // asks for a scroll on the next frame
    fireEvent.wheel(el);
    scrollAt(200); // the wheel lands before that frame
    frames.forEach((callback) => callback(0));

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('does not start a scroll it would never see the end of when the view is already at the bottom', () => {
    const { scrollAt, chunk, scrollTo, lastTarget } = setup();

    scrollAt(500);
    chunk(1000); // nothing new below the view
    expect(scrollTo).not.toHaveBeenCalled();

    // Still counted as following: the next chunk scrolls.
    chunk(1100);
    expect(lastTarget()).toBe(600);
  });
});
