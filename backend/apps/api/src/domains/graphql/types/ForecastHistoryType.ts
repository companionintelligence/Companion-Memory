import { Field, Float, Int, ObjectType } from '@nestjs/graphql';

import type { ForecastHistoryBucket, ForecastHistoryDay } from '@ci/domains/predictions';

@ObjectType()
export class ForecastHistoryProbType {
  @Field(() => String)
  label!: string;

  @Field(() => Float)
  probability!: number;
}

@ObjectType()
export class ForecastHistoryBucketType {
  @Field(() => Int)
  bucketIndex!: number;

  @Field(() => String, { nullable: true })
  forecastId!: string | null;

  @Field(() => String)
  issuedAt!: string;

  @Field(() => String, { nullable: true })
  modelFamily!: string | null;

  @Field(() => String, { nullable: true })
  decisionPolicy!: string | null;

  @Field(() => String, {
    nullable: true,
    description: 'The returned activity, when recorded with a known policy.',
  })
  issuedL0!: string | null;

  @Field(() => [ForecastHistoryProbType!]!, {
    description: 'Raw probabilities. Use issuedL0 for the actual model choice.',
  })
  predictedL0!: ForecastHistoryProbType[];

  @Field(() => String, { nullable: true })
  actualL0!: string | null;
}

@ObjectType({ description: 'One past UTC day of logged forecast buckets' })
export class ForecastHistoryDayType {
  @Field(() => String)
  date!: string;

  @Field(() => [ForecastHistoryBucketType!]!)
  buckets!: ForecastHistoryBucketType[];

  static toType(source: ForecastHistoryDay): ForecastHistoryDayType {
    return {
      date: source.date,
      buckets: source.buckets.map((bucket: ForecastHistoryBucket) => ({
        ...bucket,
      })),
    };
  }
}
