import { useMemo } from 'react';

import { htmlPreviewText } from './htmlPreviewText';

// Calendar descriptions can be plain text, an HTML fragment or a whole document.
// Look for a closing tag or a standalone element so comparisons, addresses and
// type parameters like List<T> remain literal. This only chooses a preview.
// Both paths return text for React, never markup to mount.
const CALENDAR_HTML =
  /<\/(?:html|head|body|style|script|div|p|table|tr|td|span|font|a|strong|em|b|i|u|ul|ol|li|h[1-6])\s*>|<(?:br|hr|img)(?=[\s/>])[^<>]*>/i;

export function useEventDescriptionPreview(description?: string | null): string {
  return useMemo(() => {
    if (!description?.trim()) {
      return '';
    }

    return CALENDAR_HTML.test(description) ? htmlPreviewText(description) : description;
  }, [description]);
}
