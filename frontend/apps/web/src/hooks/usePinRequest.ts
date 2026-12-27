import { useLayoutEffect, useRef, useState } from 'react';

interface PinDraft {
  draftKey?: symbol;
  latitude: string;
  longitude: string;
}

/**
 * Device and place lookups can span edits, a form reset or an entire close.
 * A ticket belongs to one committed pin, even if the same text is typed again.
 * Other edits (title, notes, dates) survive a valid answer.
 */
export function usePinRequest<Draft extends PinDraft, State>(
  draft: Draft,
  text: string,
  disabled: boolean | undefined,
  idle: State,
) {
  const current = useRef(draft);
  const ticket = useRef(0);
  const [state, setState] = useState(idle);

  useLayoutEffect(() => {
    current.current = draft;
  }, [draft]);

  useLayoutEffect(() => {
    setState(idle);

    return () => {
      ticket.current += 1;
    };
  }, [draft.draftKey, draft.latitude, draft.longitude, text, disabled, idle]);

  function begin() {
    const id = ++ticket.current;

    return () => (id === ticket.current ? current.current : null);
  }

  return { state, setState, begin };
}
