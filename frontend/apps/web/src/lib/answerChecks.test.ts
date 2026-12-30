import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readAnswerChecks, recordAnswerCheck } from './answerChecks';
import { openQuestionDraft, takeQuestionDraft } from './questionDraft';

describe('answer checks on this browser', () => {
  const day = (n: number, hour = 12) => new Date(2026, 11, n, hour).getTime();

  beforeEach(() => {
    localStorage.clear();
  });

  it('counts the first useful answer and first later calendar day within the week once', () => {
    recordAnswerCheck('me', 'wrong-source', day(3));
    expect(recordAnswerCheck('me', 'missing-detail', day(4))?.firstUsefulAt).toBeNull();
    recordAnswerCheck('me', 'useful', day(5));
    expect(recordAnswerCheck('me', 'useful', day(5, 23))?.repeatWithinWeekAt).toBeNull();
    expect(recordAnswerCheck('me', 'useful', day(6, 0))?.repeatWithinWeekAt).toBe(day(6, 0));
    recordAnswerCheck('me', 'useful', day(12));
    recordAnswerCheck('me', 'missing-detail', day(13));
    expect(readAnswerChecks('me')).toEqual({
      firstUsefulAt: day(5),
      repeatWithinWeekAt: day(6, 0),
      lastOutcome: 'missing-detail',
    });
    expect(readAnswerChecks('other')).toBeNull();
  });

  it.each([7, 8])('keeps the repeat window to the following seven local days (%s)', (offset) => {
    recordAnswerCheck('me', 'useful', day(1));
    expect(recordAnswerCheck('me', 'useful', day(1 + offset))?.repeatWithinWeekAt).toBe(
      offset === 7 ? day(8) : null,
    );
  });

  it('survives malformed or blocked device storage', () => {
    localStorage.setItem('ci:answer-checks:me', '{"firstUsefulAt":"tomorrow"}');
    expect(readAnswerChecks('me')).toBeNull();
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    try {
      expect(recordAnswerCheck('me', 'useful')).toBeNull();
    } finally {
      write.mockRestore();
    }
  });

  it('does not expose drafts in the URL, storage or a different account', () => {
    const navigate = vi.fn();
    openQuestionDraft(navigate, 'me', 'Private title');
    expect(JSON.stringify(navigate.mock.calls)).not.toContain('Private title');
    expect(localStorage.length).toBe(0);
    const state = navigate.mock.calls[0]![1].state;
    expect(takeQuestionDraft(state, 'other')).toBeNull();
    expect(takeQuestionDraft(state, 'me')).toBeNull();
  });
});
