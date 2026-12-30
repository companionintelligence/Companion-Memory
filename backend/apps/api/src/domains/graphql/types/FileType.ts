import { Field, ID, ObjectType, Float, Directive } from '@nestjs/graphql';

import { type SignedFile } from '@ci/domains/files';

import { EntityTagType } from './EntityTagType';
import { GlobalUID } from './GlobalUID';
import { Node } from './Node';
import { Taggable } from './Taggable';

@ObjectType({ implements: () => [Node, Taggable] })
export class FileType implements Node, Taggable {
  __typename = FileType.name;

  __source!: SignedFile;

  @Field(() => ID)
  id!: string;

  @Field(() => String, { nullable: true })
  filename!: string | null;

  @Field(() => String)
  contentType!: string;

  @Field(() => Float, { nullable: true })
  size!: number | null;

  @Field(() => String, { nullable: true })
  title!: string | null;

  @Field(() => String, { nullable: true })
  description!: string | null;

  @Field(() => String, { nullable: true })
  externalId!: string | null;

  @Directive('@cacheControl(maxAge: 3600)')
  @Field(() => String, { nullable: true })
  sourceUrl!: string | null;

  // `items` is declared by FileResolver's @ResolveField, not here. It used to be
  // declared in both places, and the duplicate closed a module cycle —
  // FileType -> ItemConnection -> ItemEdge -> ItemType -> FileType — that
  // `emitDecoratorMetadata` makes EAGER: whichever of the two modules is
  // required first wins, and entering the ring at ItemType throws
  // "Cannot access 'ItemType' before initialization". In the running app
  // FileResolver happened to load first, so it only ever bit a test importing
  // ItemResolver on its own. The resolver's declaration carries the paging args
  // this one never had, so it was always the real one; dropping it here changes
  // no schema and breaks the ring.

  @Field(() => [EntityTagType])
  tags!: EntityTagType[];

  @Field(() => String, { nullable: true })
  parseStatus!: string | null;

  @Field(() => String, { nullable: true })
  parseError!: string | null;

  @Field(() => Date, { nullable: true })
  parsedAt!: Date | null;

  @Field(() => Date)
  createdAt!: Date;

  @Field(() => Date)
  updatedAt!: Date;

  static toType(file: SignedFile): FileType {
    return {
      __typename: FileType.name,
      __source: file,
      id: GlobalUID.encode('file', file.id),
      filename: file.filename,
      contentType: file.contentType,
      size: file.size ? Number(file.size) : null,
      title: file.title,
      description: file.description,
      externalId: file.externalId,
      sourceUrl: file.url,
      tags: [], // Hydrated by resolver
      // Only FileResolver can authorize these diagnostics, including on a
      // file nested under a shared item or a search result.
      parseStatus: null,
      parseError: null,
      parsedAt: null,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
    };
  }
}
