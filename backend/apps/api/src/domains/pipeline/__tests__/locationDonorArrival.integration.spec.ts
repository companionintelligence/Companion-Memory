import { randomUUID } from 'node:crypto';

import { DataSource } from 'typeorm';

import type { UserServiceContext } from '@ci/common/context';

import { createSyntheticTestUser } from '../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { createPositionChunks } from '../../__tests__/support/positionChunks';
import { acquireSchemaWriteLock, type SchemaLock } from '../../__tests__/support/schemaLock';
import { DEFAULT_SLICE_SIZE, STAGE_IDS } from '../constants';
import { LocationDonorArrivalService } from '../services/LocationDonorArrivalService';
import { PipelineStateService } from '../services/PipelineStateService';
import {
  ENRICH_ESTIMATE_LOCATION_STAGE_ID,
  EstimateLocationStage,
} from '../stages/enrich/EstimateLocationStage';
import type { PipelineSlicePayload, StageResult } from '../types';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * A LOCATION HISTORY IMPORTED AFTER THE PHOTOS PLACES THE PHOTOS.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * `enrich.estimate_location` records a photo with no GPS and nothing within
 * 24 hours as `skipped: no_donor_in_window`. THE ONE RULE never offers it
 * again. Import the photos first and the GPX tracks for the same days
 * second: before `LocationDonorArrivalService` the photos stayed off the
 * map. What only a real database shows:
 *
 *  1. the bug: after the positions land, the sweep offers none of the photos;
 *  2. the re-open takes only the `no_donor_in_window` rows that have a
 *     donor now, across pages of the keyset, then dispatches them as slices;
 *  3. the photo that slice runs on is placed from the nearest new fix;
 *  4. a photo 30 hours from the nearest fix stays unplaced and stays decided,
 *     even though it sits between the two tracks, inside the import's span;
 *  5. a photo a person placed by hand keeps their coordinate: the stage
 *     re-decides it as `has_own_location` and writes nothing;
 *  6. an estimate already written and a skip for another reason are left as
 *     they were;
 *  7. a second request re-opens nothing.
 *
 * Opt-in like its neighbours: set `PIPELINE_TEST_DATABASE_URL` (or
 * `DATABASE_URL`) to a migrated database, or run
 * `make test-db ARGS=locationDonorArrival`. Every fixture belongs to a
 * synthetic user and is deleted in `afterAll`; donor lookups are user-scoped,
 * so nothing else in the database can lend a fixture a coordinate.
 */

const DATABASE_ENV = { urlEnvVar: 'PIPELINE_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[pipeline/locationDonorArrival.integration] SKIPPED: ${availability.reason}`);
}

jest.setTimeout(60_000);

function makeLogger() {
  return { setContext: jest.fn(), log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

/** A walk through Lisbon on the morning of 10 March 2024: the first GPX track. */
const TRACK_A = [
  { at: '2024-03-10T09:00:00Z', lat: 38.7139, lng: -9.1335 },
  { at: '2024-03-10T09:30:00Z', lat: 38.7107, lng: -9.1366 },
  { at: '2024-03-10T10:00:00Z', lat: 38.7078, lng: -9.1365 },
  { at: '2024-03-10T10:30:00Z', lat: 38.7051, lng: -9.1447 },
  { at: '2024-03-10T11:00:00Z', lat: 38.7036, lng: -9.1605 },
];

/** Four days later in Belém: the second track of the same import. */
const TRACK_B = [
  { at: '2024-03-14T09:00:00Z', lat: 38.6916, lng: -9.216 },
  { at: '2024-03-14T10:00:00Z', lat: 38.6929, lng: -9.2058 },
  { at: '2024-03-14T11:00:00Z', lat: 38.6975, lng: -9.2063 },
];

/** A fix that was already there, far from both tracks, with the photo it placed. */
const EARLIER_FIX = { at: '2024-03-12T23:50:00Z', lat: 38.7223, lng: -9.1393 };

/** Where the person dropped the pin by hand. */
const BY_HAND = { lat: 38.7169, lng: -9.1399 };

describeWithDb(`location donors arriving after the photos (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let ctx: UserServiceContext;

  const ids = {
    /** 10:10 on the day of track A: ten minutes after its 10:00 fix. */
    photo: randomUUID(),
    /** 11 March 17:00: 30 hours after track A ends, 64 before track B starts. */
    farPhoto: randomUUID(),
    /** 10:45 on the day of track A, placed by a person before the tracks came. */
    handPlaced: randomUUID(),
    /** 13 March 00:00, estimated from {@link EARLIER_FIX} before the import. */
    alreadyPlaced: randomUUID(),
    /** A calendar event naming its venue: the geocoder's, never a neighbour's. */
    named: randomUUID(),
  };
  const isFixture = (id: string): boolean => (Object.values(ids) as string[]).includes(id);

  const stage = () => new EstimateLocationStage(dataSource, makeLogger() as never);
  const ledger = () => new PipelineStateService(dataSource, makeLogger() as never);

  const sendMany = jest.fn(
    async (_queue: string, _jobs: Array<{ name: string; data: Record<string, unknown> }>) => {
      /* captured below */
    },
  );

  function arrivals(grant: number): LocationDonorArrivalService {
    return new LocationDonorArrivalService(
      dataSource,
      ledger(),
      { get: () => stage() } as never,
      { admissible: async () => grant } as never,
      { sendMany } as never,
      makeLogger() as never,
    );
  }

  async function seedEvent(
    eventId: string,
    args: {
      at: string;
      sourceSystem: string;
      locationName?: string | null;
      point?: { lat: number; lng: number };
    },
  ): Promise<void> {
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
       VALUES ($1, 'Event', 'Fixture', '{}'::jsonb, $2, 'events', $1)`,
      [eventId, ctx.userId],
    );
    await dataSource.query(
      `INSERT INTO ci.events
         (event_id, user_id, start_time, source_type, source_system, source_id, location_name,
          location_coordinates)
       VALUES ($1::uuid, $2, $3, 'ci.import', $4, $1::text, $5,
               CASE WHEN $6::float8 IS NULL THEN NULL
                    ELSE ST_SetSRID(ST_MakePoint($7::float8, $6::float8), 4326)::geography END)`,
      [
        eventId,
        ctx.userId,
        args.at,
        args.sourceSystem,
        args.locationName ?? null,
        args.point?.lat ?? null,
        args.point?.lng ?? null,
      ],
    );
  }

  async function insertFixes(fixes: ReadonlyArray<{ at: string; lat: number; lng: number }>): Promise<void> {
    for (const fix of fixes) {
      await dataSource.query(
        `INSERT INTO ci.position (id, time, user_id, location, accuracy_meters, source, source_system)
         VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, 8, 'gps', 'gpx')`,
        [randomUUID(), fix.at, ctx.userId, fix.lng, fix.lat],
      );
    }
  }

  /** What the pipeline does with a slice: claim, run, record. */
  async function runSlice(sliceIds: string[]): Promise<Map<string, StageResult>> {
    const real = stage();
    const claimed = await ledger().claim(real, 'event', sliceIds, ctx.userId);
    const results = await real.run(ctx, claimed);

    await ledger().complete(real, 'event', results);

    return results;
  }

  async function ledgerRow(id: string) {
    const [row] = await dataSource.query<
      Array<{ status: string; reason: string | null; stage_version: number }>
    >(
      `SELECT status, reason, stage_version FROM ci.pipeline_state
        WHERE entity_type = 'event' AND entity_id = $1 AND stage = $2`,
      [id, ENRICH_ESTIMATE_LOCATION_STAGE_ID],
    );

    return row;
  }

  async function eventRow(id: string) {
    const [row] = await dataSource.query<
      Array<{
        lat: number | null;
        lng: number | null;
        location_source: string | null;
        is_inferred: boolean;
        donor_id: string | null;
      }>
    >(
      `SELECT ST_Y(location_coordinates::geometry) AS lat,
              ST_X(location_coordinates::geometry) AS lng,
              metadata->>'location_source'         AS location_source,
              is_inferred,
              inference_sources->>'donor_id'       AS donor_id
         FROM ci.events
        WHERE event_id = $1`,
      [id],
    );

    return row;
  }

  const dispatchedIds = (): string[] =>
    sendMany.mock.calls.flatMap(([, jobs]) => jobs.flatMap((job) => (job.data as PipelineSlicePayload).ids));

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [],
      synchronize: false,
      logging: false,
    });
    await dataSource.initialize();

    schemaLock = await acquireSchemaWriteLock(dataSource, 'pipeline/locationDonorArrival.integration');

    const query = (sql: string, params?: unknown[]): Promise<unknown> => dataSource.query(sql, params);
    ctx = { userId: await createSyntheticTestUser(query, 'LocationDonorArrival') } as UserServiceContext;

    await createPositionChunks(dataSource, ctx.userId, '2024-03-10T00:00:00Z', '2024-03-15T00:00:00Z');

    // The photos land first, with nothing to borrow from but the one earlier fix.
    await insertFixes([EARLIER_FIX]);
    await seedEvent(ids.photo, { at: '2024-03-10T10:10:00Z', sourceSystem: 'google_photos' });
    await seedEvent(ids.farPhoto, { at: '2024-03-11T17:00:00Z', sourceSystem: 'google_photos' });
    await seedEvent(ids.handPlaced, { at: '2024-03-10T10:45:00Z', sourceSystem: 'google_photos' });
    await seedEvent(ids.alreadyPlaced, { at: '2024-03-13T00:00:00Z', sourceSystem: 'google_photos' });
    await seedEvent(ids.named, {
      at: '2024-03-10T10:20:00Z',
      sourceSystem: 'calendar',
      locationName: 'Time Out Market Lisboa',
    });

    // The stage's first pass, as the nightly sweep runs it.
    const offered = await ledger().selectStale(stage(), ctx.userId, null, 1000);
    const first = await runSlice(offered.filter(isFixture));

    expect(first.get(ids.photo)).toEqual({ outcome: 'skipped', reason: 'no_donor_in_window' });
    expect(first.get(ids.farPhoto)).toEqual({ outcome: 'skipped', reason: 'no_donor_in_window' });
    expect(first.get(ids.handPlaced)).toEqual({ outcome: 'skipped', reason: 'no_donor_in_window' });
    expect(first.get(ids.alreadyPlaced)).toMatchObject({ outcome: 'done', detail: { donor: 'position' } });
    expect(first.get(ids.named)).toMatchObject({ outcome: 'skipped', reason: 'has_location_name' });

    // A person drops a pin on one of them, the way the event form saves it.
    // `CalendarEventService.update` does not re-open this stage for that, so
    // the ledger still says `no_donor_in_window`.
    await dataSource.query(
      `UPDATE ci.events
          SET location_coordinates = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
              metadata = COALESCE(metadata, '{}'::jsonb) || '{"location_source": "manual"}'::jsonb
        WHERE event_id = $1`,
      [ids.handPlaced, BY_HAND.lng, BY_HAND.lat],
    );

    // Then the location history for the same days.
    await insertFixes([...TRACK_A, ...TRACK_B]);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      if (ctx != null) {
        await dataSource.query('DELETE FROM ci.pipeline_state WHERE entity_id = ANY($1::uuid[])', [
          Object.values(ids),
        ]);
        await dataSource.query('DELETE FROM ci.events WHERE user_id = $1', [ctx.userId]);
        await dataSource.query('DELETE FROM ci.position WHERE user_id = $1', [ctx.userId]);
        await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = $1', [ctx.userId]);
        await dataSource.query('DELETE FROM ci.users WHERE id = $1', [ctx.userId]);
      }

      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('offers none of the unplaced photos once the positions have landed (the bug)', async () => {
    const stale = await ledger().selectStale(stage(), ctx.userId, null, 1000);

    expect(stale.filter(isFixture)).toEqual([]);
  });

  it('re-opens and dispatches only the unplaced rows that now have a donor, page by page', async () => {
    // One row per page, so the keyset has to carry the walk from the first
    // track to the second.
    const result = await arrivals(5).reopenNear(ctx.userId, TRACK_A[0].at, TRACK_B[TRACK_B.length - 1].at, 1);

    expect(result).toEqual({ reopened: 2, dispatched: 2 });
    expect(dispatchedIds().sort()).toEqual([ids.photo, ids.handPlaced].sort());

    for (const [queue, jobs] of sendMany.mock.calls) {
      expect(queue).toBe(stage().queue);

      for (const job of jobs) {
        expect(job.data).toMatchObject({
          stage: STAGE_IDS.ENRICH_ESTIMATE_LOCATION,
          entityType: 'event',
          userId: ctx.userId,
          runId: null,
          shardId: null,
        });
        expect((job.data as PipelineSlicePayload).ids.length).toBeLessThanOrEqual(DEFAULT_SLICE_SIZE);
      }
    }

    // What was not dispatched would still reach the stage: the rows are stale.
    const stale = await ledger().selectStale(stage(), ctx.userId, null, 1000);
    expect(stale.filter(isFixture).sort()).toEqual([ids.photo, ids.handPlaced].sort());
  });

  it('places the photo from the nearest new fix when the slice runs', async () => {
    const results = await runSlice(dispatchedIds());

    expect(results.get(ids.photo)).toMatchObject({ outcome: 'done', detail: { donor: 'position' } });

    const photo = await eventRow(ids.photo);
    expect(photo.location_source).toBe('estimated');
    expect(photo.is_inferred).toBe(true);
    expect(Number(photo.lat)).toBeCloseTo(TRACK_A[2].lat, 6);
    expect(Number(photo.lng)).toBeCloseTo(TRACK_A[2].lng, 6);
  });

  it('leaves the pin a person placed exactly where they put it', async () => {
    const row = await eventRow(ids.handPlaced);

    expect(row.location_source).toBe('manual');
    expect(row.is_inferred).toBe(false);
    expect(Number(row.lat)).toBeCloseTo(BY_HAND.lat, 6);
    expect(Number(row.lng)).toBeCloseTo(BY_HAND.lng, 6);
    expect(await ledgerRow(ids.handPlaced)).toMatchObject({ status: 'skipped', reason: 'has_own_location' });
  });

  it('keeps a photo 30 hours from the nearest fix unplaced with its decision standing', async () => {
    const row = await eventRow(ids.farPhoto);

    expect(row.lat).toBeNull();
    expect(row.location_source).toBeNull();
    expect(await ledgerRow(ids.farPhoto)).toEqual({
      status: 'skipped',
      reason: 'no_donor_in_window',
      stage_version: stage().version,
    });
  });

  it('re-opens nothing for a span that brought no location, as a failed row whose event never landed would', async () => {
    // The push counts a failed row with a coordinate in its span without
    // knowing whether its event was written. If it was not, the span still
    // names that instant. The donor test is what keeps it from mattering.
    sendMany.mockClear();

    const result = await arrivals(5).reopenNear(ctx.userId, '2024-03-11T17:00:00Z', '2024-03-11T17:00:00Z');

    expect(result).toEqual({ reopened: 0, dispatched: 0 });
    expect(sendMany).not.toHaveBeenCalled();
    expect(await ledgerRow(ids.farPhoto)).toEqual({
      status: 'skipped',
      reason: 'no_donor_in_window',
      stage_version: stage().version,
    });
  });

  it('leaves an estimate already written and a skip for another reason as they were', async () => {
    expect(await ledgerRow(ids.alreadyPlaced)).toMatchObject({
      status: 'done',
      stage_version: stage().version,
    });
    expect(await ledgerRow(ids.named)).toMatchObject({
      status: 'skipped',
      reason: 'has_location_name',
      stage_version: stage().version,
    });

    const earlier = await eventRow(ids.alreadyPlaced);
    expect(Number(earlier.lat)).toBeCloseTo(EARLIER_FIX.lat, 6);
    expect((await eventRow(ids.named)).lat).toBeNull();
  });

  it('re-opens nothing on a second request for the same span', async () => {
    sendMany.mockClear();

    const again = await arrivals(5).reopenNear(ctx.userId, TRACK_A[0].at, TRACK_B[TRACK_B.length - 1].at);

    expect(again).toEqual({ reopened: 0, dispatched: 0 });
    expect(sendMany).not.toHaveBeenCalled();
  });
});
