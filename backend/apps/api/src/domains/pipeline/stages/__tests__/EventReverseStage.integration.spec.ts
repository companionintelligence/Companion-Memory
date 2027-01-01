import { randomUUID } from 'node:crypto';

import { DataSource, type DataSourceOptions } from 'typeorm';

import {
  GeocodeCacheEntity,
  GeocodeService,
  privateLabelSql,
  privateSemanticTypeSql,
  reverseBackfillSql,
} from '@ci/domains/geocode';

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
    /** `PrivatePlace`, the importer's own verdict. */
    privatePlace?: string;
    placeId?: string;
    name?: string;
    day?: number;
    deleted?: boolean;
    locationSource?: string;
    /** `inference_sources.method`, as the location estimator writes it. */
    inferenceMethod?: string;
    owner?: string;
  }): Promise<string> {
    const id = randomUUID();
    const owner = args.owner ?? userId;
    const metadata: Record<string, unknown> = {};

    if (args.semanticType != null) {
      metadata.SemanticType = args.semanticType;
    }

    if (args.privatePlace != null) {
      metadata.PrivatePlace = args.privatePlace;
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
          location_coordinates, location_name, metadata, is_deleted, inference_sources)
       VALUES ($1::uuid, $2::uuid, $3::timestamptz, $3::timestamptz + interval '1 hour', 'location', 'visit',
               'ci.import', 'google_timeline', $1::text,
               ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, $6, $7::jsonb, $8, $9::jsonb)`,
      [
        id,
        owner,
        new Date(FIRST_DAY + (args.day ?? visitsIssued++) * DAY),
        args.point.lng,
        args.point.lat,
        args.name ?? null,
        JSON.stringify(metadata),
        args.deleted ?? false,
        JSON.stringify(args.inferenceMethod == null ? {} : { method: args.inferenceMethod }),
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

  it('never picks a coarse point for a place: approximate, user_approximate or an old estimate', async () => {
    // Each of these stands for a town or a guess, not where the person was. The
    // point picked is looked up for every visit to the place, so a coarse one
    // would name them all after the town.
    await visit({ point: MUSEUM, placeId: 'ChIJ-fake-coarse', day: 0, locationSource: 'approximate' });
    await visit({ point: HOME, placeId: 'ChIJ-fake-coarse', day: 1, locationSource: 'user_approximate' });
    await visit({
      point: WORK,
      placeId: 'ChIJ-fake-coarse',
      day: 2,
      locationSource: 'reverse_geocoded',
      inferenceMethod: 'temporal_nn',
    });
    const measured = { lat: CAFE.lat + 0.0004, lng: CAFE.lng };
    await visit({ point: measured, placeId: 'ChIJ-fake-coarse', day: 3, name: 'Café Inventado' });
    const later = await visit({ point: CAFE, placeId: 'ChIJ-fake-coarse', day: 4 });
    // Control: a name this stage wrote over a measured point is still measured.
    const named = { lat: MUSEUM.lat + 0.0004, lng: MUSEUM.lng };
    await visit({ point: named, placeId: 'ChIJ-fake-named', day: 0, locationSource: 'reverse_geocoded' });
    const laterNamed = await visit({ point: MUSEUM, placeId: 'ChIJ-fake-named', day: 1 });

    const { stage, asked } = harness();
    await sweep(stage, [later, laterNamed], 10);

    expect(asked).toHaveLength(2);
    expect(asked.some((point) => near(point, measured))).toBe(true);
    expect(asked.some((point) => near(point, named))).toBe(true);
  });

  it('trims labels and place ids in SQL the way TypeScript does, tabs and no-break spaces too', async () => {
    // A work visit whose PlaceId ends in a tab plus an unlabelled visit to the
    // same place without one. Plain btrim() keeps the tab, so the place lookup
    // would not find the work visit and the unlabelled one would go out.
    const work = await visit({ point: WORK, semanticType: 'work\t', placeId: 'ChIJ-fake-tab\t' });
    const unlabelled = await visit({ point: WORK, semanticType: 'unknown', placeId: 'ChIJ-fake-tab' });
    const home = await visit({ point: HOME, semanticType: '\u00a0home' });

    const { stage, asked } = harness();
    const outcomes = await sweep(stage, [unlabelled, home], 10);

    expect(outcomes.get(unlabelled)).toBe('skipped:private_place');
    expect(outcomes.get(home)).toBe('skipped:private_place');
    expect(asked).toHaveLength(0);

    const rows = await scratch.dataSource.query<Array<{ event_id: string }>>(
      `SELECT event.event_id FROM ci.events event
        WHERE event.user_id = $1::uuid AND ${privateSemanticTypeSql('event.metadata')}`,
      [userId],
    );
    expect(new Set(rows.map((row) => row.event_id))).toEqual(new Set([work, home]));
  });

  it('refuses a place the importer marked PrivatePlace while Google said unknown, and its other visits', async () => {
    // The importer's verdict from evidence Google's label does not carry (the
    // phone's frequent places, a coordinate match). Trimmed like the label.
    const marked = await visit({
      point: HOME,
      semanticType: 'unknown',
      privatePlace: '\u00a0home\t',
      placeId: 'ChIJ-fake-verdict-home',
    });
    const sameHome = await visit({ point: HOME, semanticType: 'unknown', placeId: 'ChIJ-fake-verdict-home' });
    const noPlaceId = await visit({ point: WORK, semanticType: 'unknown', privatePlace: 'WORK' });
    const notPrivate = await visit({ point: CAFE, semanticType: 'unknown', privatePlace: 'unknown' });

    const { stage, asked } = harness();
    const outcomes = await sweep(stage, [marked, sameHome, noPlaceId, notPrivate], 10);

    expect(outcomes.get(marked)).toBe('skipped:private_place');
    expect(outcomes.get(sameHome)).toBe('skipped:private_place');
    expect(outcomes.get(noPlaceId)).toBe('skipped:private_place');
    expect(outcomes.get(notPrivate)).toBe('done:');
    expect(asked).toHaveLength(1);
    expect(asked.some((point) => near(point, HOME) || near(point, WORK))).toBe(false);

    const rows = await scratch.dataSource.query<Array<{ event_id: string }>>(
      `SELECT event.event_id FROM ci.events event
        WHERE event.user_id = $1::uuid AND ${privateLabelSql('event.metadata')}`,
      [userId],
    );
    expect(new Set(rows.map((row) => row.event_id))).toEqual(new Set([marked, noPlaceId]));
  });

  it("the legacy backfill's predicates refuse home, work and their places and leave PlaceIds to this stage", async () => {
    // `GeocodeBatchListener` and both Maintenance counts apply these lists.
    const other = await user();
    const plain = await visit({ point: MUSEUM });
    const labelled = await visit({ point: HOME, semanticType: 'INFERRED_HOME' });
    const spaced = await visit({ point: WORK, semanticType: ' Work ' });
    const deletedHome = await visit({
      point: HOME,
      semanticType: 'home',
      placeId: 'ChIJ-fake-legacy-home',
      deleted: true,
    });
    const sharesHome = await visit({
      point: HOME,
      semanticType: 'unknown',
      placeId: 'ChIJ-fake-legacy-home\t',
    });
    const cafe = await visit({ point: CAFE, semanticType: 'unknown', placeId: 'ChIJ-fake-legacy-cafe' });
    await visit({ point: MUSEUM, semanticType: 'home', placeId: 'ChIJ-fake-legacy-theirs', owner: other });
    const theirs = await visit({
      point: MUSEUM,
      semanticType: 'unknown',
      placeId: 'ChIJ-fake-legacy-theirs',
    });
    // A blank PlaceId is no PlaceId: it joins nothing, not even another blank one.
    const blankHome = await visit({ point: HOME, semanticType: 'home', placeId: '   ' });
    const blank = await visit({ point: MUSEUM, placeId: ' ' });
    // The importer's verdict, on a visit Google left unknown, and a visit to its place.
    const verdict = await visit({
      point: WORK,
      semanticType: 'unknown',
      privatePlace: ' work\t',
      placeId: 'ChIJ-fake-legacy-verdict',
    });
    const sharesVerdict = await visit({ point: WORK, placeId: 'ChIJ-fake-legacy-verdict' });
    const mine = [
      plain,
      labelled,
      spaced,
      deletedHome,
      sharesHome,
      cafe,
      theirs,
      blankHome,
      blank,
      verdict,
      sharesVerdict,
    ];

    const { always, autoSelection } = reverseBackfillSql('event');
    const select = async (predicates: string[], params: unknown[]) => {
      const rows = await scratch.dataSource.query<Array<{ event_id: string }>>(
        `SELECT event.event_id FROM ci.events event
          WHERE event.user_id = $1::uuid AND ${predicates.join(' AND ')}`,
        params,
      );

      return new Set(rows.map((row) => row.event_id));
    };

    expect(await select([...always, ...autoSelection], [userId])).toEqual(new Set([plain, blank]));
    expect(await select([...always, 'event.event_id = ANY($2::uuid[])'], [userId, mine])).toEqual(
      new Set([plain, cafe, theirs, blank]),
    );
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
