import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { openQuestionDraft } from '@/lib/questionDraft';
import { CREATE_TASK } from '@/pages/PlanPage/NewTaskForm';
import { renderWithProviders } from '@/test/renderWithProviders';

import { FOLLOW_UP_PREFIX, openQuestions, questionTask, reviewQuestion } from './followUpTasks';
import { QuestionBrief, RECENT_QUESTIONS } from './QuestionBrief';
import { SaveFollowUp } from './SaveFollowUp';

const flags = vi.hoisted(() => ({ enabled: true }));
vi.mock('@/common/feature', () => ({ useFeatures: () => ({ isFeatureEnabled: () => flags.enabled }) }));
vi.mock('@/hooks/useLiveChanges', () => ({ useLiveChanges: vi.fn() }));
vi.mock('@/lib/questionDraft', () => ({ openQuestionDraft: vi.fn() }));

const question = 'Where is rehearsal?';
const candidate = {
  __typename: 'TaskType',
  id: 't1',
  sourceKind: 'manual',
  status: 'open',
  title: FOLLOW_UP_PREFIX + question,
  deferUntil: null,
  createdAt: '2026-12-16T18:30:00Z',
};

function mutation(success: boolean) {
  return {
    request: { query: CREATE_TASK, variables: { input: { title: FOLLOW_UP_PREFIX + question } } },
    result: {
      data: {
        createTask: {
          __typename: 'CreateTaskPayload',
          success,
          task: success
            ? {
                ...candidate,
                priority: 3,
                description: null,
                parentId: null,
                dueAt: null,
                scheduledFor: null,
                placedOnCalendar: false,
                estimatedMinutes: null,
                completedAt: null,
              }
            : null,
        },
      },
    },
  };
}

describe('Questions to revisit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.enabled = true;
  });
  it('only surfaces active manual questions and respects deferral', () => {
    const tasks = [
      { ...candidate, title: 'Confirm tickets' },
      ...['done', 'proposed', 'archived', 'skipped', 'delegated'].map((status) => ({ ...candidate, status })),
      { ...candidate, sourceKind: 'memory_scan' },
      { ...candidate, createdAt: 'missing' },
      { ...candidate, deferUntil: '2026-12-18' },
      { ...candidate, title: FOLLOW_UP_PREFIX + '  ' },
      { ...candidate, deferUntil: '2026-12-17' },
      { ...candidate, id: 'dupe', title: FOLLOW_UP_PREFIX + question.toUpperCase() },
      { ...candidate, id: 'other', title: FOLLOW_UP_PREFIX + 'What changed?', status: 'in_progress' },
    ];
    expect(openQuestions(tasks, '2026-12-17').map((x) => x.id)).toEqual(['t1', 'other']);
    expect(questionTask('  ')).toBeNull();
    expect(questionTask('x'.repeat(201))).toBeNull();
    expect(questionTask('  ' + question)).toEqual({ title: candidate.title });
  });
  it('requires a signed-in owner and enabled planning', () => {
    flags.enabled = false;
    renderWithProviders(
      <>
        <QuestionBrief userId="u" />
        <SaveFollowUp userId="u" />
      </>,
    );
    expect(screen.queryByRole('textbox')).toBeNull();
    flags.enabled = true;
    renderWithProviders(
      <>
        <QuestionBrief userId="" />
        <SaveFollowUp userId="" />
      </>,
    );
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  it('saves only the edited question on an explicit click', async () => {
    renderWithProviders(<SaveFollowUp userId="u" />, { mocks: [mutation(true)] });
    const submit = screen.getByRole('button', { name: 'Save question to Tasks' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' ' + question + ' ' } });
    fireEvent.click(submit);
    await screen.findByText(/Question saved/);
    expect(screen.getByRole('link')).toHaveAttribute('href', '/plan/tasks');
    expect(openQuestionDraft).not.toHaveBeenCalled();
  });
  it('keeps a refused question for retry and discards it at account change', async () => {
    const view = renderWithProviders(<SaveFollowUp userId="u" />, { mocks: [mutation(false)] });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: question } });
    fireEvent.click(screen.getByRole('button', { name: 'Save question to Tasks' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('textbox')).toHaveValue(question);
    view.rerender(<SaveFollowUp userId="other" />);
    expect(screen.getByRole('textbox')).toHaveValue('');
  });
  it('opens a draft only on click, hides closed items and clears on user change', async () => {
    const result = {
      data: {
        tasks: {
          __typename: 'TaskConnection',
          edges: [
            { __typename: 'TaskEdge', node: candidate },
            {
              __typename: 'TaskEdge',
              node: { ...candidate, id: 't2', title: FOLLOW_UP_PREFIX + 'Old question', status: 'done' },
            },
          ],
        },
      },
    };
    const view = renderWithProviders(<QuestionBrief userId="u" />, {
      mocks: [
        { request: { query: RECENT_QUESTIONS }, result },
        {
          request: { query: RECENT_QUESTIONS },
          result: { data: { tasks: { __typename: 'TaskConnection', edges: [] } } },
        },
      ],
    });
    const button = await screen.findByRole('button', { name: /Where is rehearsal/ });
    expect(screen.queryByText(/Old question/)).toBeNull();
    expect(openQuestionDraft).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(openQuestionDraft).toHaveBeenCalledWith(expect.any(Function), 'u', reviewQuestion(question));
    expect(reviewQuestion(question)).toContain('Do not send');
    view.rerender(<QuestionBrief userId="other" />);
    await waitFor(() => expect(screen.queryByText(question)).toBeNull());
  });
});
