import { Field, Int, ObjectType } from '@nestjs/graphql';

import { Connection } from './Connection';
import { ItemEdge } from './ItemEdge';
import { PageInfo } from './PageInfo';

@ObjectType({ implements: () => [Connection] })
export class ItemConnection implements Connection {
  @Field(() => [ItemEdge])
  edges!: ItemEdge[];

  @Field(() => PageInfo)
  pageInfo!: PageInfo;

  /** The matching library size when the query counted beyond a page or search window. */
  @Field(() => Int, { nullable: true })
  matchingCount?: number | null;

  @Field(() => Int)
  totalCount!: number;
}
