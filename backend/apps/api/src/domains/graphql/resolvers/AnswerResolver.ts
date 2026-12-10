import { BadRequestException, UseGuards } from '@nestjs/common';
import { Mutation, Parent, Query, ResolveField, Resolver, Args, ID } from '@nestjs/graphql';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { MaxArraySizePipe } from '@ci/common/pipes';
import { AnswerService, answerTextSchema } from '@ci/domains/intelligence';

import { GraphqlPrivacy } from '../decorators/GraphqlPrivacy';
import { QuestionLoader } from '../loaders/QuestionLoader';
import { AnswerConnection } from '../types/AnswerConnection';
import { AnswerEdge } from '../types/AnswerEdge';
import { AnswerType } from '../types/AnswerType';
import { CreateAnswerInput } from '../types/CreateAnswerInput';
import { GlobalUID } from '../types/GlobalUID';
import { PaginationArgs } from '../types/PaginationArgs';
import { QuestionType } from '../types/QuestionType';
import { UpdateAnswerInput } from '../types/UpdateAnswerInput';
import { Paginator } from '../utils/Paginator';

/**
 * `POST /answers` and `PATCH /answers/:id` run the answer text through
 * `answerTextSchema`; these mutations are the same write by another door and ran
 * nothing, so an answer of any length went in, and a blank one reached the
 * database CHECK and came back a 500. One schema, applied here, makes both a 400
 * and keeps the limit one number.
 */
function checkedAnswerText(text: string): string {
  const result = answerTextSchema.safeParse(text);

  if (!result.success) {
    throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid answer text');
  }

  return text;
}

@UseGuards(JwtOrApiKeyAuthGuard)
@Resolver(() => AnswerType)
export class AnswerResolver {
  constructor(
    private readonly answerService: AnswerService,
    private readonly questionLoader: QuestionLoader,
  ) {}

  @Mutation(() => AnswerType)
  // Plain create: inserts one new answer row and bumps the question's counter.
  @GraphqlPrivacy({ destructive: false })
  async createAnswer(
    @Context() context: RequestContext,
    @Args('input') input: CreateAnswerInput,
  ): Promise<AnswerType> {
    const serviceContext = toServiceContext(context);

    const entity = await this.answerService.create(serviceContext, {
      text: checkedAnswerText(input.answer),
      question: {
        id: input.questionId,
      },
    });

    return AnswerType.toType(entity);
  }

  /**
   * Batch equivalent of N createAnswer calls in a single round-trip. Returns the
   * created answers in input order.
   */
  @Mutation(() => [AnswerType])
  // Batch equivalent of createAnswer: a plain multi-row INSERT, nothing removed
  // or overwritten.
  @GraphqlPrivacy({ destructive: false })
  async createAnswers(
    @Context() context: RequestContext,
    @Args('input', { type: () => [CreateAnswerInput] }, new MaxArraySizePipe())
    input: CreateAnswerInput[],
  ): Promise<AnswerType[]> {
    const serviceContext = toServiceContext(context);

    const answers = await this.answerService.createMany(
      serviceContext,
      input.map((item) => ({
        text: checkedAnswerText(item.answer),
        question: {
          id: item.questionId,
        },
      })),
    );

    return answers.map((answer) => AnswerType.toType(answer));
  }

  @Mutation(() => AnswerType, { nullable: true })
  // AnswerService.update only ever patches this answer's own `text` (and, for a
  // user correction, clears the now-stale confidence/rationale/evidence on the
  // SAME row). The row stays intact and readable throughout.
  @GraphqlPrivacy({ destructive: false })
  async updateAnswer(
    @Context() context: RequestContext,
    @Args('input') input: UpdateAnswerInput,
  ): Promise<AnswerType | null> {
    const serviceContext = toServiceContext(context);

    const id = GlobalUID.parse('answer', input.id);

    const entity = await this.answerService.update(serviceContext, id, {
      text: input.answer === undefined ? undefined : checkedAnswerText(input.answer),
    });

    return entity ? AnswerType.toType(entity) : entity;
  }

  @Mutation(() => Boolean)
  // AnswerService.remove does a HARD `repository.delete` — the row is gone with
  // no restore path in the schema.
  @GraphqlPrivacy({ access: 'delete', destructive: true })
  async removeAnswer(
    @Context() context: RequestContext,
    @Args('id', { type: () => ID }) gid: string,
  ): Promise<boolean> {
    const serviceContext = toServiceContext(context);

    const id = GlobalUID.parse('answer', gid);

    return this.answerService.remove(serviceContext, id);
  }

  @Query(() => AnswerConnection)
  async answers(
    @Context() context: RequestContext,
    @Args() pagination: PaginationArgs,
  ): Promise<AnswerConnection> {
    const serviceContext = toServiceContext(context);

    const entities = await this.answerService.findAll(serviceContext);

    const { slice, pageInfo, totalCount } = Paginator.paginate(entities, {
      ...pagination,
      getId: (entity) => GlobalUID.encode('answer', entity.id),
    });

    const edges: AnswerEdge[] = slice.map((entity) => {
      const node = AnswerType.toType(entity);

      return {
        node,
        cursor: node.id,
      };
    });

    return {
      edges,
      pageInfo,
      totalCount,
    };
  }

  @Query(() => AnswerType, { nullable: true })
  async answer(
    @Context() context: RequestContext,
    @Args('id', { type: () => ID }) gid: string,
  ): Promise<AnswerType | null> {
    const serviceContext = toServiceContext(context);

    const id = GlobalUID.parse('answer', gid);

    const entity = await this.answerService.findById(serviceContext, id);

    return entity ? AnswerType.toType(entity) : null;
  }

  /**
   * Null when the caller cannot read the question the answer names (the loader answers null for it),
   * rather than an error for the whole answer.
   */
  @ResolveField(() => QuestionType, { nullable: true })
  async question(
    @Context() context: RequestContext,
    @Parent() answer: AnswerType,
  ): Promise<QuestionType | null> {
    const serviceContext = toServiceContext(context);

    if (!answer.__source.question?.id) {
      return null;
    }

    const question = await this.questionLoader.load(serviceContext, answer.__source.question.id);

    return question ? QuestionType.toType(question) : null;
  }
}
