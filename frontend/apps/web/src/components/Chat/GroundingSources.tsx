import { createContext, lazy, Suspense, useContext, useState } from 'react';

import { Button } from '@ci/shadcn';
import { Link } from 'react-router-dom';

import { SaveFollowUp } from '@/components/FollowUps/SaveFollowUp';
import { routeForEntity } from '@/components/SearchBox/entityRoute';
import { recordAnswerCheck, type CheckOutcome } from '@/lib/answerChecks';

const AnswerSourceDrawer = lazy(() => import('./AnswerSourceDrawer'));

// Only the account's own chat can record checks. Exports and other viewers still show evidence.
export const AnswerCheckUser = createContext<string | null>(null);

export interface Grounding {
  status: 'retrieved' | 'empty' | 'timeout' | 'unavailable' | 'disabled' | 'budget_exhausted';
  sources: {
    citation: number;
    text: string;
    voice: 'own' | 'other';
    ref: { type: string; id: string; at?: string };
  }[];
  citations?: { cited: number[]; invalid: number[] };
}

const statusMessages: Record<Grounding['status'], string> = {
  retrieved: 'Memory sources available to this answer',
  empty: 'No matching memories found. This answer may rely on general knowledge.',
  timeout: 'Memory lookup timed out. This answer may be missing relevant memories.',
  unavailable: 'Memory lookup is unavailable. This answer may be missing relevant memories.',
  disabled: 'Memory lookup was turned off for this answer.',
  budget_exhausted: 'Memory lookup reached its time limit. This answer may be missing relevant memories.',
};

/** This metadata arrives over the wire; malformed data must not break a conversation. */
export function parseGrounding(value: unknown): Grounding | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const grounding = value as Partial<Grounding>;

  if (
    !grounding.status ||
    !Object.prototype.hasOwnProperty.call(statusMessages, grounding.status) ||
    !Array.isArray(grounding.sources)
  ) {
    return null;
  }

  const sources = grounding.sources.filter(
    (source) =>
      source &&
      Number.isInteger(source.citation) &&
      source.citation > 0 &&
      typeof source.text === 'string' &&
      source.ref &&
      typeof source.ref.type === 'string' &&
      typeof source.ref.id === 'string' &&
      source.ref.id.trim().length > 0 &&
      source.ref.id !== '.' &&
      source.ref.id !== '..',
  );
  const citations =
    grounding.citations &&
    Array.isArray(grounding.citations.invalid) &&
    Array.isArray(grounding.citations.cited)
      ? {
          invalid: grounding.citations.invalid.filter(Number.isInteger),
          cited: grounding.citations.cited.filter(Number.isInteger),
        }
      : undefined;

  return { status: grounding.status, sources, ...(citations ? { citations } : {}) };
}

function sourceKind(type: string) {
  return type.replace(/Type$/, '').toLowerCase();
}

function sourcePath(ref: Grounding['sources'][number]['ref']): string | null {
  const kind = sourceKind(ref.type);

  // A file route without a name opens the entire gallery, not the record in question.
  return kind === 'file' ? null : routeForEntity(kind, encodeURIComponent(ref.id));
}

function CheckAnswer({ userId, cited }: { userId: string; cited: boolean }) {
  const [result, setResult] = useState<{ outcome: CheckOutcome; saved: boolean } | null>(null);
  const choose = (outcome: CheckOutcome) => {
    const saved = recordAnswerCheck(userId, outcome);
    setResult({ outcome, saved: Boolean(saved) });
  };

  if (result) {
    return (
      <div className="mt-2 space-y-2">
        <p role="status">
          {result.outcome === 'useful'
            ? 'You checked this answer against the record.'
            : result.outcome === 'wrong-source'
              ? 'Try a more specific name or date, then check the new source.'
              : 'Ask for the missing detail before relying on this answer.'}
          {!result.saved ? ' This device couldn’t save your check.' : ''}
        </p>
        {result.outcome === 'missing-detail' ? <SaveFollowUp userId={userId} /> : null}
      </div>
    );
  }

  return (
    <div className="mt-2 space-y-1" role="group" aria-label="Check this answer">
      <p className="font-medium">Does the saved record support the answer?</p>
      {!cited ? <p>Ask for a valid citation to this record before confirming the answer.</p> : null}
      <div className="flex flex-wrap gap-1">
        {cited ? (
          <Button type="button" size="sm" onClick={() => choose('useful')}>
            Useful answer
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" onClick={() => choose('wrong-source')}>
          Wrong source
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => choose('missing-detail')}>
          Missing a detail
        </Button>
      </div>
      <p className="text-muted-foreground">Checks stay on this device. They don’t change your records.</p>
    </div>
  );
}

export function GroundingSources({ value }: { value: unknown }) {
  const grounding = parseGrounding(value);
  const userId = useContext(AnswerCheckUser);
  const [opening, setOpening] = useState<number | null>(null);
  const [checked, setChecked] = useState<number | null>(null);

  if (!grounding) {
    return null;
  }

  const warning = grounding.status !== 'retrieved' || Boolean(grounding.citations?.invalid.length);

  return (
    <div
      className={`rounded-lg border px-3 py-2 text-xs ${warning ? 'border-amber-500/40 bg-amber-500/5' : 'border-border bg-muted/30'}`}
    >
      <p role="status">{statusMessages[grounding.status]}</p>
      {grounding.citations && grounding.citations.invalid.length > 0 && (
        <p className="mt-1 font-medium">
          This answer includes source markers that could not be verified:{' '}
          {grounding.citations.invalid.map((n) => `[M${n}]`).join(', ')}. Check the sources before relying on
          it.
        </p>
      )}
      {userId && grounding.status === 'empty' ? (
        <p className="mt-2">
          Try a name or date, or{' '}
          <Link to="/memory" className="underline">
            find the original in Memory
          </Link>
          .
        </p>
      ) : null}
      {grounding.sources.length > 0 && (
        <details className="mt-1">
          <summary className="min-h-11 cursor-pointer py-2 font-medium">
            View {grounding.sources.length} memory {grounding.sources.length === 1 ? 'source' : 'sources'}
          </summary>
          <p className="mb-2 text-muted-foreground">
            These memories were supplied to the model. Their presence does not verify every claim in the
            answer.
          </p>
          <ol className="space-y-3">
            {grounding.sources.map((source) => {
              const path = sourcePath(source.ref);
              const cited = grounding.citations?.cited.includes(source.citation) ?? false;
              const canCheck = Boolean(
                userId && grounding.status === 'retrieved' && grounding.citations && path,
              );
              const date = typeof source.ref.at === 'string' ? Date.parse(source.ref.at) : NaN;

              return (
                <li
                  key={JSON.stringify([source.citation, source.ref.type, source.ref.id])}
                  className="break-words"
                >
                  <span className="font-medium">
                    [M{source.citation}] {source.ref.type}
                    {Number.isFinite(date) ? ` · ${new Date(date).toLocaleDateString()}` : ''}
                    {cited ? ' · Cited in the answer' : ''}
                  </span>
                  {source.voice === 'other' && (
                    <span className="ml-1 text-muted-foreground">· someone else’s words</span>
                  )}
                  <p className="mt-1 whitespace-pre-wrap">{source.text}</p>
                  {canCheck ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="mr-3"
                      disabled={opening !== null}
                      onClick={() => setOpening(source.citation)}
                    >
                      Check source
                    </Button>
                  ) : null}
                  {path && (
                    <Link className="mt-1 inline-block min-h-11 py-2 underline" to={path}>
                      {canCheck ? 'Open full page' : 'Open source'}
                    </Link>
                  )}
                  {canCheck && opening === source.citation ? (
                    <Suspense fallback={<p role="status">Opening the saved record…</p>}>
                      <AnswerSourceDrawer
                        id={source.ref.id}
                        kind={sourceKind(source.ref.type)}
                        onClose={(opened) => {
                          setOpening(null);
                          if (opened) {
                            setChecked(source.citation);
                          }
                        }}
                      />
                    </Suspense>
                  ) : null}
                  {userId && canCheck && checked === source.citation ? (
                    <CheckAnswer userId={userId} cited={cited && !warning} />
                  ) : null}
                </li>
              );
            })}
          </ol>
        </details>
      )}
    </div>
  );
}
