import { useQuery } from '@apollo/client/react';
import { Link, useNavigate } from 'react-router-dom';

import { useFeatures } from '@/common/feature';
import { resolveTimeZone } from '@/components/HorizonGrid/zonedClock';
import { gql } from '@/graphql';
import { useLiveChanges } from '@/hooks/useLiveChanges';
import { useRefetchOnReturn } from '@/hooks/useRefetchOnReturn';
import { openQuestionDraft } from '@/lib/questionDraft';
import { localDateOf } from '@/pages/PlanPage/taskSections';

import { openQuestions, reviewQuestion } from './followUpTasks';

export const RECENT_QUESTIONS = gql(`
  query RecentQuestions {
    tasks(first: 40) {
      edges { node { id title status deferUntil sourceKind createdAt } }
    }
  }
`);

type Props = { userId: string; timeZone?: string };

export function QuestionBrief({ userId, timeZone }: Props) {
  const { isFeatureEnabled } = useFeatures();
  if (!userId || !isFeatureEnabled('planning.enabled') || !isFeatureEnabled('planning.page')) {
    return null;
  }

  return <RecentQuestions key={userId} userId={userId} timeZone={timeZone} />;
}

function RecentQuestions({ userId, timeZone }: Props) {
  const navigate = useNavigate();
  // Re-check current access before showing a title, including after returning to a tab.
  const { data, error, loading, refetch } = useQuery(RECENT_QUESTIONS, {
    fetchPolicy: 'no-cache',
    context: { queryDeduplication: false },
  });
  const refresh = () => {
    void refetch().catch(() => undefined);
  };

  useLiveChanges(['tasks'], refresh);
  useRefetchOnReturn(refresh);

  if (loading || error || !data?.tasks) {
    return null;
  }

  const zone = resolveTimeZone(timeZone);
  const today = localDateOf(new Date(), zone);
  const questions = openQuestions(
    data.tasks.edges.map(({ node }) => node),
    today,
  ).slice(0, 3);
  if (!questions.length) {
    return null;
  }

  return (
    <section
      aria-label="Questions to revisit"
      className="mb-4 w-full shrink-0 rounded-lg border border-border bg-background p-3 text-left text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold text-foreground">Check again</h2>
        <Link to="/plan/tasks" className="text-xs underline">
          All tasks
        </Link>
      </div>
      <p className="mt-1 text-xs">
        From recent tasks. Choose one to review a draft comparing earlier and newer records.
      </p>
      <ul className="mt-2 divide-y divide-border">
        {questions.map(({ id, question, createdAt }) => (
          <li key={id}>
            <button
              type="button"
              className="w-full rounded-sm py-2.5 text-left text-foreground [overflow-wrap:anywhere] hover:underline"
              onClick={() => openQuestionDraft(navigate, userId, reviewQuestion(question))}
            >
              <span className="block text-xs text-muted-foreground">
                {localDateOf(new Date(createdAt), zone) === today ? 'Saved today' : 'Still open'}
              </span>
              {question}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
