import { useRef, useState, type FormEvent } from 'react';

import { useMutation } from '@apollo/client/react';
import { Button, Input } from '@ci/shadcn';
import { Link } from 'react-router-dom';

import { useFeatures } from '@/common/feature';
import { CREATE_TASK } from '@/pages/PlanPage/NewTaskForm';

import { QUESTION_LIMIT, questionTask } from './followUpTasks';

function QuestionForm() {
  const [question, setQuestion] = useState('');
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const [create, { loading }] = useMutation(CREATE_TASK, { refetchQueries: ['GetTasks'] });

  async function save(event: FormEvent) {
    event.preventDefault();
    const input = questionTask(question);
    if (!input || pending.current || saved) {
      return;
    }

    pending.current = true;
    setFailed(false);
    try {
      const result = await create({ variables: { input } });
      if (!result.data?.createTask.success || !result.data.createTask.task?.id) {
        setFailed(true);

        return;
      }

      setSaved(true);
      setQuestion('');
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
    }
  }

  if (saved) {
    return (
      <p role="status" className="mt-2 text-sm">
        Question saved. Revisit it in a new chat or{' '}
        <Link to="/plan/tasks" className="underline">
          manage it in Tasks
        </Link>
        .
      </p>
    );
  }

  return (
    <form onSubmit={save} className="mt-3 flex flex-col gap-2 text-sm">
      <label className="flex min-w-0 flex-col gap-1">
        What should you check again?
        <Input
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          disabled={loading}
          placeholder="Which room is rehearsal in?"
          autoComplete="off"
          maxLength={QUESTION_LIMIT}
          required
        />
      </label>
      <p className="text-xs text-muted-foreground">
        Only this question goes into Tasks. You can review it in a new chat before asking again.
      </p>
      <Button type="submit" size="sm" className="self-start" disabled={loading || !question.trim()}>
        {loading ? 'Saving…' : 'Save question to Tasks'}
      </Button>
      {failed && <p role="alert">Couldn’t confirm the save. Check Tasks before trying again.</p>}
    </form>
  );
}

export function SaveFollowUp({ userId }: { userId: string }) {
  const { isFeatureEnabled } = useFeatures();

  return userId && isFeatureEnabled('planning.enabled') && isFeatureEnabled('planning.page') ? (
    <QuestionForm key={userId} />
  ) : null;
}
