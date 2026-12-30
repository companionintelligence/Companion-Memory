import { Field, Int, ObjectType } from '@nestjs/graphql';

import { Connection } from './Connection';
import { PageInfo } from './PageInfo';
import { ReceiptEdge } from './ReceiptEdge';

@ObjectType({ implements: () => [Connection] })
export class ReceiptConnection implements Connection {
  @Field(() => [ReceiptEdge])
  edges!: ReceiptEdge[];

  @Field(() => PageInfo)
  pageInfo!: PageInfo;

  /** All receipts matching the caller's filters, including those outside the current page. */
  @Field(() => Int)
  totalCount!: number;
}
