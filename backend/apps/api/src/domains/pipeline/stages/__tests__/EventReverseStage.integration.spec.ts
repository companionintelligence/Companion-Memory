import { randomUUID } from 'node:crypto';

import { DataSource, type DataSourceOptions } from 'typeorm';

import { GeocodeCacheEntity, GeocodeService, privateSemanticTypeSql } from '@ci/domains/geocode';

import { ScratchDatabase, scratchDatabaseAvailability } from '../../../__tests__/support/scratchDatabase';
import { EventReverseStage } from '../enrich/EventReverseStage';

/**
 * `enrich.event_reverse` over Timeline visits, against real Postgres: which
 * coordinates reach the provider and how many times.
 *
 * The unit spec answers the place lookup from a TypeScript mirror of its SQL.
 * This runs the SQL, the real `GeocodeService` and the real `ci.geocode_cache`,
 * with a fake provider that records every request it is sent. So "the provider
 * was never asked about home" here means the request never left the stage.
 *
 * Skips (loudly) without an administrative connection; see
 * `domains/__tests__/support/scratchDatabase.ts`.
 */

const availability = scratchDatabaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[pipeline/EventReverseStage.integration] SKIPPED: ${availability.reason}`);
}

jest.setTimeout(600_000);

/** Made-up Lisbon places. None of these is anybody's real address. */
const HOME = { lat: 38.7223, lng: -9.1393 };
const WORK = { lat: 38.7369, lng: -9.1427 };
const CAFE = { lat: 38.7139, lng: -9.1335 };
const MUSEUM = { lat: 38.6916, lng: -9.216 };

const DAY = 24 * 60 * 60 * 1000;
const FIRST_DAY = Date.parse('2026-03-02T09:00:00Z');

type Point = { lat: number; lng: number };

describeWithDatabase(`enrich.event_reverse names Timeline visits (${availability.target})`, () => {
  let scratch: ScratchDatabase;
  let cacheSource: DataSource;
  let userId: string;

  beforeAll(async () => {
    scratch = await ScratchDatabase.create({ createdBy: 'event reverse timeline visits' });
    // The scratch connection carries no entities; GeocodeService needs the cache
    // repository, so a second connection to the same scratch database has one.
    cacheSource = new DataSource({
      ...(scratch.dataSource.options as DataSourceOptions),
      entities: [GeocodeCacheEntity],
    } as DataSourceOptions);
    await cacheSource.initialize();
  });

  afterAll(async () => {
    await cacheSource?.destroy();
    await scratch?.drop();
  });

  beforeEach(async () => {
    userId = await user();
    // Each test starts with a cold cache, so a provider count is that test's own.
    await scratch.dataSource.query(`DELETE FROM ci.geocode_cache`);
  });

  async function user(): Promise<string> {
    const id = randomUUID();

    await scratch.dataSource.query(`INSERT INTO ci.users (id, email) VALUES ($1::uuid, $2)`, [
      id,
      `${id}@example.test`,
    ]);

    return id;
  }

  let visitsIssued = 0;

  /** One visit event, shaped the way the Timeline importer writes one. */
  async function visit(args: {
    point: Point;
    semanticType?: string;
    placeId?: string;
    name?: string;
    day?: number;
    deleted?: boolean;
    locationSource?: string;
    owner?: string;
  }): Promise<string> {
    const id = randomUUID();
    const owner = args.owner ?? userId;
    const metadata: Record<string, unknown> = {};

    if (args.semanticType != null) {
      metadata.SemanticType = args.semanticType;
    }

    if (args.placeId != null) {
      metadata.PlaceId = args.placeId;
    }

    if (args.locationSource != null) {
      metadata.location_source = args.locationSource;
    }

    await scratch.dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
       VALUES ($1, 'Event', $2, '{}'::jsonb, $3, 'events', $1)`,
      [id, args.name ?? 'Visit', owner],
    );
    await scratch.dataSource.query(
      `INSERT INTO ci.events
         (event_id, user_id, start_time, end_time, category, event_type, source_type, source_system, source_id,
          location_coordinates, location_name, metadata, is_deleted)
       VALUES ($1::uuid, $2::uuid, $3::timestamptz, $3::timestamptz + interval '1 hour', 'location', 'visit',
               'ci.import', 'google_timeline', $1::text,
               ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, $6, $7::jsonb, $8)`,
      [
        id,
        owner,
        new Date(FIRST_DAY + (args.day ?? visitsIssued++) * DAY),
        args.point.lng,
        args.point.lat,
        args.name ?? null,
        JSON.stringify(metadata),
        args.deleted ?? false,
      ],
    );

    return id;
  }

  /** The stage over the real service and cache, plus the provider's request log. */
  function harness() {
    const asked: Point[] = [];
    const provider = {
      geocode: jest.fn(),
      reverseGeocode: jest.fn(async (lat: number, lng: number) => {
        asked.push({ lat, lng });

        return {
          status: 'OK',
          lat,
          lng,
          normalizedAddress: `Rua Inventada ${asked.length}, Lisboa, Portugal`,
          components: {},
        };
      }),
    };
    const logger = {
      setContext: jest.fn(),
      log: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    const geocodeService = new GeocodeService(
      cacheSource.getRepository(GeocodeCacheEntity),
      provider as never,
      logger as never,
    );
    const stage = new EventReverseStage(
      scratch.dataSource,
      geocodeService,
      logger as never,
      {
        sendMany: jest.fn(async () => undefined),
      } as never,
    );

    return { stage, asked };
  }

  async function sweep(stage: EventReverseStage, ids: string[], sliceSize: number) {
    const outcomes = new Map<string, string>();

    for (let start = 0; start < ids.length; start += sliceSize) {
      const slice = ids.slice(start, start + sliceSize);
      const results = await stage.run({ userId } as never, slice);

      for (const id of slice) {
        outcomes.set(id, `${results.get(id)?.outcome}:${results.get(id)?.reason ?? ''}`);
      }
    }

    return outcomes;
  }

  async function names(ids: string[]): Promise<Map<string, string | null>> {
    const rows = await scratch.dataSource.query<Array<{ event_id: string; location_name: string | null }>>(
      `SELECT event_id, location_name FROM ci.events WHERE event_id = ANY($1::uuid[])`,
      [ids],
    );

    return new Map(rows.map((row) => [row.event_id, row.location_name]));
  }

  function near(a: Point, b: Point): boolean {
    return a.lat.toFixed(4) === b.lat.toFixed(4) && a.lng.toFixed(4) === b.lng.toFixed(4);
  }

  it('never asks about home or work, then asks once for a café visited across slices and cells', async () => {
    const home = [
      await visit({ point: HOME, semanticType: 'home', placeId: 'ChIJ-fake-home', name: 'Home' }),
      // The second lock: labelled home, but no name at all.
      await visit({ point: HOME, semanticType: 'home', placeId: 'ChIJ-fake-home' }),
    ];
    const work = [await visit({ point: WORK, semanticType: 'work', placeId: 'ChIJ-fake-work' })];
    const cafe: string[] = [];

    for (let i = 0; i < 12; i += 1) {
      // The café's recorded point drifts ~20 m per visit: three cells.
      cafe.push(
        await visit({
          point: { lat: CAFE.lat + (i % 3) * 0.0002, lng: CAFE.lng },
          semanticType: 'unknown',
          placeId: 'ChIJ-fake-cafe',
        }),
      );
    }

    const { stage, asked } = harness();
    // Slices of four, interleaved, so the café is spread over every slice.
    const outcomes = await sweep(stage, [...home, ...work, ...cafe], 4);

    expect(asked).toHaveLength(1);
    expect(near(asked[0], CAFE)).toBe(true);
    expect(asked.some((point) => near(point, HOME) || near(point, WORK))).toBe(false);

    for (const id of [...home, ...work]) {
      expect(outcomes.get(id)).toBe('skipped:private_place');
    }

    const written = await names([...home, ...work, ...cafe]);
    expect(written.get(home[0])).toBe('Home');
    expect(written.get(home[1])).toBeNull();
    expect(written.get(work[0])).toBeNull();
    expect(new Set(cafe.map((id) => written.get(id)))).toEqual(
      new Set(['Rua Inventada 1, Lisboa, Portugal']),
    );

    const [{ count }] = await scratch.dataSource.query(`SELECT count(*)::int AS count FROM ci.geocode_cache`);
    expect(count).toBe(1);
  });

  it('refuses an unlabelled visit to a place another visit calls home, even a deleted one', async () => {
    await visit({
      point: HOME,
      semanticType: 'home',
      placeId: 'ChIJ-fake-home-2',
      name: 'Home',
      deleted: true,
    });
    const unlabelled = await visit({ point: HOME, semanticType: 'unknown', placeId: 'ChIJ-fake-home-2' });

    const { stage, asked } = harness();
    const outcomes = await sweep(stage, [unlabelled], 10);

    expect(outcomes.get(unlabelled)).toBe('skipped:private_place');
    expect(asked).toHaveLength(0);
  });

  it("keeps the PlaceId per user: another person's home label and earlier visit change nothing", async () => {
    const other = await user();
    // Same PlaceId, different owner, marked home and earlier than this user's.
    await visit({ point: MUSEUM, semanticType: 'home', placeId: 'ChIJ-fake-shared', owner: other, day: 0 });
    const mine = await visit({ point: CAFE, semanticType: 'unknown', placeId: 'ChIJ-fake-shared', day: 5 });

    const { stage, asked } = harness();
    const outcomes = await sweep(stage, [mine], 10);

    expect(outcomes.get(mine)).toBe('done:');
    expect(asked).toHaveLength(1);
    expect(near(asked[0], CAFE)).toBe(true);
  });

  it('looks a place up at its earliest measured visit, passing over estimates and tombstones', async () => {
    await visit({ point: MUSEUM, placeId: 'ChIJ-fake-pick', day: 0, locationSource: 'estimated' });
    await visit({ point: HOME, placeId: 'ChIJ-fake-pick', day: 1, deleted: true });
    const earliestMeasured = { lat: CAFE.lat + 0.0004, lng: CAFE.lng };
    await visit({ point: earliestMeasured, placeId: 'ChIJ-fake-pick', day: 2, name: 'Café Inventado' });
    const later = await visit({ point: CAFE, placeId: 'ChIJ-fake-pick', day: 3 });

    const { stage, asked } = harness();
    await sweep(stage, [later], 10);

    expect(asked).toHaveLength(1);
    expect(near(asked[0], earliestMeasured)).toBe(true);
  });

  it('leaves a visit that arrived with its own name alone', async () => {
    const takeout = await visit({
      point: CAFE,
      semanticType: 'aliased_location',
      placeId: 'ChIJ-fake-takeout',
      name: 'Café Inventado, Rua Inventada 1, Lisboa',
    });

    const { stage, asked } = harness();
    const outcomes = await sweep(stage, [takeout], 10);

    expect(outcomes.get(takeout)).toBe('skipped:name_not_owned');
    expect(asked).toHaveLength(0);
    expect((await names([takeout])).get(takeout)).toBe('Café Inventado, Rua Inventada 1, Lisboa');
  });

  it("the listener's SQL refuses labelled events and keeps unlabelled ones", async () => {
    // `GeocodeBatchListener` splices this fragment into its reverse selection.
    // An event with no SemanticType must still be selected, which is what the
    // COALESCE inside it is for.
    const unlabelled = await visit({ point: MUSEUM });
    const unknown = await visit({ point: MUSEUM, semanticType: 'unknown' });
    await visit({ point: HOME, semanticType: 'INFERRED_HOME' });
    await visit({ point: WORK, semanticType: ' Work ' });

    const rows = await scratch.dataSource.query<Array<{ event_id: string }>>(
      `SELECT event.event_id FROM ci.events event
        WHERE event.user_id = $1::uuid AND NOT (${privateSemanticTypeSql('event.metadata')})`,
      [userId],
    );

    expect(new Set(rows.map((row) => row.event_id))).toEqual(new Set([unlabelled, unknown]));
  });
});
