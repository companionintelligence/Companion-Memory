import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Action } from '@/api/types';
import { renderWithProviders } from '@/test/renderWithProviders';

import { FeedPage } from './FeedPage';

const h = vi.hoisted(() => ({
  actions: [] as Action[],
  limit: 0,
}));

vi.mock('@/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api')>();

  return {
    ...actual,
    useActionListService: (limit: number) => {
      h.limit = limit;

      return [
        { data: h.actions.slice(0, limit), loading: false, error: undefined },
        {
          markActionAsSeen: vi.fn(async () => undefined),
          markActionAsDismissed: vi.fn(async () => undefined),
        },
      ];
    },
  };
});

vi.mock('@/common/feature', () => ({
  useFeatures: () => ({ isFeatureEnabled: () => true }),
}));

vi.mock('./useSummariesService', () => ({
  useSummariesService: () => [
    { data: [], loading: false, error: undefined },
    { markSummaryAsSeen: vi.fn(), markSummaryAsDismissed: vi.fn() },
  ],
}));

vi.mock('./useFeedQuestionService', () => ({
  useFeedQuestionService: () => [
    { question: null, submitting: false, error: null },
    { submitAnswer: vi.fn() },
  ],
}));

vi.mock('./ContextPromptCard', () => ({ ContextPromptCard: () => null }));

// The window loads its action by the id in the address on its own (useActionService
// in FeedModal); what this page decides is only whether it mounts.
vi.mock('./FeedModal', () => ({ FeedModal: () => <div data-testid="feed-modal" /> }));

function action(id: string): Action {
  return { id, title: `Action ${id}`, text: `About ${id}`, seen: true, dismissed: false, tags: [] } as Action;
}

beforeEach(() => {
  h.actions = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(action);
});

afterEach(() => vi.clearAllMocks());

describe('FeedPage with a link to one action', () => {
  it('opens the window for an action on the Actions row', async () => {
    renderWithProviders(<FeedPage />, { path: '/today/:id?', route: '/today/a2' });

    expect(await screen.findByTestId('feed-modal')).toBeInTheDocument();
  });

  /**
   * The row holds the newest five. A saved or shared `/today/<id>` used to open
   * the window only while its action was one of those, so once newer actions
   * pushed it off, the link opened plain Today with nothing to say why.
   */
  it('opens the window for an action that is not on the row', async () => {
    expect(h.actions.slice(0, 5).some((item) => item.id === 'a6')).toBe(false);

    renderWithProviders(<FeedPage />, { path: '/today/:id?', route: '/today/a6' });

    expect(await screen.findByTestId('feed-modal')).toBeInTheDocument();
  });

  it('opens no window on plain Today', () => {
    renderWithProviders(<FeedPage />, { path: '/today/:id?', route: '/today' });

    expect(screen.queryByTestId('feed-modal')).not.toBeInTheDocument();
  });
});
