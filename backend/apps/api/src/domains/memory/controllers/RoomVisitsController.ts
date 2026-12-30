import { createHash } from 'node:crypto';

import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { z } from 'zod/v3';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { JwtAuthGuard } from '@ci/common/guards';
import { ValidationPipe } from '@ci/common/pipes';

import { answerRoomQuestion, roomQuestion, type RoomFact } from '../roomQuestions';
import { LIVE_EVENT_SQL } from '../services/CalendarEventService';

const text = (max = 256) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s === s.trim() && !/[\p{Cc}\p{Cf}]|:\/\//u.test(s));
const coordinate = z.number().finite().min(-100000).max(100000);
const sighting = z
  .object({
    thingId: text(),
    observationId: text(),
    label: text(160),
    position: z.tuple([coordinate, coordinate, coordinate]),
  })
  .strict();
const origin = z
  .object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
    heightM: z.number().min(-12000).max(100000).optional(),
    accuracyM: z.number().min(0).max(100000).optional(),
  })
  .strict();

// This is Scan's explicitly shared projection, never a reconstructed view of inferred
// objects, local model-space boxes, notes, attachments or an entire event payload.
const visit = z
  .object({
    schema: z.literal('companion.room-visit/1'),
    axes: z.literal('east-up-south'),
    worldId: text(),
    areaId: text(),
    room: text(160),
    frame: text(),
    scanId: text(),
    sessionId: text(),
    revision: text(),
    capturedAt: z
      .string()
      .datetime()
      .regex(/T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/),
    simulated: z.boolean(),
    origin: origin.optional(),
    objects: z
      .array(sighting)
      .max(500)
      .refine(
        (objects) =>
          new Set(objects.map((o) => o.thingId)).size === objects.length &&
          new Set(objects.map((o) => o.observationId)).size === objects.length,
      ),
  })
  .strict();
type Visit = z.infer<typeof visit>;
const querySchema = z.object({ earlier: z.string().uuid(), later: z.string().uuid() }).strict();

const ask = roomQuestion
  .merge(querySchema)
  .extend({ earlierRevision: text(), laterRevision: text() })
  .strict();

interface Capture {
  eventId: string;
  source: string;
  pairId: string;
  sourceId: string;
  scan: string;
  session: string;
  room: string;
  area: string;
  time: Date;
  snapshot: unknown;
}

// Rank *all* revisions before applying visibility, consent and selection. A new
// unshared revision or a deleted event must never revive its previous snapshot.
// One statement also gives both sides the same database snapshot. Only a live
// materialization owned by the caller can be returned, even with a valid log row.
const CURRENT_VISITS = `
  WITH revisions AS (
    SELECT c.*,
           row_number() OVER (
             PARTITION BY c.source_system, c.payload->>'scan_id'
             ORDER BY c.created_at DESC, c.capture_event_id DESC
           ) AS revision
      FROM ci.capture_events c
     WHERE c.user_id = $1::uuid AND c.destination = 'events'
       AND c.kind = 'capture.scan' AND c.source_type = 'capture'
       AND c.payload->>'scan_id' IS NOT NULL
       AND c.payload->>'mode' IS DISTINCT FROM 'summary'
  ), walks AS (
    SELECT r.*,
           row_number() OVER (
             PARTITION BY r.source_system, r.payload->>'session_id'
             ORDER BY r.occurred_at DESC, r.created_at DESC, r.capture_event_id DESC
           ) AS walk
      FROM revisions r
     WHERE r.revision = 1 AND r.payload->>'session_id' IS NOT NULL
  )
  SELECT event.event_id AS "eventId", event.source_system AS source,
         c.payload->>'room_pair_id' AS "pairId", c.source_id AS "sourceId",
         c.payload->>'scan_id' AS scan, c.payload->>'session_id' AS session,
         c.payload#>>'{room,name}' AS room, c.payload#>>'{room,area_id}' AS area,
         c.occurred_at AS time, event.metadata->'room_visit' AS snapshot
    FROM walks c JOIN ci.events event ON event.event_id = c.materialized_id
   WHERE c.walk = 1 AND event.user_id = $1::uuid
     AND event.event_type = 'capture.scan' AND event.source_type = c.source_type
     AND event.source_id = c.source_id AND event.source_system = c.source_system
     AND NOT event.is_deleted AND ${LIVE_EVENT_SQL}
     AND event.start_time = c.occurred_at
     AND event.metadata->'scan_id' = c.payload->'scan_id'
     AND event.metadata->'session_id' = c.payload->'session_id'
     AND event.metadata->'room' = c.payload->'room'
     AND event.metadata->'room_visit' = c.payload->'room_visit'
     AND event.metadata->'room_pair_id' = c.payload->'room_pair_id'
     AND jsonb_typeof(c.payload->'room_visit') = 'object'
     AND ($2::uuid[] IS NULL OR event.event_id = ANY($2::uuid[]))
   ORDER BY c.occurred_at DESC, event.event_id DESC
   LIMIT 200`;

function verified(capture: Capture): Visit | null {
  const parsed = visit.safeParse(capture.snapshot);
  if (!parsed.success) {
    return null;
  }

  const v = parsed.data;
  if (
    !capture.sourceId.includes('#visit-' + v.revision.slice(0, 16)) ||
    v.scanId !== capture.scan ||
    v.sessionId !== capture.session ||
    v.room !== capture.room ||
    v.areaId !== capture.area ||
    Date.parse(v.capturedAt) !== capture.time.getTime()
  ) {
    return null;
  }

  return v;
}

// An independent share of the same room is not permission to combine the two walks.
// The Scan producer binds the selected earlier/later revisions in this order.
function compatible(first: Capture, second: Capture, a: Visit, b: Visit): boolean {
  const pairId = createHash('sha256')
    .update(JSON.stringify([a.revision, b.revision]))
    .digest('hex');
  const sightings = new Set(a.objects.map((o) => o.observationId));

  return (
    first.source === second.source &&
    first.pairId === pairId &&
    second.pairId === pairId &&
    a.worldId === b.worldId &&
    a.areaId === b.areaId &&
    a.frame === b.frame &&
    a.origin?.lat === b.origin?.lat &&
    a.origin?.lon === b.origin?.lon &&
    a.origin?.heightM === b.origin?.heightM &&
    a.simulated === b.simulated &&
    a.scanId !== b.scanId &&
    a.sessionId !== b.sessionId &&
    Date.parse(a.capturedAt) < Date.parse(b.capturedAt) &&
    a.objects.length + b.objects.length > 0 &&
    b.objects.every((o) => !sightings.has(o.observationId))
  );
}

function summary(eventId: string, relatedEventId: string, v: Visit) {
  const { scanId, room, worldId, areaId, frame, sessionId, capturedAt, simulated } = v;

  return {
    eventId,
    relatedEventId,
    hasOrigin: v.origin !== undefined,
    scanId,
    room,
    worldId,
    areaId,
    frame,
    sessionId,
    capturedAt,
    simulated,
  };
}

@Controller('room-visits')
@UseGuards(JwtAuthGuard)
export class RoomVisitsController {
  constructor(
    private readonly database: DataSource,
    private readonly modules?: ModuleRef,
  ) {}

  private captures(context: RequestContext, ids: string[] | null) {
    return this.database.query<Capture[]>(CURRENT_VISITS, [toServiceContext(context).userId, ids]);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Context() context: RequestContext) {
    const captures = await this.captures(context, null);
    const groups = new Map<string, Capture[]>();
    for (const row of captures) {
      const key = JSON.stringify([row.source, row.pairId]);
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }

    return {
      visits: Array.from(groups.values()).flatMap((group) => {
        const [last, first] = group;
        if (group.length !== 2 || !first || !last) {
          return [];
        }

        const a = verified(first),
          b = verified(last);
        if (!a || !b || !compatible(first, last, a, b)) {
          return [];
        }

        return [summary(last.eventId, first.eventId, b), summary(first.eventId, last.eventId, a)];
      }),
    };
  }

  @Post('ask')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  ask(@Context() context: RequestContext, @Body(new ValidationPipe(ask)) input: z.infer<typeof ask>) {
    return answerRoomQuestion(this.modules, context, input, async () => {
      const { earlier, later } = await this.compare(context, { earlier: input.earlier, later: input.later });
      if (input.earlierRevision !== earlier.revision || input.laterRevision !== later.revision) {
        throw new NotFoundException();
      }

      const left = new Map(earlier.objects.map((o) => [o.thingId, o]));
      const right = new Map(later.objects.map((o) => [o.thingId, o]));

      return Array.from(new Set([...left.keys(), ...right.keys()]), (id): RoomFact => {
        const first = left.get(id),
          last = right.get(id);
        const a = first?.position,
          b = last?.position;
        const distanceM = a && b ? Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) : null;

        return {
          id,
          label: (last ?? first)!.label,
          distanceM,
          earlier: a,
          later: b,
          status: !first
            ? 'only_after'
            : !last
              ? 'only_before'
              : distanceM !== null && distanceM >= 0.15
                ? 'moved'
                : 'within_error',
        };
      });
    });
  }

  @Get('compare')
  @Header('Cache-Control', 'private, no-store')
  async compare(
    @Context() context: RequestContext,
    @Query(new ValidationPipe(querySchema)) query: z.infer<typeof querySchema>,
  ) {
    const rows = await this.captures(context, [query.earlier, query.later]);
    const first = rows.find((row) => row.eventId === query.earlier);
    const second = rows.find((row) => row.eventId === query.later);
    const earlier = first && verified(first);
    const later = second && verified(second);
    if (!first || !second || !earlier || !later || !compatible(first, second, earlier, later)) {
      throw new NotFoundException('Choose two current, aligned visits to the same room, earlier first.');
    }

    return { schema: 'companion.room-replay/1', earlier, later };
  }
}
