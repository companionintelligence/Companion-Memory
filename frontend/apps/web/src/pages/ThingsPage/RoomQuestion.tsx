import { useEffect, useRef, useState } from 'react';

import { fetchJson } from '@ci/common';
import { Button } from '@ci/shadcn';

import type { RoomReplay } from './roomReplay';

interface Answer {
  text: string;
  thingIds: string[];
}

function checked(value: unknown, labels: Map<string, string>): Answer {
  const { text, thingIds } = (value ?? {}) as Answer;
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 800 ||
    !Array.isArray(thingIds) ||
    !thingIds.length ||
    thingIds.length > 6 ||
    thingIds.some((id) => !labels.has(id))
  ) {
    throw new Error();
  }

  return { text, thingIds };
}

export async function fetchRoomAnswer(
  replay: RoomReplay,
  earlier: string,
  later: string,
  headers: Record<string, string>,
  question: string,
  signal: AbortSignal,
  thingId?: string,
) {
  const response = await fetchJson<unknown>('/api/room-visits/ask', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    signal,
    cache: 'no-store',
    body: JSON.stringify({
      earlier,
      later,
      earlierRevision: replay.earlier.revision,
      laterRevision: replay.later.revision,
      question,
      thingId,
    }),
  });

  return checked(
    response,
    new Map([...replay.earlier.objects, ...replay.later.objects].map((o) => [o.thingId, o.label])),
  );
}

export function RoomQuestion({
  labels,
  ask,
}: {
  labels: Map<string, string>;
  ask: (question: string, signal: AbortSignal) => Promise<unknown>;
}) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<Answer>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function submit() {
    if (!question.trim() || busy) {
      return;
    }

    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setFailed(false);
    setAnswer(undefined);
    try {
      const result = checked(await ask(question.trim(), controller.signal), labels);
      if (!controller.signal.aborted) {
        setAnswer(result);
      }
    } catch {
      if (!controller.signal.aborted) {
        setFailed(true);
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  }

  if (!labels.size) {
    return null;
  }

  return (
    <form
      className="space-y-2 rounded-xl border p-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="block font-medium">
        Ask Memory about these visits
        <input
          className="mt-2 block w-full rounded-lg border border-input bg-background px-3 py-2 font-normal"
          placeholder="What moved between visits?"
          value={question}
          disabled={busy}
          maxLength={300}
          onChange={(e) => setQuestion(e.target.value)}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        Your question and selected object measurements go to Memory’s configured local AI. GPS, recordings and
        your other memories stay out of this request.
      </p>
      <Button type="submit" disabled={!question.trim() || busy}>
        {busy ? 'Checking evidence…' : 'Ask Memory'}
      </Button>
      {failed && (
        <p role="alert">No verified answer. Check your access and AI connection or refresh the visits.</p>
      )}
      {answer && (
        <div role="status" className="space-y-2 [overflow-wrap:anywhere]">
          <p>{answer.text}</p>
          <ul className="space-y-1 text-xs text-muted-foreground">
            {answer.thingIds.map((id) => (
              <li key={id}>
                {labels.get(id)} · {id}
              </li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
