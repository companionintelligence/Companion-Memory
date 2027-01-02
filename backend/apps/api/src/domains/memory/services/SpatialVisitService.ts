import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, type EntityManager, QueryFailedError } from 'typeorm';

import type { UserServiceContext } from '@ci/common/context';

import {
  designPreview,
  designReferencesMatch,
  designState,
  nextDesign,
  onPlan,
  visibleDesign,
  type DesignRequest,
} from '../spatialDesign';
import { spatialPlan, dialogueState, nextDialogue, type DialogueRequest } from '../spatialDialogue';
import { nextRoom, roomState, type RoomRequest } from '../spatialRoom';
import {
  compareSpatialVisits,
  observationTime,
  spatialId,
  spatialVisitSchema,
  spatialVisitSummarySchema,
  visitTiming,
  type SpatialVisit,
} from '../spatialVisit';

type Authorize = (pair?: { before: SpatialVisit; after: SpatialVisit }) => string | undefined;
type SnapshotRow = { snapshot: unknown };
type Receipt = Pick<SpatialVisit, 'visitId' | 'revision'>;

function readVisit(row: SnapshotRow | undefined): SpatialVisit {
  const visit = spatialVisitSchema.safeParse(row?.snapshot);
  if (!visit.success) {
    throw new NotFoundException('Visit unavailable');
  }

  return visit.data;
}

function readSummary(row: SnapshotRow) {
  const summary = spatialVisitSummarySchema.safeParse(row.snapshot);
  if (!summary.success) {
    throw new NotFoundException('Visit unavailable');
  }

  return summary.data;
}

function decodeCursor(cursor: string) {
  const [time, id, ...rest] = Buffer.from(cursor, 'base64url').toString('utf8').split(',');
  const observedAt = observationTime.safeParse(time);
  const visitId = spatialId.safeParse(id);
  if (!observedAt.success || !visitId.success || rest.length) {
    throw new BadRequestException('Invalid visit cursor');
  }

  return [observedAt.data, visitId.data];
}

@Injectable()
export class SpatialVisitService {
  constructor(private readonly dataSource: DataSource) {}

  private async inReview<T>(
    context: UserServiceContext,
    input: DialogueRequest | RoomRequest | DesignRequest,
    authorize: Authorize,
    run: (
      manager: EntityManager,
      key: (string | number)[],
      before: SpatialVisit,
      after: SpatialVisit,
    ) => Promise<T>,
  ) {
    const key = [context.userId, input.before, input.after, input.beforeRevision, input.afterRevision];
    const result = await this.dataSource.transaction('READ COMMITTED', async (manager) => {
      // Serialize even the first append and lock in the same order as
      // publishPair. A withdrawal or revision must wait, or win outright.
      const rows = await manager.query<SnapshotRow[]>(
        `SELECT snapshot FROM ci.reviewed_spatial_visits
          WHERE user_id = $1 AND snapshot IS NOT NULL
            AND ((visit_id = $2 AND revision = $4) OR (visit_id = $3 AND revision = $5))
          ORDER BY observed_at, visit_id FOR UPDATE`,
        key,
      );
      const before = readVisit(rows[0]);
      const after = readVisit(rows[1]);
      if (before.visitId !== input.before || after.visitId !== input.after) {
        throw new NotFoundException();
      }

      // Pin the plans shown alongside a design even if another device
      // replaces a plan between dialogue-read and the first design-read.
      const scopes = authorize({ before, after });
      if (scopes !== undefined && scopes !== (await this.designScopes(context, input, manager))) {
        throw new NotFoundException();
      }

      const result = await run(manager, key, before, after);
      authorize();

      return result;
    });
    authorize();

    return result;
  }

  async dialogue(context: UserServiceContext, input: DialogueRequest, authorize: Authorize) {
    return this.inReview(context, input, authorize, async (manager, key, before, after) => {
      const [current] = await manager.query<Array<{ version: unknown; turns: unknown; plans: unknown }>>(
        `SELECT version, turns, plans FROM ci.spatial_dialogues
          WHERE review_owner = $1 AND before_id = $2 AND after_id = $3
            AND before_revision = $4 AND after_revision = $5`,
        key,
      );
      const parsed = dialogueState.safeParse(
        current?.plans === null
          ? { version: current.version, turns: current.turns }
          : (current ?? { version: 0, turns: [] }),
      );
      if (!parsed.success) {
        throw new NotFoundException();
      }

      const next = nextDialogue(parsed.data, input, before, after);
      if (next !== parsed.data) {
        // The visit locks in inReview also serialize room saves. A replacement
        // must not silently drop a concurrent plan-only placement. Explicit
        // plan removal retains its existing invalidation semantics.
        if ('plans' in input && input.plans && parsed.data.plans) {
          const [attached] = await manager.query<Array<{ record: string }>>(
            `SELECT record FROM ci.spatial_rooms
              WHERE review_owner = $1 AND before_id = $2 AND after_id = $3
                AND room->'mesh' = 'null'::jsonb
                AND ($4::jsonb -> (CASE WHEN record = 'a' THEN 0 ELSE 1 END))
                    IS DISTINCT FROM ($5::jsonb -> (CASE WHEN record = 'a' THEN 0 ELSE 1 END))
              LIMIT 1`,
            [
              context.userId,
              input.before,
              input.after,
              JSON.stringify(parsed.data.plans),
              JSON.stringify(input.plans),
            ],
          );
          if (attached) {
            throw new ConflictException('Clear the affected plan placement before replacing a plan.');
          }
        }

        try {
          await manager.query(
            `INSERT INTO ci.spatial_dialogues
             (review_owner, before_id, after_id, before_revision, after_revision, version, turns, plans)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)
           ON CONFLICT (review_owner, before_id, after_id) DO UPDATE
              SET version = excluded.version, turns = excluded.turns, plans = excluded.plans`,
            [
              ...key,
              next.version,
              JSON.stringify(next.turns),
              next.plans ? JSON.stringify(next.plans) : null,
            ],
          );
        } catch (error) {
          if (
            error instanceof QueryFailedError &&
            'constraint' in error.driverError &&
            error.driverError.constraint === 'spatial_design_attached'
          ) {
            throw new ConflictException('Clear affected designs before replacing a plan.');
          }

          throw error;
        }
      }

      return next;
    });
  }

  async designScopes(
    context: UserServiceContext,
    input: Pick<DesignRequest, 'before' | 'after' | 'beforeRevision' | 'afterRevision'>,
    manager: EntityManager = this.dataSource.manager,
  ) {
    const rows = await manager.query<Array<{ scope: string }>>(
      `SELECT s.scope FROM ci.spatial_designs s
         JOIN ci.spatial_dialogues d USING (review_owner, before_id, after_id)
        WHERE s.review_owner = $1 AND s.before_id = $2 AND s.after_id = $3
          AND d.before_revision = $4 AND d.after_revision = $5 AND d.plans IS NOT NULL
        ORDER BY s.record`,
      [context.userId, input.before, input.after, input.beforeRevision, input.afterRevision],
    );

    return rows.map(({ scope }) => scope).join(',');
  }

  // Pin both exact visit snapshots in the same read as the decision and plan.
  // The caller fingerprints the result on every lease renewal.
  async previewDesign(
    context: UserServiceContext,
    before: SpatialVisit,
    after: SpatialVisit,
    record: 'a' | 'b',
  ) {
    const [stored] = await this.dataSource.manager.query<Array<{ plan: unknown }>>(
      `SELECT s.version, s.scope, s.design, s.history,
              d.plans -> (CASE WHEN s.record = 'a' THEN 0 ELSE 1 END) AS plan
         FROM ci.spatial_designs s
         JOIN ci.spatial_dialogues d USING (review_owner, before_id, after_id)
         JOIN ci.reviewed_spatial_visits a ON a.user_id = s.review_owner AND a.visit_id = s.before_id
         JOIN ci.reviewed_spatial_visits b ON b.user_id = s.review_owner AND b.visit_id = s.after_id
        WHERE s.review_owner = $1 AND s.before_id = $2 AND s.after_id = $3 AND s.record = $4
          AND d.before_revision = a.revision AND d.after_revision = b.revision
          AND a.snapshot = $5::jsonb AND b.snapshot = $6::jsonb`,
      [context.userId, before.visitId, after.visitId, record, JSON.stringify(before), JSON.stringify(after)],
    );
    if (!stored) {
      throw new NotFoundException();
    }

    const { plan, ...state } = stored;

    return designPreview(state, plan, record === 'a' ? before : after, record);
  }

  async design(
    context: UserServiceContext,
    input: DesignRequest,
    authorize: Authorize & { allowRegistration: boolean },
  ) {
    return this.inReview(context, input, authorize, async (manager, key, before, after) => {
      const [stored] = await manager.query<Array<{ plan: unknown }>>(
        `SELECT s.version, s.scope, s.design, s.history,
                d.plans -> (CASE WHEN s.record = 'a' THEN 0 ELSE 1 END) AS plan
           FROM ci.spatial_designs s
           JOIN ci.spatial_dialogues d USING (review_owner, before_id, after_id)
          WHERE s.review_owner = $1 AND s.before_id = $2 AND s.after_id = $3
            AND d.before_revision = $4 AND d.after_revision = $5 AND d.plans IS NOT NULL
            AND s.record = $6 FOR UPDATE OF s`,
        [...key, input.record],
      );
      if (!stored) {
        throw new ConflictException('Attach a plan before designing.');
      }

      const { plan, ...state } = stored;
      const parsed = designState.safeParse(state);
      if (
        !parsed.success ||
        (parsed.data.design?.registration && !onPlan(parsed.data.design.registration, plan))
      ) {
        throw new NotFoundException();
      }

      const next = nextDesign(parsed.data, input, authorize.allowRegistration, plan);
      const floor = spatialPlan.safeParse(plan);
      if (
        next.design &&
        (!floor.success ||
          !designReferencesMatch(next.design, floor.data, input.record === 'a' ? before : after))
      ) {
        throw new BadRequestException('Use objects and openings from this visit.');
      }

      if (next !== parsed.data) {
        await manager.query(
          `UPDATE ci.spatial_designs SET version = $6, design = $7::jsonb, history = $8::jsonb
            WHERE review_owner = $1 AND before_id = $2 AND after_id = $3 AND record = $4 AND scope = $5`,
          [
            context.userId,
            input.before,
            input.after,
            input.record,
            next.scope,
            next.version,
            next.design ? JSON.stringify(next.design) : null,
            JSON.stringify(next.history),
          ],
        );
      }

      return visibleDesign(next, authorize.allowRegistration);
    });
  }

  async room(context: UserServiceContext, input: RoomRequest, authorize: Authorize) {
    return this.inReview(context, input, authorize, async (manager, key) => {
      const params = [...key, input.record];
      // The locked pair serializes first reads on different devices. A
      // namespace has no authority and is never accepted in a request.
      await manager.query(
        `INSERT INTO ci.spatial_rooms
           (review_owner, before_id, after_id, before_revision, after_revision, record)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (review_owner, before_id, after_id, record) DO NOTHING`,
        params,
      );
      const [stored] = await manager.query<
        Array<{ version: unknown; scope: unknown; room: unknown; planned: boolean }>
      >(
        `SELECT r.version, r.scope, r.room, d.plans IS NOT NULL AS planned
           FROM ci.spatial_rooms r
           LEFT JOIN ci.spatial_dialogues d
             USING (review_owner, before_id, after_id, before_revision, after_revision)
          WHERE r.review_owner = $1 AND r.before_id = $2 AND r.after_id = $3
            AND r.before_revision = $4 AND r.after_revision = $5 AND r.record = $6`,
        params,
      );
      if (!stored) {
        throw new NotFoundException();
      }

      const { planned, ...state } = stored;
      const parsed = roomState.safeParse(state);
      if (!parsed.success || (parsed.data.room && !parsed.data.room.mesh && !planned)) {
        throw new NotFoundException();
      }

      const next = nextRoom(parsed.data, input, planned);
      if (next !== parsed.data) {
        await manager.query(
          `UPDATE ci.spatial_rooms
              SET version = $7, room = $8::jsonb
            WHERE review_owner = $1 AND before_id = $2 AND after_id = $3
              AND before_revision = $4 AND after_revision = $5 AND record = $6`,
          [...params, next.version, next.room ? JSON.stringify(next.room) : null],
        );
      }

      return next;
    });
  }

  private async save(
    manager: EntityManager,
    context: UserServiceContext,
    visit: SpatialVisit,
  ): Promise<Receipt> {
    // The unique index arbitrates concurrent writers even for the first upload.
    // Arrival order cannot override source order. A duplicate is acknowledged
    // only when it represents exactly the same approved payload.
    const results = await manager.query<Array<{ revision: number }>>(
      `INSERT INTO ci.reviewed_spatial_visits AS v
         (user_id, visit_id, revision, observed_at, snapshot)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (user_id, visit_id) DO UPDATE
         SET revision = excluded.revision, snapshot = excluded.snapshot,
             updated_at = CASE WHEN v.revision = excluded.revision THEN v.updated_at ELSE now() END
       WHERE v.snapshot IS NOT NULL AND (
         (v.revision = excluded.revision AND v.snapshot = excluded.snapshot)
         OR (v.revision < excluded.revision AND v.observed_at = excluded.observed_at
             AND v.snapshot->>'placeId' = excluded.snapshot->>'placeId'
             AND v.snapshot->>'roomId' = excluded.snapshot->>'roomId'
             AND ((v.snapshot->>'roomName') LIKE '% · upload times')
                 = ((excluded.snapshot->>'roomName') LIKE '% · upload times'))
       )
       RETURNING revision`,
      [context.userId, visit.visitId, visit.revision, visit.observedAt, JSON.stringify(visit)],
    );
    if (!results.length) {
      throw new ConflictException('This visit changed or was withdrawn. Review it before publishing again.');
    }

    return { visitId: visit.visitId, revision: visit.revision };
  }

  publish(context: UserServiceContext, visit: SpatialVisit) {
    return this.save(this.dataSource.manager, context, visit);
  }

  publishPair(context: UserServiceContext, visits: [SpatialVisit, SpatialVisit]) {
    const [before, after] = visits;
    compareSpatialVisits(before, after);

    // All valid pairs lock rows in capture order. A failure on either visit
    // rolls back the other so a partial handoff is never reported as saved.
    return this.dataSource.transaction(async (manager) => ({
      visits: [await this.save(manager, context, before), await this.save(manager, context, after)],
    }));
  }

  async withdraw(context: UserServiceContext, visitId: string, revision: number) {
    const rows = await this.dataSource.query<Array<{ revision: number }>>(
      `WITH withdrawn AS (
         UPDATE ci.reviewed_spatial_visits
            SET snapshot = NULL, observed_at = NULL,
                updated_at = CASE WHEN snapshot IS NULL THEN updated_at ELSE now() END
          WHERE user_id = $1 AND visit_id = $2 AND revision = $3
          RETURNING revision
       ) SELECT revision FROM withdrawn`,
      [context.userId, visitId, revision],
    );
    if (!rows.length) {
      throw new ConflictException('No matching revision to withdraw');
    }

    return { visitId, revision };
  }

  async get(context: UserServiceContext, visitId: string) {
    const rows = await this.dataSource.query<SnapshotRow[]>(
      'SELECT snapshot FROM ci.reviewed_spatial_visits WHERE user_id = $1 AND visit_id = $2 AND snapshot IS NOT NULL',
      [context.userId, visitId],
    );

    return readVisit(rows[0]);
  }

  async list(
    context: UserServiceContext,
    input: { limit: number; cursor?: string; placeId?: string; roomId?: string; summary?: '1' | '2' },
  ) {
    const [time, id] = input.cursor ? decodeCursor(input.cursor) : [null, null];
    const rows = await this.dataSource.query<Array<SnapshotRow & { received: Date }>>(
      `SELECT updated_at AS received, CASE WHEN $7::boolean THEN
                (snapshot - ARRAY['objects', 'aligned', 'frameId']) ||
                jsonb_build_object('objectCount',
                  CASE WHEN jsonb_typeof(snapshot->'objects') = 'array'
                       THEN jsonb_array_length(snapshot->'objects') END)
              ELSE snapshot END AS snapshot
         FROM ci.reviewed_spatial_visits
        WHERE user_id = $1 AND snapshot IS NOT NULL
          AND ($2::timestamptz IS NULL OR (observed_at, visit_id) < ($2, $3))
          AND ($4::text IS NULL OR snapshot->>'placeId' = $4)
          AND ($5::text IS NULL OR snapshot->>'roomId' = $5)
        ORDER BY observed_at DESC, visit_id DESC LIMIT $6`,
      [
        context.userId,
        time,
        id,
        input.placeId ?? null,
        input.roomId ?? null,
        input.limit + 1,
        input.summary !== undefined,
      ],
    );
    // Project in Postgres so object records never cross the database connection
    // for a picker. Strictly validate both shapes before responding.
    const page = rows.slice(0, input.limit);
    const visits = input.summary
      ? page.map((row) => {
          const summary = readSummary(row);

          return input.summary === '2' ? { ...summary, timing: visitTiming(summary, row.received) } : summary;
        })
      : page.map(readVisit);
    const last = visits.at(-1);
    const nextCursor =
      rows.length > input.limit && last
        ? Buffer.from(`${last.observedAt},${last.visitId}`).toString('base64url')
        : null;

    return { visits, nextCursor };
  }

  async compare(context: UserServiceContext, before: string, after: string) {
    if (before === after) {
      throw new BadRequestException('Select two different visits');
    }

    // One statement, hence one database snapshot of both visits.
    const rows = await this.dataSource.query<Array<SnapshotRow & { visit_id: string }>>(
      'SELECT visit_id, snapshot FROM ci.reviewed_spatial_visits WHERE user_id = $1 AND visit_id IN ($2, $3) AND snapshot IS NOT NULL',
      [context.userId, before, after],
    );

    return compareSpatialVisits(
      readVisit(rows.find((row) => row.visit_id === before)),
      readVisit(rows.find((row) => row.visit_id === after)),
    );
  }
}
