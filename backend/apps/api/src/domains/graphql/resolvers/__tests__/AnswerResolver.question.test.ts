import { type RequestContext } from '@ci/common/context';

import { type AnswerType } from '../../types/AnswerType';
import { AnswerResolver } from '../AnswerResolver';

const CTX = { userId: 'user-1' } as unknown as RequestContext;
const QUESTION_ID = '550e8400-e29b-41d4-a716-446655440000';

function answerNaming(questionId: string | undefined): AnswerType {
  return { __source: { question: questionId === undefined ? undefined : { id: questionId } } } as never;
}

function makeResolver(question: unknown) {
  const questionLoader = { load: jest.fn().mockResolvedValue(question) };

  return { resolver: new AnswerResolver({} as never, questionLoader as never), questionLoader };
}

describe('AnswerType.question', () => {
  it('resolves the question the caller can read', async () => {
    const { resolver, questionLoader } = makeResolver({ id: QUESTION_ID, text: 'Tea or coffee?' });

    const question = await resolver.question(CTX, answerNaming(QUESTION_ID));

    expect(questionLoader.load).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      QUESTION_ID,
    );
    expect(question).toEqual(expect.objectContaining({ text: 'Tea or coffee?' }));
  });

  it('is null when the loader finds no question the caller can read', async () => {
    const { resolver } = makeResolver(null);

    await expect(resolver.question(CTX, answerNaming(QUESTION_ID))).resolves.toBeNull();
  });

  it('is null for an answer that names no question', async () => {
    const { resolver, questionLoader } = makeResolver(null);

    await expect(resolver.question(CTX, answerNaming(undefined))).resolves.toBeNull();
    expect(questionLoader.load).not.toHaveBeenCalled();
  });
});
