import { createHash, randomUUID } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import type { UserServiceContext } from '@ci/common/context';
import { FeatureService } from '@ci/common/feature';
import { classifyTaskL0 } from '@ci/common/taskL0Classifier';
import { EventService } from '@ci/domains/events';
import { LiveChangesService } from '@ci/domains/live-changes';
import { TaskCreatedEvent, TaskUpdatedEvent, TaskRemovedEvent } from '@ci/domains/planning/events';

import {
  activityVisit,
  createActivity,
  nextDueAt,
  selectedObservation,
  type ActivityAction,
  type ActivitySource,
  type ActivityVisit,
  type CreateActivity,
} from '../spatialActivity';
import { spatialTwin, type SaveTwin } from '../spatialTwin';

const digest = (request: object) => createHash('sha256').update(JSON.stringify(request)).digest('hex');
type TwinRow = {
  id: string;
  version: number;
  observed: unknown;
  inferred: unknown;
  proposed: unknown;
};

// Validate storage again before disclosing any layer. Never serialize a
// database row, including the account-scoped deduplication key, directly.
function visibleTwin({ id, version, observed, inferred, proposed }: TwinRow) {
  const twin = spatialTwin.parse({ schema: 'companion.twin.v1', observed, inferred, proposed });

  return { id, version, twin };
}

type PlanChange = {
  taskId: string;
  event: typeof TaskCreatedEvent | typeof TaskUpdatedEvent | typeof TaskRemovedEvent;
};
type Resolved = { snapshot: unknown; simulated: boolean | null; single_item: boolean };
type ActivityRow = Resolved & {
  id: string;
  title: string;
  task_id: string | null;
  version: number;
  packed: boolean;
  status: string;
  due_at: Date | null;
  project: string | null;
  repeat_days: number | null;
  owner: boolean;
  visit_id: string | null;
  visit_revision: number;
  object_id: string;
  expires_at: Date | null;
  suggested: boolean;
  shared_with: { recipientId: string; expiresAt: string }[];
};

function visible(row: ActivityRow) {
  const source =
    row.owner && row.visit_id
      ? { visitId: row.visit_id, revision: row.visit_revision, objectId: row.object_id }
      : null;
  const observation = source && selectedObservation(source, row.snapshot, row.simulated);
  const status = row.status === 'done' ? 'done' : row.packed ? 'packed' : 'open';

  return {
    id: row.id,
    title: row.title,
    version: row.version,
    status,
    dueAt: row.due_at?.toISOString() ?? null,
    repeatDays: row.owner ? row.repeat_days : null,
    project: row.owner ? row.project : null,
    owner: row.owner,
    source,
    sourceState: !source ? 'unlinked' : observation ? 'available' : 'stale',
    observation,
    simulated: row.simulated,
    suggested: row.owner && status !== 'done' && row.simulated === false && row.suggested,
    ...(row.owner
      ? { taskId: row.task_id, sharedWith: row.shared_with }
      : { expiresAt: row.expires_at?.toISOString() }),
  };
}

@Injectable()
export class SpatialActivityService {
  constructor(
    private readonly db: DataSource,
    private readonly features: FeatureService,
    @Optional() private readonly events?: EventService,
    @Optional() private readonly live?: LiveChangesService,
  ) {}

  // Plan's ordinary indexer and other open Plan pages need the same signals as
  // TaskService. Publish only after the transaction commits, never on replay.
  private async changePlan<T>(
    userId: string,
    write: (manager: EntityManager, changes: PlanChange[]) => Promise<T>,
  ) {
    const changes: PlanChange[] = [];
    const result = await this.db.transaction((manager) => write(manager, changes));
    for (const { event, taskId } of changes) {
      await this.events?.send(event, { userId, taskId });
    }

    if (changes.length) {
      await this.live?.publish(userId, 'tasks');
    }

    return result;
  }

  async enabled() {
    return this.features.isFeatureEnabled('planning.enabled');
  }

  private async check() {
    if (!(await this.enabled())) {
      throw new ForbiddenException();
    }
  }

  // Twin storage is private to a signed-in owner, independent of Plan. It
  // never emits indexing events or enters the visit and task read paths.
  async twins({ userId }: UserServiceContext) {
    const rows = await this.db.query<TwinRow[]>(
      `SELECT id,version,observed,inferred,proposed FROM ci.spatial_twins
       WHERE twin_owner=$1 AND id IS NOT NULL ORDER BY updated_at DESC,id`,
      [userId],
    );

    return { items: rows.map(visibleTwin) };
  }

  async saveTwin({ userId }: UserServiceContext, { twin, version }: SaveTwin) {
    const { observed, inferred, proposed } = twin;
    const key = digest({ schema: twin.schema, userId, source: observed.sourceId });
    const values = [
      userId,
      key,
      JSON.stringify(observed),
      JSON.stringify(inferred),
      JSON.stringify(proposed),
    ];

    return this.db.transaction(async (manager) => {
      if (version === 0) {
        await manager.query(
          `INSERT INTO ci.spatial_twins (twin_owner,source_key,observed,inferred,proposed)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (twin_owner,source_key) DO NOTHING`,
          values,
        );
      }

      // Compare JSONB, independent of property order. A withdrawn row has
      // no layers, so it can match neither a retry nor a new proposal.
      const [current] = await manager.query<Array<TwinRow & { same: boolean }>>(
        `SELECT id,version,observed,inferred,proposed,proposed=$5::jsonb AS same
         FROM ci.spatial_twins WHERE twin_owner=$1 AND source_key=$2
           AND observed=$3::jsonb AND inferred=$4::jsonb FOR UPDATE`,
        values,
      );
      if (!current) {
        throw new ConflictException();
      }

      if (current.same && (current.version === version || current.version === version + 1)) {
        return visibleTwin(current);
      }

      if (current.version !== version || version === 2147483647) {
        throw new ConflictException();
      }

      await manager.query(
        `UPDATE ci.spatial_twins SET proposed=$3,version=version+1,updated_at=now()
         WHERE twin_owner=$1 AND source_key=$2`,
        [userId, key, values[4]],
      );

      return visibleTwin({ ...current, version: version + 1, proposed });
    });
  }

  async removeTwin({ userId }: UserServiceContext, id: string, version: number) {
    return this.db.transaction(async (manager) => {
      const [row] = await manager.query<{ version: number }[]>(
        'SELECT version FROM ci.spatial_twins WHERE twin_owner=$1 AND id=$2 FOR UPDATE',
        [userId, id],
      );
      if (!row) {
        throw new NotFoundException();
      }

      if (row.version !== version) {
        throw new ConflictException();
      }

      await manager.query(
        `UPDATE ci.spatial_twins SET observed=NULL,inferred=NULL,proposed=NULL,id=NULL,version=NULL,updated_at=NULL
         WHERE twin_owner=$1 AND id=$2`,
        [userId, id],
      );

      return { deleted: true };
    });
  }

  async publish({ userId }: UserServiceContext, input: ActivityVisit) {
    await this.check();
    const { simulated, ...visit } = input;
    const [saved] = await this.db.query<Array<{ revision: number }>>(
      `INSERT INTO ci.spatial_activity_sources AS v (activity_owner,visit_id,revision,simulated,snapshot)
       VALUES ($1,$2,$3,$4,$5::jsonb)
       ON CONFLICT (activity_owner,visit_id) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot
       WHERE v.snapshot IS NOT NULL AND v.simulated IS NOT DISTINCT FROM excluded.simulated AND (
         (v.revision=excluded.revision AND v.snapshot=excluded.snapshot) OR
         (v.revision<excluded.revision AND v.snapshot->>'observedAt'=excluded.snapshot->>'observedAt'
           AND v.snapshot->>'placeId'=excluded.snapshot->>'placeId'
           AND v.snapshot->>'roomId'=excluded.snapshot->>'roomId'
           AND v.snapshot#>>'{objects,0,objectId}'=excluded.snapshot#>>'{objects,0,objectId}'
           AND (v.snapshot->>'roomName' LIKE '% · upload times')=(excluded.snapshot->>'roomName' LIKE '% · upload times')))
       RETURNING revision`,
      [userId, visit.visitId, visit.revision, simulated, JSON.stringify(visit)],
    );
    if (!saved) {
      throw new ConflictException();
    }

    return { visitId: visit.visitId, revision: saved.revision };
  }

  async sources({ userId }: UserServiceContext) {
    const rows = await this.db.query<Array<{ snapshot: object; simulated: boolean | null }>>(
      `SELECT snapshot,simulated FROM ci.spatial_activity_sources
        WHERE activity_owner=$1 AND snapshot IS NOT NULL ORDER BY snapshot->>'observedAt' DESC,visit_id`,
      [userId],
    );

    return {
      items: rows.map(({ snapshot, simulated }) => {
        const visit = activityVisit.parse({ ...snapshot, simulated });
        const { visitId, revision } = visit;
        const objectId = visit.objects[0].objectId;
        const { label, roomName, basis, observedAt } = selectedObservation(
          { visitId, revision, objectId },
          snapshot,
          simulated,
        )!;

        return { visitId, revision, objectId, simulated, label, roomName, basis, observedAt };
      }),
    };
  }

  async withdraw({ userId }: UserServiceContext, visitId: string, revision: number) {
    const [updated] = await this.db.query<{ revision: number }[]>(
      `WITH removed AS (UPDATE ci.spatial_activity_sources SET snapshot=NULL
       WHERE activity_owner=$1 AND visit_id=$2 AND revision=$3 RETURNING revision) SELECT revision FROM removed`,
      [userId, visitId, revision],
    );
    if (!updated) {
      throw new ConflictException();
    }

    return { visitId, revision };
  }

  // Legacy published visits and dedicated one-item records have independent
  // lifetimes. Refuse ambiguous IDs and pin the chosen store when linking.
  private async resolve(manager: EntityManager, userId: string, source: ActivitySource) {
    const rows = await manager.query<Resolved[]>(
      `WITH single AS (SELECT snapshot,simulated,true AS single_item FROM ci.spatial_activity_sources
           WHERE activity_owner=$1 AND visit_id=$2 AND revision=$3 AND snapshot IS NOT NULL FOR SHARE),
       general AS (SELECT snapshot,NULL::boolean AS simulated,false AS single_item FROM ci.reviewed_spatial_visits
           WHERE user_id=$1 AND visit_id=$2 AND revision=$3 AND snapshot IS NOT NULL FOR SHARE)
       SELECT * FROM single UNION ALL SELECT * FROM general`,
      [userId, source.visitId, source.revision],
    );
    const row = rows[0];
    const observation = rows.length === 1 && selectedObservation(source, row.snapshot, row.simulated);
    if (!observation) {
      throw new NotFoundException();
    }

    return { observation, singleItem: row.single_item };
  }

  async preview({ userId }: UserServiceContext, source: ActivitySource) {
    await this.check();
    const { observation } = await this.resolve(this.db.manager, userId, source);

    return { observation };
  }

  // A single statement checks owner, expiry, source revision and task state.
  // A share cannot even join the underlying visit, another grant or project.
  private async rows(manager: EntityManager, userId: string, id: string | null) {
    return manager.query<ActivityRow[]>(
      `SELECT a.id,a.version,a.packed,a.simulated,a.single_item,
         a.activity_owner=$1 AS owner, coalesce(t.title,a.demo_title) AS title,
         coalesce(t.status, CASE WHEN a.demo_done THEN 'done' ELSE 'open' END) AS status,
         t.due_at,g.expires_at,
         CASE WHEN a.activity_owner=$1 THEN a.task_id END AS task_id,
         CASE WHEN a.activity_owner=$1 THEN a.project END AS project,
         CASE WHEN a.activity_owner=$1 THEN a.visit_id END AS visit_id,
         CASE WHEN a.activity_owner=$1 THEN a.visit_revision END AS visit_revision,
         CASE WHEN a.activity_owner=$1 THEN a.object_id END AS object_id,
         CASE WHEN r.id IS NOT NULL THEN a.repeat_days END AS repeat_days,
         (r.id IS NOT NULL AND r.fire_at<=statement_timestamp()) AS suggested,
         coalesce(s.snapshot,v.snapshot) AS snapshot,
         coalesce((SELECT jsonb_agg(jsonb_build_object('recipientId',x.recipient_id,'expiresAt',x.expires_at) ORDER BY x.recipient_id)
            FROM ci.spatial_activity_shares x JOIN ci.users u ON u.id=x.recipient_id AND u.deleted_at IS NULL
            WHERE a.activity_owner=$1 AND x.activity_id=a.id AND x.expires_at>statement_timestamp()),'[]') AS shared_with
       FROM ci.spatial_activities a
       JOIN ci.users o ON o.id=a.activity_owner AND o.deleted_at IS NULL
       JOIN ci.users viewer ON viewer.id=$1 AND viewer.deleted_at IS NULL
       LEFT JOIN ci.tasks t ON t.user_id=a.activity_owner AND t.id=a.task_id
       LEFT JOIN ci.spatial_activity_shares g ON g.activity_id=a.id AND g.recipient_id=$1 AND g.expires_at>statement_timestamp()
       LEFT JOIN ci.reminders r ON a.activity_owner=$1 AND r.id=a.reminder_id AND r.user_id=$1
         AND r.task_id=a.task_id AND r.status IN ('pending','scheduled') AND r.fire_at=t.due_at
       LEFT JOIN ci.spatial_activity_sources s ON a.single_item AND a.activity_owner=$1 AND s.activity_owner=$1
         AND s.visit_id=a.visit_id AND s.revision=a.visit_revision AND s.simulated IS NOT DISTINCT FROM a.simulated
       LEFT JOIN ci.reviewed_spatial_visits v ON NOT a.single_item AND a.activity_owner=$1 AND v.user_id=$1
         AND v.visit_id=a.visit_id AND v.revision=a.visit_revision
       WHERE ($2::uuid IS NULL OR a.id=$2) AND (a.activity_owner=$1 OR (g.activity_id IS NOT NULL AND a.simulated IS FALSE))
         AND (t.status IN ('open','in_progress','done') OR a.demo_title IS NOT NULL)
       ORDER BY (t.status='done' OR a.demo_done) ASC NULLS FIRST,t.due_at ASC NULLS LAST,a.created_at DESC`,
      [userId, id],
    );
  }

  async taskIds({ userId }: UserServiceContext) {
    await this.check();
    const rows = await this.db.query<{ id: string }[]>(
      `SELECT t.id FROM ci.tasks t JOIN ci.spatial_activities a ON a.task_id=t.id
       JOIN ci.users o ON o.id=a.activity_owner AND o.deleted_at IS NULL
       WHERE t.user_id=$1 AND a.activity_owner=$1 AND t.status IN ('open','in_progress','done')`,
      [userId],
    );

    return { taskIds: rows.map(({ id }) => id) };
  }

  async list({ userId }: UserServiceContext) {
    await this.check();

    return { items: (await this.rows(this.db.manager, userId, null)).map(visible) };
  }

  private async one(manager: EntityManager, userId: string, id: string) {
    const [row] = await this.rows(manager, userId, id);
    if (!row?.owner) {
      throw new NotFoundException();
    }

    return visible(row);
  }

  // A device reminder is visible in Plan, but never claimed for server push.
  // The user can separately ask a native client to schedule one on that device.
  private async schedule(manager: EntityManager, userId: string, taskId: string, dueAt: string) {
    const id = randomUUID();
    await manager.query(
      `INSERT INTO ci.reminders (id,user_id,task_id,fire_at,delivery_mode)
       VALUES ($1,$2,$3,$4,'device')`,
      [id, userId, taskId, dueAt],
    );

    return id;
  }

  private async insert(manager: EntityManager, userId: string, input: CreateActivity, changes: PlanChange[]) {
    const { id, source, dueAt, repeatDays, title, project } = input;
    const fingerprint = digest(input);
    const inserted = await manager.query(
      `INSERT INTO ci.spatial_activity_receipts (activity_owner,id,fingerprint)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`,
      [userId, id, fingerprint],
    );
    if (!inserted.length) {
      const [same] = await manager.query(
        `SELECT 1 FROM ci.spatial_activity_receipts k JOIN ci.spatial_activities a USING (activity_owner,id)
         WHERE k.activity_owner=$1 AND k.id=$2 AND k.fingerprint=$3`,
        [userId, id, fingerprint],
      );
      if (!same) {
        throw new ConflictException();
      }

      return;
    }

    const resolved = source && (await this.resolve(manager, userId, source));
    const simulated = resolved ? resolved.observation.simulated : false;
    if (simulated !== false && dueAt) {
      throw new BadRequestException();
    }

    const taskId = simulated ? null : randomUUID();
    if (taskId) {
      // The task is the user's wording alone. No source, project, household
      // identifiers or generated observation goes into ordinary Plan fields.
      await manager.query(`INSERT INTO ci.tasks (id,user_id,title,due_at,l0_class) VALUES ($1,$2,$3,$4,$5)`, [
        taskId,
        userId,
        title,
        dueAt,
        classifyTaskL0(title),
      ]);
      changes.push({ event: TaskCreatedEvent, taskId });
    }

    const reminderId = taskId && dueAt ? await this.schedule(manager, userId, taskId, dueAt) : null;
    await manager.query(
      `INSERT INTO ci.spatial_activities
       (activity_owner,id,task_id,reminder_id,project,repeat_days,single_item,visit_id,visit_revision,object_id,simulated,demo_title)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        userId,
        id,
        taskId,
        reminderId,
        project,
        repeatDays,
        resolved?.singleItem ?? false,
        source?.visitId ?? null,
        source?.revision ?? null,
        source?.objectId ?? null,
        simulated,
        simulated ? title : null,
      ],
    );
  }

  async create({ userId }: UserServiceContext, input: CreateActivity) {
    await this.check();

    return this.changePlan(userId, async (manager, changes) => {
      await this.insert(manager, userId, input, changes);

      return this.one(manager, userId, input.id);
    });
  }

  async act({ userId }: UserServiceContext, id: string, input: ActivityAction) {
    await this.check();
    const key = [userId, id];
    const fingerprint = digest(input);

    return this.changePlan(userId, async (manager, changes) => {
      // Match the lock order of a normal Plan edit (task then private row).
      const [task] = await manager.query<
        Array<{ id: string; status: string; title: string; due_at: Date | null }>
      >(
        `SELECT t.id,t.title,t.status,t.due_at FROM ci.tasks t JOIN ci.spatial_activities a ON a.task_id=t.id
         WHERE t.user_id=$1 AND a.activity_owner=$1 AND a.id=$2 FOR UPDATE OF t`,
        key,
      );
      const [activity] = await manager.query<
        Array<{
          version: number;
          simulated: boolean | null;
          demo_done: boolean;
          last_request: string | null;
          packed: boolean;
          repeat_days: number | null;
          reminder_id: string | null;
          project: string | null;
          visit_id: string | null;
        }>
      >(`SELECT * FROM ci.spatial_activities WHERE activity_owner=$1 AND id=$2 FOR UPDATE`, key);
      if (!activity) {
        if (
          input.action === 'delete' &&
          (
            await manager.query(
              'SELECT 1 FROM ci.spatial_activity_receipts WHERE activity_owner=$1 AND id=$2',
              key,
            )
          ).length
        ) {
          return { id, deleted: true };
        }

        throw new NotFoundException();
      }

      if (!activity.simulated && !task) {
        throw new NotFoundException();
      }

      if (activity.version !== input.version) {
        if (activity.last_request === fingerprint) {
          return this.one(manager, userId, id);
        }

        throw new ConflictException();
      }

      const closed = activity.demo_done || (task && !['open', 'in_progress'].includes(task.status));
      if (closed && !['delete', 'revoke', 'unlink'].includes(input.action)) {
        throw new ConflictException();
      }

      switch (input.action) {
        case 'delete': {
          if (task) {
            // Plan's parent FK cascades. Never delete unrelated child tasks
            // as a side effect of deleting this single activity.
            if (
              (
                await manager.query(
                  `SELECT 1 FROM ci.tasks WHERE parent_id=$1
                UNION ALL SELECT 1 FROM ci.events WHERE task_id=$1 AND user_id=$2
                  AND event_type='planned_block' AND NOT is_deleted LIMIT 1`,
                  [task.id, userId],
                )
              ).length
            ) {
              throw new ConflictException();
            }

            await manager.query('DELETE FROM ci.tasks WHERE user_id=$1 AND id=$2', [userId, task.id]);
            changes.push({ event: TaskRemovedEvent, taskId: task.id });
          } else {
            await manager.query('DELETE FROM ci.spatial_activities WHERE activity_owner=$1 AND id=$2', key);
          }

          return { id, deleted: true };
        }

        case 'relink': {
          const { visitId, revision, objectId } = input.source;
          const { observation, singleItem } = await this.resolve(manager, userId, input.source);
          if (observation.simulated !== activity.simulated) {
            throw new BadRequestException();
          }

          await manager.query(
            `UPDATE ci.spatial_activities SET visit_id=$3,visit_revision=$4,object_id=$5,single_item=$6
             WHERE activity_owner=$1 AND id=$2`,
            [...key, visitId, revision, objectId, singleItem],
          );
          break;
        }

        case 'unlink':
          await manager.query(
            `UPDATE ci.spatial_activities SET visit_id=NULL,visit_revision=NULL,object_id=NULL,single_item=false
            WHERE activity_owner=$1 AND id=$2`,
            key,
          );
          break;
        case 'packed':
          if (activity.packed) {
            throw new ConflictException();
          }

          await manager.query(
            'UPDATE ci.spatial_activities SET packed=true WHERE activity_owner=$1 AND id=$2',
            key,
          );
          break;
        case 'done': {
          if (task) {
            // Only an active, explicitly approved reminder may recur.
            if (
              activity.repeat_days &&
              task.due_at &&
              activity.simulated === false &&
              (
                await manager.query(
                  `SELECT 1 FROM ci.reminders WHERE user_id=$1 AND id=$2 AND task_id=$3 AND fire_at=$4
               AND status IN ('pending','scheduled') FOR UPDATE`,
                  [userId, activity.reminder_id, task.id, task.due_at],
                )
              ).length
            ) {
              const next = createActivity.safeParse({
                id: randomUUID(),
                title: task.title,
                project: activity.project,
                source: null,
                repeatDays: activity.repeat_days,
                dueAt: nextDueAt(task.due_at, activity.repeat_days, Date.now()),
              });
              if (!next.success) {
                throw new ConflictException();
              }

              await this.insert(manager, userId, next.data, changes);
            }

            await manager.query(
              `UPDATE ci.tasks SET status='done',completed_at=now(),updated_at=now()
              WHERE user_id=$1 AND id=$2`,
              [userId, task.id],
            );
            await manager.query(
              `UPDATE ci.task_pending_changes SET status='declined', resolved_at=now()
              WHERE user_id=$1 AND task_id=$2 AND status='pending'`,
              [userId, task.id],
            );
            changes.push({ event: TaskUpdatedEvent, taskId: task.id });
          } else {
            await manager.query(
              'UPDATE ci.spatial_activities SET demo_done=true WHERE activity_owner=$1 AND id=$2',
              key,
            );
          }

          break;
        }

        case 'stop':
        case 'snooze': {
          const dueAt = input.action === 'snooze' ? input.dueAt : null;
          if (!task || activity.simulated !== false || (dueAt && Date.parse(dueAt) <= Date.now())) {
            throw new BadRequestException();
          }

          await manager.query(
            `UPDATE ci.reminders SET status='cancelled' WHERE user_id=$1 AND id=$2 AND task_id=$3`,
            [userId, activity.reminder_id, task.id],
          );
          await manager.query(`UPDATE ci.tasks SET due_at=$3,updated_at=now() WHERE user_id=$1 AND id=$2`, [
            userId,
            task.id,
            dueAt,
          ]);
          changes.push({ event: TaskUpdatedEvent, taskId: task.id });
          const reminder = dueAt ? await this.schedule(manager, userId, task.id, dueAt) : null;
          await manager.query(
            `UPDATE ci.spatial_activities SET reminder_id=$3,repeat_days=$4 WHERE activity_owner=$1 AND id=$2`,
            [...key, reminder, dueAt ? activity.repeat_days : null],
          );
          break;
        }

        case 'share': {
          const remaining = Date.parse(input.expiresAt) - Date.now();
          if (
            activity.simulated !== false ||
            input.recipientId === userId ||
            remaining <= 0 ||
            remaining > 30 * 86_400_000
          ) {
            throw new BadRequestException();
          }

          const rows = await manager.query(
            `INSERT INTO ci.spatial_activity_shares(activity_id,recipient_id,expires_at)
             SELECT $1,id,$3 FROM ci.users WHERE id=$2 AND deleted_at IS NULL
             ON CONFLICT (activity_id,recipient_id) DO UPDATE SET expires_at=excluded.expires_at RETURNING recipient_id`,
            [id, input.recipientId, input.expiresAt],
          );
          if (!rows.length) {
            throw new NotFoundException();
          }

          break;
        }

        case 'revoke':
          await manager.query(
            'DELETE FROM ci.spatial_activity_shares WHERE activity_id=$1 AND recipient_id=$2',
            [id, input.recipientId],
          );
          break;
      }

      // A task update may already have advanced the version via the trigger.
      // Under this lock a single action always advances it exactly once.
      await manager.query(
        `UPDATE ci.spatial_activities SET version=$3,last_request=$4 WHERE activity_owner=$1 AND id=$2`,
        [...key, input.version + 1, fingerprint],
      );

      return this.one(manager, userId, id);
    });
  }
}
