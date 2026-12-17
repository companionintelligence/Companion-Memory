import { useState } from 'react';

import { Button } from '@ci/shadcn';
import { useNavigate } from 'react-router-dom';

import { openQuestionDraft } from '@/lib/questionDraft';

import type { MemoryTotals } from './firstSync';

export function firstQuestionFor(totals: MemoryTotals | null) {
  if (totals?.events) {
    return { label: 'Event title or keyword', question: 'When and where did the event take place?' };
  }

  if (totals?.communications) {
    return {
      label: 'Name or phrase from a message',
      question: 'What did the message say, and when was it sent?',
    };
  }

  if (totals?.content) {
    return {
      label: 'Title or phrase from a saved item',
      question: 'What is one detail in this item, and when was it recorded?',
    };
  }

  return null;
}

export function FirstQuestion({
  userId,
  suggestion,
}: {
  userId: string;
  suggestion: NonNullable<ReturnType<typeof firstQuestionFor>>;
}) {
  const navigate = useNavigate();
  const [term, setTerm] = useState('');

  return (
    <form
      className="mt-2 flex flex-wrap items-end gap-2 pb-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!term.trim()) {
          return;
        }

        openQuestionDraft(
          navigate,
          userId,
          `Find “${term.trim()}” in Memory. ${suggestion.question} Cite the matching record and say which details are missing.`,
        );
      }}
    >
      <label className="flex min-w-0 grow flex-col gap-1">
        <span className="font-medium">{suggestion.label}</span>
        <input
          type="text"
          required
          maxLength={160}
          autoComplete="off"
          value={term}
          placeholder="Something you remember"
          onChange={(event) => setTerm(event.target.value)}
          className="h-10 w-full rounded-md border border-border bg-background px-3 text-base"
        />
      </label>
      <Button type="submit" disabled={!term.trim()} className="h-10">
        Review question
      </Button>
      <p className="w-full text-xs text-muted-foreground">
        {suggestion.question} Edit in Chat before sending. Then open the sources under the reply to check it.
      </p>
    </form>
  );
}
