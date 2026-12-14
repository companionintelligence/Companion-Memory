import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, QueryFailedError } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { PgErrorCode } from '@ci/common/constants';
import { SYSTEM_USER, UserServiceContext, type ServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { withoutUndefined } from '@ci/common/persistence';
import { ThreadService } from '@ci/domains/conversations';
import {
  ConceptService,
  CommunicationService,
  ContentService,
  CalendarEventService,
  changedFieldsBetween,
  GraphDeltaWriter,
  ItemService,
  PersonService,
  PlaceService,
} from '@ci/domains/memory';
import { NoteService } from '@ci/domains/notes';

import { type Relationship, RelationshipEntity } from '../entities/RelationshipEntity';
import { isSymmetric, normalizeRelationship } from '../relationshipNormalize';
import {
  type CreateRelationshipDto,
  type UpdateRelationshipDto,
  RelationshipType,
  RelationshipMap,
} from '../types';

/**
 * A `date` column as `YYYY-MM-DD`, however it arrives: TypeORM reads one back
 * as that string, and `updateRelationship` hands in the GraphQL `Date` scalar's
 * value, a Date at UTC midnight of the day.
 */
function dateOnly(value: Date | string | null | undefined): string | null {
  if (value == null) {
    return null;
  }

  if (typeof value === 'string') {
    return value.slice(0, 10);
  }

  return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
}

/**
 * `data` with `startDate` and `endDate` as the UTC days the `date` columns get. Handed a Date,
 * TypeORM writes the API process's local day, so the UTC midnight the GraphQL scalar makes of
 * `2026-12-10` was saved as December 9 by an API running west of UTC. A `YYYY-MM-DD` string goes
 * in as it is, which is also what TypeORM reads back, so the entity's `Date` type is loose here as
 * it is on every read. Absent keys stay absent and `null` still clears.
 */
function withUtcDays<T extends { startDate?: Date | null; endDate?: Date | null }>(data: T): T {
  return {
    ...data,
    ...(data.startDate !== undefined && { startDate: dateOnly(data.startDate) as unknown as Date | null }),
    ...(data.endDate !== undefined && { endDate: dateOnly(data.endDate) as unknown as Date | null }),
  };
}

@Injectable()
export class RelationshipService {
  constructor(
    @InjectRepository(RelationshipEntity)
    private readonly relationshipRepository: Repository<RelationshipEntity>,
    private readonly conceptService: ConceptService,
    private readonly communicationService: CommunicationService,
    private readonly contentService: ContentService,
    private readonly eventService: CalendarEventService,
    private readonly itemService: ItemService,
    private readonly noteService: NoteService,
    private readonly personService: PersonService,
    private readonly placeService: PlaceService,
    private readonly threadService: ThreadService,
    private readonly logger: LoggerService,
    // Change History. Optional so unit harnesses that build the service by hand
    // keep working; MemoryModule always provides it.
    @Optional() private readonly graphDeltaWriter?: GraphDeltaWriter,
  ) {
    this.logger.setContext(RelationshipService.name);
  }

  private async findNodeById(
    context: ServiceContext,
    nodeId: string,
    nodeType: string,
  ): Promise<unknown | null> {
    switch (nodeType) {
      case 'concept':
        return await this.conceptService.findById(context, nodeId);
      case 'communication':
        return await this.communicationService.findById(context, nodeId);
      case 'content':
        return await this.contentService.findById(context, nodeId);
      case 'event':
        return await this.eventService.findById(context, nodeId);
      case 'item':
        return await this.itemService.findById(context, nodeId);
      case 'note':
        return await this.noteService.findById(context, nodeId);
      case 'person':
        return await this.personService.findById(context, nodeId);
      case 'place':
        return await this.placeService.findById(context, nodeId);
      case 'thread':
        return await this.threadService.findById(context, nodeId);
      default:
        throw new Error(`Unknown node type: ${nodeType}`);
    }
  }

  /**
   * Maps a free-form relationship-type string onto the canonical RelationshipType
   * (via {@link normalizeRelationship}) and verifies it is allowed between the
   * given from/to node types per RelationshipMap. Returns null if unknown,
   * rejected (`IS`), or not permitted for the endpoint pair.
   */
  resolveType(raw: string, fromType: string, toType: string): keyof typeof RelationshipType | null {
    const normalized = normalizeRelationship(raw);

    if (normalized == null || normalized.reject) {
      return null;
    }

    let from = fromType;
    let to = toType;

    if (normalized.swapEndpoints) {
      from = toType;
      to = fromType;
    }

    const fromMap = RelationshipMap[from as keyof typeof RelationshipMap];

    if (!fromMap || !(to in fromMap)) {
      return null;
    }

    const allowed = fromMap[to as keyof typeof fromMap] as readonly RelationshipType[];

    return allowed.includes(normalized.type) ? (normalized.type as keyof typeof RelationshipType) : null;
  }

  /**
   * Canonicalise + allowlist a create/upsert DTO. Swaps endpoints for inverse
   * aliases, stamps symmetric `isBidirectional`, merges alias properties and
   * turns the dates into the UTC days the `date` columns get ({@link withUtcDays}).
   */
  private prepareWrite(data: CreateRelationshipDto): CreateRelationshipDto {
    const normalized = normalizeRelationship(data.type);

    if (normalized == null) {
      throw new Error(`Unknown relationship type: ${data.type}`);
    }

    if (normalized.reject) {
      throw new Error(normalized.reject.reason);
    }

    let fromNodeId = data.fromNodeId;
    let fromNodeType = data.fromNodeType;
    let toNodeId = data.toNodeId;
    let toNodeType = data.toNodeType;

    if (normalized.swapEndpoints) {
      fromNodeId = data.toNodeId;
      fromNodeType = data.toNodeType;
      toNodeId = data.fromNodeId;
      toNodeType = data.fromNodeType;
    }

    if (!(fromNodeType in RelationshipMap)) {
      throw new Error(`Cannot create relationship from type ${fromNodeType}`);
    }

    const fromMap = RelationshipMap[fromNodeType as keyof typeof RelationshipMap];

    if (!(toNodeType in fromMap)) {
      throw new Error(`Cannot create relationship from ${fromNodeType} to ${toNodeType}`);
    }

    const allowedTypes = fromMap[toNodeType as keyof typeof fromMap] as readonly RelationshipType[];

    if (!allowedTypes.includes(normalized.type)) {
      throw new Error(
        `Cannot create relationship of type ${normalized.type} from ${fromNodeType} to ${toNodeType} ` +
          `(cell not in RelationshipMap; nearest: ${allowedTypes.slice(0, 3).join(', ') || 'none'})`,
      );
    }

    if (normalized.type === RelationshipType.ASSOCIATED_WITH) {
      this.logger.warn('ASSOCIATED_WITH used as fallback — prefer a specific matrix type', {
        fromNodeType,
        toNodeType,
        caller: 'RelationshipService',
      });
    }

    return {
      ...withUtcDays(data),
      fromNodeId,
      fromNodeType,
      toNodeId,
      toNodeType,
      type: normalized.type as keyof typeof RelationshipType,
      isBidirectional: isSymmetric(normalized.type) ? true : (data.isBidirectional ?? false),
      properties: {
        ...(typeof data.properties === 'object' && data.properties != null ? data.properties : {}),
        ...(normalized.properties ?? {}),
      },
    };
  }

  async create(context: UserServiceContext, data: CreateRelationshipDto): Promise<Relationship | null> {
    const prepared = this.prepareWrite(data);

    const fromNode = await this.findNodeById(context, prepared.fromNodeId, prepared.fromNodeType);

    if (fromNode == null) {
      throw new Error(`Node with id ${prepared.fromNodeId} and type ${prepared.fromNodeType} not found`);
    }

    const toNode = await this.findNodeById(context, prepared.toNodeId, prepared.toNodeType);

    if (toNode == null) {
      throw new Error(`Node with id ${prepared.toNodeId} and type ${prepared.toNodeType} not found`);
    }

    const record = this.relationshipRepository.create({
      id: uuidv7(),
      ...prepared,
      userId: context.userId,
    });

    try {
      const entity = await this.relationshipRepository.save(record);

      await this.recordDelta(entity, 'created', 'RelationshipService.create');

      return RelationshipEntity.toEgressType(entity);
    } catch (err: unknown) {
      // There is a uniqueness constraint on relationships to prevent duplicates
      // But it may be too narrowly-defined, as it's only a combination of
      // to/from/type, and we may want to expand that to include the start/end
      // dates. For now, try to find the existing relationship and return it if
      // we hit a duplicate key error.
      if (err instanceof QueryFailedError && err.driverError?.code === PgErrorCode.UNIQUE_VIOLATION) {
        this.logger.log('Attempted to create duplicate relationship', {
          fromNodeId: prepared.fromNodeId,
          toNodeId: prepared.toNodeId,
          type: prepared.type,
        });

        const existing = await this.relationshipRepository.findOne({
          where: {
            fromNodeId: prepared.fromNodeId,
            fromNodeType: prepared.fromNodeType,
            toNodeId: prepared.toNodeId,
            toNodeType: prepared.toNodeType,
            type: prepared.type,
            userId: context.userId,
          },
        });

        return existing ? RelationshipEntity.toEgressType(existing) : null;
      } else {
        throw err;
      }
    }
  }

  /**
   * {@link create} for a batch: one multi-row `INSERT ... ON CONFLICT DO
   * NOTHING`, returning the rows this call inserted. A duplicate of an existing
   * active edge (relationships_unique_directed_idx) is skipped silently, which
   * is what create()'s catch-23505-then-findOne path did one row at a time;
   * duplicates within the batch collapse on the same key first, since the
   * statement cannot touch one arbiter row twice.
   *
   * No per-row node lookups: create() SELECTs both endpoints before every
   * insert, and the one caller of this (PromoteService) has just fetched or
   * created every Person it links, so that is a round trip per edge for nothing.
   *
   * The statement itself still asks that both ends of an edge are rows of the
   * owner, and leaves out an edge that fails that. `ci.relationships` has no key
   * to `ci.entities`, so without it a person deleted after the caller resolved
   * them (from the People page or by `memory.forget`, while a sync page was
   * being written) got an edge that names nothing. Such an edge is left out like
   * a duplicate is, and is not among the rows returned. A delete that commits
   * while the statement runs can still get past it.
   */
  async createMany(context: UserServiceContext, data: CreateRelationshipDto[]): Promise<Relationship[]> {
    if (data.length === 0) {
      return [];
    }

    const byKey = new Map<string, RelationshipEntity>();

    for (const item of data) {
      const prepared = this.prepareWrite(item);
      const key = `${prepared.fromNodeId}\u0000${prepared.toNodeId}\u0000${prepared.type}`;

      if (!byKey.has(key)) {
        byKey.set(
          key,
          this.relationshipRepository.create({ id: uuidv7(), ...prepared, userId: context.userId }),
        );
      }
    }

    const rows = [...byKey.values()];
    // Explicit SQL rather than the query builder's `.orIgnore().returning()`:
    // the builder maps RETURNING values back onto the entity objects it was
    // given BY POSITION, so with one of two rows skipped by the conflict the
    // surviving id landed on the wrong object and both read as inserted.
    // The conflict target names the partial index outright. Dates go through
    // dateOnly() because the columns are `date`, as the entity declares.
    const result = await this.relationshipRepository.manager.query<Array<{ relationship_id: string }>>(
      `INSERT INTO ci.relationships
         (relationship_id, from_entity_id, from_entity_type, to_entity_id, to_entity_type, relationship_type,
          strength, is_bidirectional, start_date, end_date, owner_user_id, properties)
       SELECT t.relationship_id, t.from_entity_id, t.from_entity_type, t.to_entity_id, t.to_entity_type,
              t.relationship_type, COALESCE(t.strength, 1.0), COALESCE(t.is_bidirectional, false),
              t.start_date, t.end_date, t.owner_user_id, COALESCE(t.properties, '{}'::jsonb)
         FROM jsonb_to_recordset($1::jsonb) AS t(
                relationship_id uuid, from_entity_id uuid, from_entity_type text, to_entity_id uuid,
                to_entity_type text, relationship_type text, strength double precision,
                is_bidirectional boolean, start_date date, end_date date, owner_user_id uuid,
                properties jsonb, ord int)
        WHERE EXISTS (SELECT 1 FROM ci.entities e
                       WHERE e.entity_id = t.from_entity_id AND e.owner_user_id = t.owner_user_id)
          AND EXISTS (SELECT 1 FROM ci.entities e
                       WHERE e.entity_id = t.to_entity_id AND e.owner_user_id = t.owner_user_id)
        ORDER BY t.ord
       ON CONFLICT (from_entity_id, to_entity_id, relationship_type) WHERE is_active = TRUE DO NOTHING
       RETURNING relationship_id`,
      [
        JSON.stringify(
          rows.map((row, ord) => ({
            ord,
            relationship_id: row.id,
            from_entity_id: row.fromNodeId,
            from_entity_type: row.fromNodeType,
            to_entity_id: row.toNodeId,
            to_entity_type: row.toNodeType,
            relationship_type: row.type,
            strength: row.strength ?? null,
            is_bidirectional: row.isBidirectional ?? null,
            start_date: dateOnly(row.startDate),
            end_date: dateOnly(row.endDate),
            owner_user_id: row.userId,
            properties: row.properties ?? {},
          })),
        ),
      ],
    );
    const insertedIds = new Set(result.map((row) => row.relationship_id));
    const inserted = rows.filter((row) => insertedIds.has(row.id));

    await this.graphDeltaWriter?.recordMany(
      inserted.map((relationship) => ({
        nodeType: 'relationship' as const,
        changeType: 'created' as const,
        relationshipId: relationship.id,
        relationshipType: relationship.type,
        fromEntityId: relationship.fromNodeId,
        toEntityId: relationship.toNodeId,
        ownerUserId: relationship.userId,
        changeSource: 'RelationshipService.createMany',
        changedByUserId: relationship.userId,
        changedFields: {
          relationship_type: { new: relationship.type },
          from_entity_id: { new: relationship.fromNodeId },
          to_entity_id: { new: relationship.toNodeId },
          properties: { new: relationship.properties ?? {} },
        },
      })),
    );

    return inserted.map((entity) => RelationshipEntity.toEgressType(entity));
  }

  // There are some relationships where multiple identical relationships should
  // not exist. For example, a user should not have multiple "FRIENDS_WITH"
  // relationships to the same person. This upsert method checks for existing
  // relationships by type, and start and end node ids before creating a new
  // one.
  //
  // Note that there are some cases where a start date should only be updated if
  // the new date is earlier than the existing one, or an end date should only
  // be updated if the new date is later than the existing one. This logic is
  // not implemented here, but could be added in the future if needed. E.g. is
  // discovering friends from different social media sources.
  async upsert(context: UserServiceContext, data: CreateRelationshipDto): Promise<Relationship> {
    const prepared = this.prepareWrite(data);

    const fromNode = await this.findNodeById(context, prepared.fromNodeId, prepared.fromNodeType);

    if (fromNode == null) {
      throw new Error(`Node with id ${prepared.fromNodeId} and type ${prepared.fromNodeType} not found`);
    }

    const toNode = await this.findNodeById(context, prepared.toNodeId, prepared.toNodeType);

    if (toNode == null) {
      throw new Error(`Node with id ${prepared.toNodeId} and type ${prepared.toNodeType} not found`);
    }

    let record = await this.relationshipRepository.findOne({
      where: {
        fromNodeId: prepared.fromNodeId,
        toNodeId: prepared.toNodeId,
        type: prepared.type,
        userId: context.userId,
      },
    });

    if (record == null) {
      record = this.relationshipRepository.create({
        id: uuidv7(),
        ...prepared,
        userId: context.userId,
      });
    } else {
      const { id, properties, type, toNodeId, fromNodeId, ...updateData } = prepared;

      Object.assign(record, withoutUndefined(updateData));
      record.isBidirectional = prepared.isBidirectional ?? record.isBidirectional;
      // TODO: Merge properties instead of ignoring them.
    }

    const entity = await this.relationshipRepository.save(record);

    return RelationshipEntity.toEgressType(entity);
  }

  async findAll(context: ServiceContext): Promise<Relationship[]> {
    const entities = await this.relationshipRepository.find({
      where: {
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
    });

    return entities.map((entity) => RelationshipEntity.toEgressType(entity));
  }

  async findById(context: ServiceContext, id: string): Promise<Relationship | null> {
    const entity = await this.relationshipRepository.findOne({
      where: {
        id,
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
    });

    return entity ? RelationshipEntity.toEgressType(entity) : null;
  }

  async findByIds(context: ServiceContext, ids: string[]): Promise<(Relationship | null)[]> {
    const results = await this.relationshipRepository.find({
      where: {
        id: In(ids),
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
    });

    const map = new Map(results.map((entity) => [entity.id, RelationshipEntity.toEgressType(entity)]));

    return ids.map((id) => map.get(id) ?? null);
  }

  async update(
    context: ServiceContext,
    id: string,
    data: UpdateRelationshipDto,
  ): Promise<Relationship | null> {
    const record = await this.relationshipRepository.findOne({
      where: {
        id,
        ...(context.userId !== SYSTEM_USER && {
          userId: context.userId,
        }),
      },
    });

    if (record == null) {
      return null;
    }

    // As it was, for Change History: `record` is mutated in place below.
    const before = { ...record };

    Object.assign(record, withoutUndefined(withUtcDays(data)));

    const updatedEntity = await this.relationshipRepository.save(record);

    // This re-fetch is load-bearing, not redundant: `record` above was mutated
    // via `Object.assign`, and before withoutUndefined() guarded that call, an
    // untouched field arriving as `key: undefined` (RelationshipResolver.
    // updateRelationship builds its DTO with every key always present) clobbered
    // the in-memory entity even though save() correctly left the column alone in
    // SQL. Re-reading from the database is what kept `record`'s corruption from
    // ever reaching a caller — RelationshipType.isBidirectional is non-nullable
    // in the GraphQL schema, so returning the clobbered in-memory entity instead
    // of this fresh read would throw on the very first omitted-field update.
    // withoutUndefined() now fixes the root cause too, but removing this line
    // would still remove the only thing that caught it (see TaskService#update,
    // #2703, where the same class of bug shipped without this safety net).
    const entity = await this.findById(context, updatedEntity.id);

    // Against the re-read row, not `updatedEntity`: that still holds the values
    // as sent, the re-read holds what was stored.
    if (entity) {
      await this.recordUpdate(before, entity);
    }

    return RelationshipEntity.toEgressType(entity!);
  }

  /**
   * The Change History row for a link edited in the app (`updateRelationship`):
   * what moved among its type, strength, dates and properties, with both ends so
   * both people's histories show it. Nothing when nothing moved.
   */
  private async recordUpdate(before: Relationship, after: Relationship): Promise<void> {
    const fields = (row: Relationship) => ({
      relationship_type: row.type,
      strength: row.strength,
      is_bidirectional: row.isBidirectional,
      start_date: dateOnly(row.startDate),
      end_date: dateOnly(row.endDate),
      properties: row.properties ?? {},
    });
    const changedFields = changedFieldsBetween(fields(before), fields(after), [
      'relationship_type',
      'strength',
      'is_bidirectional',
      'start_date',
      'end_date',
      'properties',
    ]);

    if (Object.keys(changedFields).length === 0) {
      return;
    }

    await this.graphDeltaWriter?.record({
      nodeType: 'relationship',
      changeType: 'updated',
      relationshipId: after.id,
      relationshipType: after.type,
      fromEntityId: after.fromNodeId,
      toEntityId: after.toNodeId,
      ownerUserId: after.userId,
      changeSource: 'RelationshipService.update',
      changedByUserId: after.userId,
      changedFields,
    });
  }

  async delete(context: ServiceContext, id: string): Promise<boolean> {
    const where = {
      id,
      ...(context.userId !== SYSTEM_USER && {
        userId: context.userId,
      }),
    };
    const existing = this.graphDeltaWriter ? await this.relationshipRepository.findOne({ where }) : null;
    const result = await this.relationshipRepository.delete(where);
    const deleted = result.affected != null && result.affected > 0;

    if (deleted && existing) {
      await this.recordDelta(existing, 'deleted', 'RelationshipService.delete');
    }

    return deleted;
  }

  /**
   * The Change History row for a link made or removed in the app. Both people's
   * histories read it, through its from and to entity ids.
   */
  private async recordDelta(
    relationship: RelationshipEntity,
    changeType: 'created' | 'deleted',
    changeSource: string,
  ): Promise<void> {
    const side = changeType === 'created' ? 'new' : 'old';

    await this.graphDeltaWriter?.record({
      nodeType: 'relationship',
      changeType,
      relationshipId: relationship.id,
      relationshipType: relationship.type,
      fromEntityId: relationship.fromNodeId,
      toEntityId: relationship.toNodeId,
      ownerUserId: relationship.userId,
      changeSource,
      changedByUserId: relationship.userId,
      changedFields: {
        relationship_type: { [side]: relationship.type },
        from_entity_id: { [side]: relationship.fromNodeId },
        to_entity_id: { [side]: relationship.toNodeId },
        properties: { [side]: relationship.properties ?? {} },
      },
    });
  }
}
