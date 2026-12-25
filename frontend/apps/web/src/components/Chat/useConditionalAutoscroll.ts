import { type RefObject, type UIEvent, useCallback, useEffect, useRef } from 'react';

interface Opts {
  threshold?: number;
  /** While this is set, following the reply stops where it would push this element out of the view at the top. */
  keepInView?: RefObject<HTMLElement | null>;
}

/** What is left free above that element, in px. */
const KEEP_IN_VIEW_GAP = 8;

export function useConditionalAutoscroll<T extends HTMLElement>(
  ref: RefObject<T | null>,
  { threshold = 50, keepInView }: Opts,
) {
  const nearBottomRef = useRef(true);
  const isAutoRef = useRef(false);
  const targetTopRef = useRef(0);
  const lastTopRef = useRef(0);

  const onScroll = useCallback(
    (e: UIEvent<T>) => {
      const el = e.currentTarget as HTMLElement;
      const movedUp = el.scrollTop < lastTopRef.current;

      lastTopRef.current = el.scrollTop;

      if (isAutoRef.current) {
        // Our own smooth scroll fires scroll events all the way down to its target. Part way there the view can be
        // well over `threshold` from a bottom that the reply keeps pushing down. Judging those positions turned
        // following off a second after the reader came back to the bottom. So while it runs, only arriving or a move
        // up (the reader taking over with the scrollbar or the keyboard, which `cancel` below does not see) counts.
        if (!movedUp && Math.abs(el.scrollTop - targetTopRef.current) > 1) {
          return;
        }

        isAutoRef.current = false;
      }

      nearBottomRef.current = getDistanceToBottom(el) <= threshold;
    },
    [threshold],
  );

  const maybeAutoScroll = useCallback(
    (force: boolean = false) => {
      const el = ref.current;

      if (!el) {
        return;
      }

      if (!nearBottomRef.current && !force) {
        return;
      }

      isAutoRef.current = true;
      targetTopRef.current = getTargetTop(el, keepInView?.current);

      requestAnimationFrame(() => {
        // The reader wheeled, touched or moved up after this was asked for. Scrolling now would pull them back down.
        if (!isAutoRef.current) {
          return;
        }

        // Measured again here, where the scroll starts: a forced scroll is asked for before the turn it is for has
        // rendered. `onScroll` knows the scroll is over only when it reaches this target.
        const top = getTargetTop(el, keepInView?.current);

        targetTopRef.current = top;

        // Already there, so no scroll event will come to say so.
        if (Math.abs(el.scrollTop - top) <= 1) {
          isAutoRef.current = false;
          nearBottomRef.current = true;

          return;
        }

        el.scrollTo({ top, behavior: 'smooth' });
      });
    },
    [ref, keepInView],
  );

  /** Straight to the end, for a conversation that has just been opened. Not past the element to keep in view either. */
  const jumpToEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = ref.current;

      el?.scrollTo({ top: getTargetTop(el, keepInView?.current), behavior: 'instant' });
    });
  }, [ref, keepInView]);

  useEffect(() => {
    const el = ref.current;

    if (!el) {
      return;
    }

    const cancel = () => (isAutoRef.current = false);

    el.addEventListener('wheel', cancel, { passive: true });
    el.addEventListener('touchstart', cancel, { passive: true });

    return () => {
      el.removeEventListener('wheel', cancel);
      el.removeEventListener('touchstart', cancel);
    };
  }, [ref]);

  return {
    onScroll,
    maybeAutoScroll,
    jumpToEnd,
  };
}

function getDistanceToBottom(el: HTMLElement) {
  return el.scrollHeight - (el.scrollTop + el.clientHeight);
}

function getTargetTop(el: HTMLElement, kept: HTMLElement | null | undefined) {
  const bottom = Math.max(0, el.scrollHeight - el.clientHeight);

  if (!kept) {
    return bottom;
  }

  const keptTop = Math.max(
    0,
    kept.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - KEEP_IN_VIEW_GAP,
  );

  // A reader who has scrolled on past it has seen it. From there the reply is followed as usual.
  return el.scrollTop > keptTop + 1 ? bottom : Math.min(bottom, keptTop);
}
