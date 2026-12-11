import { type RefObject, type UIEvent, useCallback, useEffect, useRef } from 'react';

interface Opts {
  threshold?: number;
}

export function useConditionalAutoscroll<T extends HTMLElement>(
  ref: RefObject<T | null>,
  { threshold = 50 }: Opts,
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
      targetTopRef.current = Math.max(0, el.scrollHeight - el.clientHeight);

      requestAnimationFrame(() => {
        // The reader wheeled, touched or moved up after this was asked for. Scrolling now would pull them back down.
        if (!isAutoRef.current) {
          return;
        }

        // Measured again here, where the scroll starts: a forced scroll is asked for before the turn it is for has
        // rendered. `onScroll` knows the scroll is over only when it reaches this target.
        const top = Math.max(0, el.scrollHeight - el.clientHeight);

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
    [ref],
  );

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
  };
}

function getDistanceToBottom(el: HTMLElement) {
  return el.scrollHeight - (el.scrollTop + el.clientHeight);
}
