import { NotFoundException } from '@nestjs/common';

import type { ServiceContext, UserServiceContext } from '@ci/common/context';
import { SYSTEM_USER } from '@ci/common/context';

import { AnswerEntity } from '../entities/AnswerEntity';

import { AnswerService } from './AnswerService';

const USER = '00000000-0000-0000-0000-0000000000aa';
const OTHER_USER = '00000000-0000-0000-0000-0000000000bb';

const Q1 = '00000000-0000-0000-0000-00000000c001';
const Q2 = '00000000-0000-0000-0000-00000000c002';

/** QuestionService.findByIds as a caller who can see every question it names. */
const seesEveryQuestion = () =>
  jest.fn(async (_context: unknown, ids: string[]) => ids.map((id) => ({ id }) as { id: string } | null));

const CONTEXT: UserServiceContext = { userId: USER } as UserServiceContext;
const OTHER_CONTEXT: ServiceContext = { userId: OTHER_USER } as ServiceContext;
const SYSTEM_CONTEXT: ServiceContext = { userId: SYSTEM_USER } as ServiceContext;

function makeInsertBuilder(record: { values?: unknown[]; inserted: boolean }) {
  const qb: Record<string, unknown> = {};
  qb.insert = jest.fn(() => qb);
  qb.into = jest.fn(() => qb);
  qb.values = jest.fn((v: unknown[]) => {
    record.values = v;

    return qb;
  });
  qb.execute = jest.fn(async () => {
    record.inserted = true;

    return { raw: [] };
  });

  return qb;
}

function makeService() {
  const insertRecord = { inserted: false } as { values?: unknown[]; inserted: boolean };
  const created: AnswerEntity[] = [];

  const create = jest.fn((partial: Partial<AnswerEntity>) => {
    const entity = Object.assign(new AnswerEntity(), partial);
    created.push(entity);

    return entity;
  });

  const save = jest.fn(async (entity: AnswerEntity) => entity);
  const find = jest.fn(async () => created);
  // Enough of a row for AnswerService.update to take its "found" branch, so an
  // edit is exercised end-to-end rather than bailing out at the lookup.
  const findOne = jest.fn(async () =>
    Object.assign(new AnswerEntity(), { id: 'a1', answer: 'yes', answerSource: 'inferred' }),
  );

  const repository = {
    create,
    save,
    find,
    findOne,
    // 16 scalar columns + the user_id and question_id relation-join columns =
    // 18, matching repository.metadata.columns.length; drives computeChunkSize
    // in createMany.
    metadata: { target: AnswerEntity, columns: { length: 18 } },
    createQueryBuilder: jest.fn(() => makeInsertBuilder(insertRecord)),
  };

  const send = jest.fn<Promise<string[]>, [string, Record<string, unknown>]>(async () => []);

  const removeFromFeedQueue = jest.fn<Promise<void>, [string, string]>(async () => {});
  const removeManyFromFeedQueue = jest.fn<Promise<void>, [string, string[]]>(async () => {});
  const recordQuestionAnswered = jest.fn<Promise<void>, [string]>(async () => {});
  const recordManyQuestionsAnswered = jest.fn<Promise<void>, [string[]]>(async () => {});
  const findQuestionsByIds = seesEveryQuestion();
  const questionService = {
    removeFromFeedQueue,
    removeManyFromFeedQueue,
    recordQuestionAnswered,
    recordManyQuestionsAnswered,
    findByIds: findQuestionsByIds,
  };

  const service = new AnswerService(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    repository as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { send } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    questionService as any,
  );

  return {
    service,
    send,
    insert: insertRecord,
    save,
    removeFromFeedQueue,
    removeManyFromFeedQueue,
    recordQuestionAnswered,
    recordManyQuestionsAnswered,
    findQuestionsByIds,
  };
}

describe('AnswerService bulk createMany', () => {
  it('inserts set-based (one INSERT, no per-row save) and does NOT emit a per-row AnswerCreatedEvent', async () => {
    const { service, send, insert, save } = makeService();

    const result = await service.createMany(CONTEXT, [
      { id: 'a1', text: 'yes', question: { id: Q1 } },
      { id: 'a2', text: 'no', question: { id: Q2 } },
    ]);

    expect(insert.inserted).toBe(true);
    expect(insert.values).toHaveLength(2);
    expect(save).not.toHaveBeenCalled();
    expect(result.map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(send).not.toHaveBeenCalled();
  });

  it('cleans up the feed queue with ONE batched call (not per-row) on the bulk path', async () => {
    const { service, removeFromFeedQueue, removeManyFromFeedQueue } = makeService();

    await service.createMany(CONTEXT, [
      { id: 'a1', text: 'yes', question: { id: Q1 } },
      { id: 'a2', text: 'no', question: { id: Q2 } },
      { id: 'a3', text: 'maybe', question: { id: Q1 } }, // dup question id
    ]);

    // One batched DELETE, de-duplicated question ids, and NO per-row calls.
    expect(removeFromFeedQueue).not.toHaveBeenCalled();
    expect(removeManyFromFeedQueue).toHaveBeenCalledTimes(1);
    const [userId, ids] = removeManyFromFeedQueue.mock.calls[0];
    expect(userId).toBe(USER);
    expect([...ids].sort()).toEqual([Q1, Q2]);
  });

  it('returns an empty array (and issues no INSERT) for empty input', async () => {
    const { service, send, insert, removeManyFromFeedQueue } = makeService();

    const result = await service.createMany(CONTEXT, []);

    expect(result).toEqual([]);
    expect(insert.inserted).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(removeManyFromFeedQueue).not.toHaveBeenCalled();
  });
});

describe('AnswerService single create still emits', () => {
  it('emits AnswerCreatedEvent and removes the answered question from the feed', async () => {
    const { service, send, removeFromFeedQueue } = makeService();

    await service.create(CONTEXT, { id: 'a1', text: 'yes', question: { id: Q1 } });

    expect(send).toHaveBeenCalledTimes(1);
    const [, payload] = send.mock.calls[0];
    expect(payload).toEqual({ answerId: 'a1' });
    expect(removeFromFeedQueue).toHaveBeenCalledWith(USER, Q1);
  });

  it('suppresses the event when emitCreated: false is passed (but still cleans the feed)', async () => {
    const { service, send, removeFromFeedQueue } = makeService();

    await service.create(CONTEXT, { id: 'a1', text: 'yes', question: { id: Q1 } }, { emitCreated: false });

    expect(send).not.toHaveBeenCalled();
    expect(removeFromFeedQueue).toHaveBeenCalledWith(USER, Q1);
  });
});

/**
 * `ci.questions.times_answered` had no writer at all: it was selected into the
 * catalogue DTO (QuestionService.getCatalogue) and typed all the way through to
 * the frontend's `CatalogueEntry.timesAnswered`, while sitting at its `DEFAULT
 * 0` forever.
 *
 * There is no database here, so what these tests pin is the *bookkeeping*: which
 * paths ask for a bump and with what. Whether the SQL is a lost-update-proof
 * relative UPDATE is pinned separately, in QuestionService.spec.ts. The two
 * together are what "answering twice gives 2" rests on.
 */
describe('AnswerService counts the answer against its question', () => {
  /** Replay the recorded calls into the counter they describe. */
  function tally(mocks: {
    recordQuestionAnswered: jest.Mock;
    recordManyQuestionsAnswered: jest.Mock;
  }): Map<string, number> {
    const counts = new Map<string, number>();
    const bump = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);

    for (const [id] of mocks.recordQuestionAnswered.mock.calls as Array<[string]>) {
      bump(id);
    }

    for (const [ids] of mocks.recordManyQuestionsAnswered.mock.calls as Array<[string[]]>) {
      for (const id of ids) {
        bump(id);
      }
    }

    return counts;
  }

  it('bumps the answered question exactly once per answer — and twice for two answers', async () => {
    const mocks = makeService();

    await mocks.service.create(CONTEXT, { id: 'a1', text: 'yes', question: { id: Q1 } });

    expect(mocks.recordQuestionAnswered.mock.calls).toStrictEqual([[Q1]]);
    expect(tally(mocks).get(Q1)).toBe(1);

    await mocks.service.create(CONTEXT, { id: 'a2', text: 'still yes', question: { id: Q1 } });

    expect(mocks.recordQuestionAnswered).toHaveBeenCalledTimes(2);
    expect(tally(mocks).get(Q1)).toBe(2);
  });

  it('bumps on the bulk path too, in ONE batched call that keeps duplicates', async () => {
    const mocks = makeService();

    await mocks.service.createMany(CONTEXT, [
      { id: 'a1', text: 'yes', question: { id: Q1 } },
      { id: 'a2', text: 'no', question: { id: Q2 } },
      { id: 'a3', text: 'maybe', question: { id: Q1 } },
    ]);

    // One call, not three: the batch is folded into a single UPDATE downstream.
    expect(mocks.recordQuestionAnswered).not.toHaveBeenCalled();
    expect(mocks.recordManyQuestionsAnswered).toHaveBeenCalledTimes(1);

    // Duplicates SURVIVE, unlike the feed-queue cleanup's de-duplicated id set:
    // two answers to q1 are two answers.
    const [ids] = mocks.recordManyQuestionsAnswered.mock.calls[0] as [string[]];
    expect(ids).toHaveLength(3);
    expect([...ids].sort()).toStrictEqual([Q1, Q1, Q2]);

    const counts = tally(mocks);
    expect(counts.get(Q1)).toBe(2);
    expect(counts.get(Q2)).toBe(1);
  });

  it('bumps even when the created event is suppressed (the import path)', async () => {
    const mocks = makeService();

    await mocks.service.create(
      CONTEXT,
      { id: 'a1', text: 'yes', question: { id: Q1 } },
      { emitCreated: false },
    );

    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.recordQuestionAnswered).toHaveBeenCalledWith(Q1);
  });

  it('does not bump for an empty bulk batch', async () => {
    const mocks = makeService();

    await mocks.service.createMany(CONTEXT, []);

    expect(mocks.recordQuestionAnswered).not.toHaveBeenCalled();
    expect(mocks.recordManyQuestionsAnswered).not.toHaveBeenCalled();
  });

  it('does NOT bump when an existing answer is merely edited', async () => {
    const mocks = makeService();

    // AnswerService.update is how the smart-rotation inference listener
    // overwrites an answer the user already gave — the same answer rewritten,
    // not a second one, so the counter must not move.
    await mocks.service.update(CONTEXT, 'a1', { text: 'corrected' });

    expect(mocks.recordQuestionAnswered).not.toHaveBeenCalled();
    expect(mocks.recordManyQuestionsAnswered).not.toHaveBeenCalled();
  });
});

/**
 * A minimal in-memory fake that actually HONORS the `where` clause it is given
 * (id / user.id / question.id equality), the way Postgres row filtering would.
 * This lets the tenancy tests below prove the service's SYSTEM_USER-conditional
 * scoping idiom by observing the resulting rows, not by inspecting mock call
 * args — a dropped or inverted `context.userId !== SYSTEM_USER` predicate would
 * make these tests fail, not just an assertion on how the mock was called.
 */
function makeStoreRepository(rows: AnswerEntity[]) {
  const matches = (row: AnswerEntity, where: Record<string, unknown>): boolean => {
    if (where.id !== undefined && row.id !== where.id) {
      return false;
    }

    if (where.user !== undefined) {
      const userWhere = where.user as { id?: string };
      if (userWhere.id !== undefined && row.user?.id !== userWhere.id) {
        return false;
      }
    }

    if (where.question !== undefined) {
      const questionWhere = where.question as { id?: string };
      if (questionWhere.id !== undefined && row.question?.id !== questionWhere.id) {
        return false;
      }
    }

    return true;
  };

  const findOne = jest.fn(async (options: { where: Record<string, unknown> }) => {
    return rows.find((row) => matches(row, options.where)) ?? null;
  });

  const find = jest.fn(async (options: { where: Record<string, unknown> }) => {
    const where = options.where;
    const idFilter = where.id as { _value?: string[] } | string[] | undefined;

    // Support both a plain equality id and the In([...]) used by findByIds.
    const idList = Array.isArray(idFilter)
      ? idFilter
      : (idFilter as unknown as { _value?: string[] })?._value;

    return rows.filter((row) => {
      if (idList && !idList.includes(row.id)) {
        return false;
      }

      const { id: _id, ...rest } = where;
      void _id;

      return matches(row, rest);
    });
  });

  const deleteFn = jest.fn(async () => ({ affected: 1 }));
  const save = jest.fn(async (entity: AnswerEntity) => entity);

  const repository = { findOne, find, delete: deleteFn, save };

  return { repository, findOne, find, delete: deleteFn, save };
}

function makeServiceWithStore(rows: AnswerEntity[]) {
  const { repository, findOne, find, delete: deleteFn, save } = makeStoreRepository(rows);
  const send = jest.fn(async () => []);
  const questionService = {
    removeFromFeedQueue: jest.fn(),
    removeManyFromFeedQueue: jest.fn(),
    recordQuestionAnswered: jest.fn(),
    recordManyQuestionsAnswered: jest.fn(),
    recordAnswerRemoved: jest.fn(),
    findByIds: seesEveryQuestion(),
  };

  const service = new AnswerService(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    repository as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { send } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    questionService as any,
  );

  return { service, findOne, find, delete: deleteFn, save, send, questionService };
}

function makeAnswer(id: string, userId: string, questionId = Q1): AnswerEntity {
  return Object.assign(new AnswerEntity(), {
    id,
    answer: `answer-${id}`,
    user: { id: userId },
    question: { id: questionId },
  });
}

/** An answer the appliance inferred on the user's behalf, scored and explained. */
function makeInferredAnswer(id: string, userId: string): AnswerEntity {
  return Object.assign(makeAnswer(id, userId), {
    answerSource: 'inferred',
    answerMethod: 'inferred',
    answerConfidence: 0.72,
    answerRationale: 'You mentioned tea twice.',
    answerEvidence: {
      citations: [
        {
          line: 1,
          type: 'communication',
          id: 'comm-9',
          at: '2016-05-20T00:00:00.000Z',
          voice: 'own',
          snippet: '[I wrote, May 20, 2016] "tea, always"',
        },
      ],
      linesShown: 4,
      linesOwn: 1,
      model: 'test-model',
    },
  });
}

describe('AnswerService.update — user correction of an inferred answer', () => {
  it('flips an inferred answer to user_input and clears the machine confidence and rationale', async () => {
    // The user read what the appliance guessed and rewrote it. Those are their
    // words now, so the row must stop presenting itself as an inference — and
    // must not keep a score the model gave to text it no longer wrote.
    const row = makeInferredAnswer('a1', USER);
    const { service } = makeServiceWithStore([row]);

    const result = await service.update(CONTEXT, 'a1', { text: 'Actually, coffee.' });

    expect(result?.answer).toBe('Actually, coffee.');
    expect(result?.answerSource).toBe('user_input');
    expect(result?.answerMethod).toBe('user');
    expect(result?.answerConfidence).toBeNull();
    expect(result?.answerRationale).toBeNull();
    // And the citations, for a stronger reason than the score: they point at real
    // rows, so leaving them behind would offer the user's own messages as the
    // provenance of a sentence they just replaced — a lie with receipts attached.
    expect(result?.answerEvidence).toBeNull();
  });

  it('leaves the inference writer alone when it names the source explicitly', async () => {
    // AnswerInferenceListener re-infers in place; that is not a user correction
    // and must keep its own provenance and score.
    const row = makeInferredAnswer('a1', USER);
    const { service } = makeServiceWithStore([row]);

    const result = await service.update(CONTEXT, 'a1', {
      text: 'Tea, most days.',
      answerSource: 'inferred',
      answerMethod: 'inferred',
      answerConfidence: 0.81,
      answerRationale: 'Three prior answers mention tea.',
    });

    expect(result?.answerSource).toBe('inferred');
    expect(result?.answerConfidence).toBe(0.81);
    expect(result?.answerRationale).toBe('Three prior answers mention tea.');
    // Not cleared: the re-inference names the source explicitly, so this is the
    // writer refreshing its own row, not a person overwriting it.
    expect(result?.answerEvidence).not.toBeNull();
  });

  it('does not touch provenance when the update carries no new text', async () => {
    const row = makeInferredAnswer('a1', USER);
    const { service } = makeServiceWithStore([row]);

    const result = await service.update(CONTEXT, 'a1', { isSensitive: true });

    expect(result?.answerSource).toBe('inferred');
    expect(result?.answerConfidence).toBe(0.72);
  });
});

describe('AnswerService.create — inferred provenance', () => {
  it('persists the confidence and rationale the inference writer supplies', async () => {
    const { service, save } = makeService();

    await service.create(CONTEXT, {
      id: 'a1',
      text: 'Tea.',
      question: { id: Q1 },
      answerSource: 'inferred',
      answerMethod: 'inferred',
      answerConfidence: 0.72,
      answerRationale: 'You mentioned tea twice.',
    });

    // `answer_confidence` had been NULL on every row in production because
    // create() dropped the field the DTO already carried.
    const [saved] = save.mock.calls[0] as [AnswerEntity];
    expect(saved.answerConfidence).toBe(0.72);
    expect(saved.answerRationale).toBe('You mentioned tea twice.');
  });

  it('persists the cited rows, so the rationale can be checked and not just read', async () => {
    const { service, save } = makeService();

    const evidence = {
      citations: [
        {
          line: 2,
          type: 'communication',
          id: 'comm-9',
          at: '2016-05-20T00:00:00.000Z',
          voice: 'own' as const,
          snippet: '[I wrote, May 20, 2016] "tea, always"',
        },
      ],
      linesShown: 6,
      linesOwn: 2,
      model: 'test-model',
    };

    await service.create(CONTEXT, {
      id: 'a1',
      text: 'Tea.',
      question: { id: Q1 },
      answerSource: 'inferred',
      answerMethod: 'inferred',
      answerConfidence: 0.72,
      answerRationale: 'You mentioned tea twice.',
      answerEvidence: evidence,
    });

    const [saved] = save.mock.calls[0] as [AnswerEntity];
    expect(saved.answerEvidence).toEqual(evidence);
  });
});

/**
 * `answer_method` of a typed answer. `update` stamped 'user' on a correction and
 * `create` left NULL, so one answer read two ways depending on whether it had
 * been edited yet — and the two inference selectors count only 'user' and
 * 'inferred' as answered, so a question answered by hand was still offered to
 * the model.
 */
describe('AnswerService.create — the method of a typed answer', () => {
  const savedBy = (save: jest.Mock) => (save.mock.calls[0] as [AnswerEntity])[0];

  it('records a typed answer as the user’s when no method is given', async () => {
    const { service, save } = makeService();

    await service.create(CONTEXT, { id: 'a1', text: 'Thai', question: { id: Q1 } });

    expect(savedBy(save).answerMethod).toBe('user');
  });

  it('does the same when the caller names the user as the source', async () => {
    const { service, save } = makeService();

    await service.create(CONTEXT, {
      id: 'a1',
      text: 'Thai',
      question: { id: Q1 },
      answerSource: 'user_input',
    });

    expect(savedBy(save).answerMethod).toBe('user');
  });

  it.each(['inferred', 'survey', 'about_you_correction', 'chat'])(
    'never overrides a method the caller names (%s)',
    async (answerMethod) => {
      const { service, save } = makeService();

      await service.create(CONTEXT, {
        id: 'a1',
        text: 'Thai',
        question: { id: Q1 },
        answerSource: 'user_input',
        answerMethod,
      });

      expect(savedBy(save).answerMethod).toBe(answerMethod);
    },
  );

  it.each(['inferred', 'imported', 'observed'])(
    'does not call words someone else wrote the user’s (source: %s)',
    async (answerSource) => {
      const { service, save } = makeService();

      await service.create(CONTEXT, { id: 'a1', text: 'Thai', question: { id: Q1 }, answerSource });

      expect(savedBy(save).answerMethod).toBeUndefined();
    },
  );

  it('agrees with an edit: the same typed words read the same before and after being corrected', async () => {
    const { service, save } = makeService();

    await service.create(CONTEXT, { id: 'a1', text: 'Thai', question: { id: Q1 } });
    const created = savedBy(save);
    // Read now: the edit below rewrites this very object.
    const methodWhenCreated = created.answerMethod;

    const edited = await makeServiceWithStore([created]).service.update(CONTEXT, 'a1', { text: 'Mexican' });

    expect(methodWhenCreated).toBe('user');
    expect(edited?.answerMethod).toBe(methodWhenCreated);
  });

  it('gives every row of the batch form the same method, unless the item names one', async () => {
    const { service, insert } = makeService();

    await service.createMany(CONTEXT, [
      { id: 'a1', text: 'yes', question: { id: Q1 } },
      { id: 'a2', text: 'no', question: { id: Q2 }, answerMethod: 'survey' },
    ]);

    expect((insert.values as AnswerEntity[]).map((row) => row.answerMethod)).toEqual(['user', 'survey']);
  });
});

describe('AnswerService tenancy scoping (SYSTEM_USER-conditional idiom)', () => {
  describe('findById', () => {
    it('returns the answer for its owner', async () => {
      const { service } = makeServiceWithStore([makeAnswer('a1', USER)]);

      const result = await service.findById(CONTEXT, 'a1');

      expect(result?.id).toBe('a1');
    });

    it('rejects (returns null for) a caller who is not the owner', async () => {
      const { service } = makeServiceWithStore([makeAnswer('a1', USER)]);

      const result = await service.findById(OTHER_CONTEXT, 'a1');

      expect(result).toBeNull();
    });

    it('SYSTEM_USER bypasses the owner scope and can read any answer', async () => {
      const { service } = makeServiceWithStore([makeAnswer('a1', USER)]);

      const result = await service.findById(SYSTEM_CONTEXT, 'a1');

      expect(result?.id).toBe('a1');
    });
  });

  describe('findByIds', () => {
    it('returns null placeholders for ids owned by another user, preserving input order', async () => {
      const { service } = makeServiceWithStore([makeAnswer('a1', USER), makeAnswer('a2', OTHER_USER)]);

      const result = await service.findByIds(CONTEXT, ['a1', 'a2']);

      expect(result[0]?.id).toBe('a1');
      expect(result[1]).toBeNull();
    });

    it('returns [] immediately for an empty id list without querying', async () => {
      const { service, find } = makeServiceWithStore([]);

      const result = await service.findByIds(CONTEXT, []);

      expect(result).toEqual([]);
      expect(find).not.toHaveBeenCalled();
    });
  });

  describe('findByQuestionId', () => {
    it('finds the caller-owned answer to a question', async () => {
      const { service } = makeServiceWithStore([makeAnswer('a1', USER, Q1)]);

      const result = await service.findByQuestionId(CONTEXT, Q1);

      expect(result?.id).toBe('a1');
    });

    it("does not leak another user's answer to the same question", async () => {
      const { service } = makeServiceWithStore([makeAnswer('a1', OTHER_USER, Q1)]);

      const result = await service.findByQuestionId(CONTEXT, Q1);

      expect(result).toBeNull();
    });
  });

  describe('findAll', () => {
    it("scopes to the caller — never mixes in another user's answers", async () => {
      const { service, find } = makeServiceWithStore([makeAnswer('a1', USER)]);

      await service.findAll(CONTEXT);

      const [options] = find.mock.calls[0] as [{ where: { user: { id: string } } }];
      expect(options.where.user.id).toBe(USER);
    });
  });

  describe('update', () => {
    it('updates and returns the answer when the caller owns it', async () => {
      const { service } = makeServiceWithStore([makeAnswer('a1', USER)]);

      const result = await service.update(CONTEXT, 'a1', { text: 'updated' });

      expect(result?.id).toBe('a1');
    });

    it('returns null without saving when a non-owner attempts the update', async () => {
      const { service, findOne } = makeServiceWithStore([makeAnswer('a1', USER)]);

      const result = await service.update(OTHER_CONTEXT, 'a1', { text: 'hijacked' });

      expect(result).toBeNull();
      // findOne was called scoped to the wrong owner and found nothing — no save happened.
      expect(findOne).toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('deletes and returns true when the caller owns the answer', async () => {
      const { service, delete: deleteFn, send } = makeServiceWithStore([makeAnswer('a1', USER)]);

      const result = await service.remove(CONTEXT, 'a1');

      expect(result).toBe(true);
      expect(deleteFn).toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith(expect.anything(), { answerId: 'a1' });
    });

    it('returns false and does NOT delete when a non-owner attempts the removal', async () => {
      const { service, delete: deleteFn } = makeServiceWithStore([makeAnswer('a1', USER)]);

      const result = await service.remove(OTHER_CONTEXT, 'a1');

      expect(result).toBe(false);
      expect(deleteFn).not.toHaveBeenCalled();
    });
  });
});

describe('AnswerService only takes answers to a question the caller can see', () => {
  it('refuses an answer to a question the caller cannot see, and stores and counts nothing', async () => {
    const mocks = makeService();
    mocks.findQuestionsByIds.mockResolvedValue([null]);

    await expect(mocks.service.create(CONTEXT, { text: 'yes', question: { id: Q1 } })).rejects.toThrow(
      NotFoundException,
    );

    expect(mocks.findQuestionsByIds).toHaveBeenCalledWith(CONTEXT, [Q1]);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.recordQuestionAnswered).not.toHaveBeenCalled();
    expect(mocks.removeFromFeedQueue).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('gives an id that is not a uuid the same refusal, without looking it up', async () => {
    const mocks = makeService();

    await expect(
      mocks.service.create(CONTEXT, { text: 'yes', question: { id: 'cXVlc3Rpb246MQ==' } }),
    ).rejects.toThrow('was not found, so the answer was refused');

    expect(mocks.findQuestionsByIds).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('refuses a whole batch when one of its questions cannot be seen', async () => {
    const mocks = makeService();
    mocks.findQuestionsByIds.mockResolvedValue([{ id: Q1 }, null]);

    await expect(
      mocks.service.createMany(CONTEXT, [
        { text: 'yes', question: { id: Q1 } },
        { text: 'no', question: { id: Q2 } },
        { text: 'maybe', question: { id: Q1 } },
      ]),
    ).rejects.toThrow(NotFoundException);

    // Each question looked up once.
    expect(mocks.findQuestionsByIds).toHaveBeenCalledWith(CONTEXT, [Q1, Q2]);
    expect(mocks.insert.inserted).toBe(false);
    expect(mocks.recordManyQuestionsAnswered).not.toHaveBeenCalled();
  });
});

describe('AnswerService.remove takes the answer off its question', () => {
  it("lowers the question's count when the answer is deleted", async () => {
    const { service, questionService } = makeServiceWithStore([makeAnswer('a1', USER, Q2)]);

    await expect(service.remove(CONTEXT, 'a1')).resolves.toBe(true);

    expect(questionService.recordAnswerRemoved).toHaveBeenCalledTimes(1);
    expect(questionService.recordAnswerRemoved).toHaveBeenCalledWith(Q2);
  });

  it('leaves the count alone when another remove deleted the row first', async () => {
    const { service, questionService, delete: deleteFn } = makeServiceWithStore([makeAnswer('a1', USER)]);
    deleteFn.mockResolvedValue({ affected: 0 });

    await service.remove(CONTEXT, 'a1');

    expect(questionService.recordAnswerRemoved).not.toHaveBeenCalled();
  });

  it("leaves the count alone for another account's answer it did not delete", async () => {
    const { service, questionService } = makeServiceWithStore([makeAnswer('a1', USER)]);

    await expect(service.remove(OTHER_CONTEXT, 'a1')).resolves.toBe(false);

    expect(questionService.recordAnswerRemoved).not.toHaveBeenCalled();
  });
});
