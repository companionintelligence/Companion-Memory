import { Field, Int, ObjectType } from '@nestjs/graphql';

@ObjectType()
export class FileTextCoverageType {
  @Field(() => String)
  status!: string;

  @Field(() => String, { nullable: true })
  reason!: string | null;

  @Field(() => Int)
  chunks!: number;

  @Field(() => Int)
  textIndexed!: number;

  @Field(() => Int)
  withoutTerms!: number;

  @Field(() => Int)
  embedded!: number;

  @Field(() => Int)
  mobileIndexed!: number;
}
