import type { NavigateFunction } from 'react-router-dom';
import { v7 as uuid7 } from 'uuid';

import { CHAT_BASE } from '@/pages/ChatPage/chatPaths';

// Browser history carries only a one-use key. The question itself stays in this tab's
// memory until Chat opens, and cannot be revived by Back or read by a different account.
let pending: { key: string; userId: string; question: string } | null = null;

export function openQuestionDraft(navigate: NavigateFunction, userId: string, question: string) {
  if (!userId || !question.trim()) {
    return;
  }

  pending = { key: uuid7(), userId, question: question.trim() };
  void navigate(CHAT_BASE, { state: { questionDraft: pending.key } });
}

export function takeQuestionDraft(state: unknown, userId: string): string | null {
  if (
    !pending ||
    !state ||
    typeof state !== 'object' ||
    !('questionDraft' in state) ||
    state.questionDraft !== pending.key
  ) {
    return null;
  }

  const draft = pending;
  pending = null;

  return draft.userId === userId ? draft.question : null;
}
