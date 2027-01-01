import { randomUUID } from 'node:crypto';

import { GeocodeService } from '@ci/domains/geocode';

import { ScratchDatabase, scratchDatabaseAvailability } from '../../../__tests__/support/scratchDatabase';
import { PositionReverseStage } from '../enrich/PositionReverseStage';

/**
 * Which GPS fixes `enrich.position_reverse` pays to name, against real Postgres.
 * The unit spec stubs this query, so what counts as a stay is proved here.
 *
 * Skips (loudly) without an administrative connection; see
 * `domains/__tests__/support/scratchDatabase.ts`.
 */

const availability = scratchDatabaseAvailability();
const describeWithDatabase = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[pipeline/PositionReverseStage.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(600_000);

const START = Date.parse('2024-05-01T12:00:00Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

const CAFE = { lat: 37.4224, lng: -122.0841 };

describeWithDatabase(`enrich.position_reverse pays for stays (${availability.target})`, () => {
  let scratch: ScratchDatabase;
  let userId: string;

  beforeAll(async () => {
    scratch = await ScratchDatabase.create({ createdBy: 'position reverse stays' });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  beforeEach(async () => {
    userId = await user();
  });

  async function user(): Promise<string> {
    const id = randomUUID();

    await scratch.dataSource.query(`INSERT INTO ci.users (id, email) VALUES ($1::uuid, $2)`, [
      id,
      `${id}@example.test`,
    ]);

    return id;
  }

  async function fix(at: number, point = CAFE, owner = userId): Promise<string> {
    const id = randomUUID();

    await scratch.dataSource.query(
      `INSERT INTO ci.position (id, time, user_id, location, source)
       VALUES ($1::uuid, $2::timestamptz, $3::uuid, ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, 'gps')`,
      [id, new Date(at), owner, point.lng, point.lat],
    );

    return id;
  }

  async function run(ids: string[]) {
    const reverseGeocode = jest.fn(async () => ({
      status: 'OK',
      placeName: 'A cafe',
      cached: false,
      retryable: false,
      components: null,
    }));
    const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const stage = new PositionReverseStage(
      scratch.dataSource,
      { reverseGeocode } as never,
      logger as never,
      { sendMany: jest.fn() } as never,
    );
    const results = await stage.run({ userId } as never, ids);

    return { calls: reverseGeocode.mock.calls.length, outcomes: ids.map((id) => results.get(id)?.outcome) };
  }

  it('names a place with fixes in five different minutes, with one lookup', async () => {
    const ids: string[] = [];

    for (let n = 0; n < 5; n += 1) {
      ids.push(await fix(START + n * 10 * MINUTE));
    }

    expect(await run(ids)).toEqual({ calls: 1, outcomes: Array(5).fill('done') });
  });

  it('counts the whole stay, not only the fixes in the slice', async () => {
    const ids: string[] = [];

    for (let n = 0; n < 5; n += 1) {
      ids.push(await fix(START + n * 10 * MINUTE));
    }

    expect(await run([ids[2]!])).toEqual({ calls: 1, outcomes: ['done'] });
  });

  it('names a sparse stay whose last fix arrives after the others were judged', async () => {
    const early: string[] = [];

    for (let n = 0; n < 4; n += 1) {
      early.push(await fix(START + n * 30 * MINUTE));
    }

    expect(await run(early)).toEqual({ calls: 0, outcomes: Array(4).fill('skipped') });

    const late = await fix(START + 120 * MINUTE);

    expect(await run([late])).toEqual({ calls: 1, outcomes: ['done'] });
  });

  it('counts a fix on the edge between two cells in the cell it rounds into', async () => {
    const edge = { lat: 1.32355, lng: 1.34375 };
    const ids: string[] = [];

    for (let n = 0; n < 5; n += 1) {
      ids.push(await fix(START + n * 10 * MINUTE, edge));
    }

    expect((await run(ids)).outcomes).toEqual(Array(5).fill('done'));
  });

  it('does not add up five minutes spread over more than one window', async () => {
    const ids: string[] = [];

    for (let n = 0; n < 6; n += 1) {
      ids.push(await fix(START + n * 45 * MINUTE));
    }

    expect(await run(ids)).toEqual({ calls: 0, outcomes: Array(6).fill('skipped') });
  });

  it('skips a walk across the cell, however often the phone recorded', async () => {
    const ids: string[] = [];

    for (let n = 0; n < 8; n += 1) {
      ids.push(await fix(START + n * SECOND));
    }

    expect(await run(ids)).toEqual({ calls: 0, outcomes: Array(8).fill('skipped') });
  });

  it('skips a street driven past on many days', async () => {
    const ids: string[] = [];

    for (let n = 0; n < 8; n += 1) {
      ids.push(await fix(START + n * DAY));
    }

    expect(await run(ids)).toEqual({ calls: 0, outcomes: Array(8).fill('skipped') });
  });

  it('does not count fixes in the next cell, or somebody else in this one', async () => {
    const id = await fix(START);
    const other = await user();

    for (let n = 1; n < 6; n += 1) {
      await fix(START + n * MINUTE, { lat: CAFE.lat + 0.0002, lng: CAFE.lng });
      await fix(START + n * MINUTE + SECOND, CAFE, other);
    }

    expect(await run([id])).toEqual({ calls: 0, outcomes: ['skipped'] });
  });

  it('names a fix passing through a cell that is already cached', async () => {
    const point = { lat: 48.8584, lng: 2.2945 };
    const id = await fix(START, point);

    await scratch.dataSource.query(
      `INSERT INTO ci.geocode_cache (query_hash, raw_query, status, normalized_address)
       VALUES ($1, 'test', 'OK', 'Champ de Mars, Paris')`,
      [GeocodeService.hashReverseQuery(point.lat, point.lng)],
    );

    expect((await run([id])).outcomes).toEqual(['done']);
  });
});

/** Made-up Lisbon places. None of these is anybody's real address. */
const LISBON_HOME = { lat: 38.7223, lng: -9.1393 };
const LISBON_WORK = { lat: 38.7369, lng: -9.1427 };

/** A point `meters` due north of `from`. */
function north(from: { lat: number; lng: number }, meters: number) {
  return { lat: from.lat + meters / 111_195, lng: from.lng };
}

describeWithDatabase(`enrich.position_reverse keeps home and work out (${availability.target})`, () => {
  let scratch: ScratchDatabase;
  let userId: string;

  beforeAll(async () => {
    scratch = await ScratchDatabase.create({ createdBy: 'position reverse private places' });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  beforeEach(async () => {
    userId = await user();
  });

  async function user(): Promise<string> {
    const id = randomUUID();

    await scratch.dataSource.query(`INSERT INTO ci.users (id, email) VALUES ($1::uuid, $2)`, [
      id,
      `${id}@example.test`,
    ]);

    return id;
  }

  let staysIssued = 0;

  /**
   * Five fixes ten minutes apart at one point: a stay, which the stage pays to
   * name. Each stay gets a window of its own, three hours on from the last,
   * because `ci.position` is keyed on `(time, user_id)`.
   */
  async function stayAt(point: { lat: number; lng: number }, owner = userId): Promise<string[]> {
    const ids: string[] = [];
    const from = START + staysIssued++ * 3 * 60 * MINUTE;

    for (let n = 0; n < 5; n += 1) {
      const id = randomUUID();

      await scratch.dataSource.query(
        `INSERT INTO ci.position (id, time, user_id, location, source)
         VALUES ($1::uuid, $2::timestamptz, $3::uuid, ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, 'gps')`,
        [id, new Date(from + n * 10 * MINUTE), owner, point.lng, point.lat],
      );
      ids.push(id);
    }

    return ids;
  }

  /** A visit event the way the Timeline importer writes one. A null point is a visit with no coordinate. */
  async function visit(args: {
    point: { lat: number; lng: number } | null;
    semanticType?: string;
    /** `PrivatePlace`, the importer's own verdict. */
    privatePlace?: string;
    placeId?: string;
    deleted?: boolean;
    owner?: string;
  }): Promise<void> {
    const id = randomUUID();
    const owner = args.owner ?? userId;
    const metadata = {
      ...(args.semanticType == null ? {} : { SemanticType: args.semanticType }),
      ...(args.privatePlace == null ? {} : { PrivatePlace: args.privatePlace }),
      ...(args.placeId == null ? {} : { PlaceId: args.placeId }),
    };

    await scratch.dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id, linked_table, linked_id)
       VALUES ($1, 'Event', 'Visit', '{}'::jsonb, $2, 'events', $1)`,
      [id, owner],
    );
    await scratch.dataSource.query(
      `INSERT INTO ci.events
         (event_id, user_id, start_time, end_time, category, event_type, source_type, source_system, source_id,
          location_coordinates, metadata, is_deleted)
       VALUES ($1::uuid, $2::uuid, $3::timestamptz, $3::timestamptz + interval '1 hour', 'location', 'visit',
               'ci.import', 'google_timeline', $1::text,
               CASE WHEN $4::float8 IS NULL THEN NULL
                    ELSE ST_SetSRID(ST_MakePoint($4::float8, $5::float8), 4326)::geography END,
               $6::jsonb, $7)`,
      [
        id,
        owner,
        new Date(START - DAY),
        args.point?.lng ?? null,
        args.point?.lat ?? null,
        JSON.stringify(metadata),
        args.deleted ?? false,
      ],
    );
  }

  /**
   * A known place in a role, stored the way `KnownPlacesService.updateKnownPlace`
   * stores one: a relationship from the person's self entity to a Location.
   */
  async function knownPlace(args: {
    role: 'LIVES_IN' | 'WORKS_AT';
    locationPoint?: { lat: number; lng: number };
    confirmedPoint?: { lat: number; lng: number };
    locationOwner?: string;
    active?: boolean;
  }): Promise<void> {
    const location = randomUUID();
    const [existing] = await scratch.dataSource.query<Array<{ entity_id: string | null }>>(
      `SELECT entity_id FROM ci.users WHERE id = $1::uuid`,
      [userId],
    );
    let self = existing?.entity_id ?? null;

    if (self == null) {
      self = randomUUID();
      await scratch.dataSource.query(
        `INSERT INTO ci.entities (entity_id, entity_type, name, owner_user_id, is_self)
         VALUES ($1::uuid, 'Person', 'Me', $2::uuid, TRUE)`,
        [self, userId],
      );
      await scratch.dataSource.query(`UPDATE ci.users SET entity_id = $2::uuid WHERE id = $1::uuid`, [
        userId,
        self,
      ]);
    }

    await scratch.dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, owner_user_id, location_point)
       VALUES ($1::uuid, 'Location', 'A place', $2::uuid,
               CASE WHEN $3::float8 IS NULL THEN NULL
                    ELSE ST_SetSRID(ST_MakePoint($3::float8, $4::float8), 4326)::geography END)`,
      [
        location,
        args.locationOwner ?? userId,
        args.locationPoint?.lng ?? null,
        args.locationPoint?.lat ?? null,
      ],
    );
    await scratch.dataSource.query(
      `INSERT INTO ci.relationships (from_entity_id, to_entity_id, relationship_type, owner_user_id, properties, is_active)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::jsonb, $6)`,
      [
        self,
        location,
        args.role,
        userId,
        JSON.stringify(
          args.confirmedPoint == null
            ? {}
            : { coordinates: [args.confirmedPoint.lng, args.confirmedPoint.lat] },
        ),
        args.active ?? true,
      ],
    );
  }

  async function run(ids: string[]) {
    const asked: Array<{ lat: number; lng: number }> = [];
    const reverseGeocode = jest.fn(async (lat: number, lng: number) => {
      asked.push({ lat, lng });

      return {
        status: 'OK',
        placeName: 'Rua Inventada 1, Lisboa',
        cached: false,
        retryable: false,
        components: null,
      };
    });
    const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const stage = new PositionReverseStage(
      scratch.dataSource,
      { reverseGeocode } as never,
      logger as never,
      { sendMany: jest.fn() } as never,
    );
    const results = await stage.run({ userId } as never, ids);
    const outcomes = [
      ...new Set(ids.map((id) => `${results.get(id)?.outcome}:${results.get(id)?.reason ?? ''}`)),
    ];

    return { asked, outcomes };
  }

  it('never sends a stay 50 m from a home visit but still names one 500 m away', async () => {
    await visit({ point: LISBON_HOME, semanticType: 'home', placeId: 'ChIJ-fake-home' });
    const nearHome = await stayAt(north(LISBON_HOME, 50));
    const downTheRoad = await stayAt(north(LISBON_HOME, 500));

    const near = await run(nearHome);
    const away = await run(downTheRoad);

    expect(near).toEqual({ asked: [], outcomes: ['skipped:private_place'] });
    expect(away.outcomes).toEqual(['done:']);
    expect(away.asked).toHaveLength(1);
  });

  it('counts a deleted home visit, a work visit and a visit sharing a PlaceId with one', async () => {
    await visit({ point: LISBON_HOME, semanticType: 'HOME', deleted: true });
    // A work visit with no coordinate of its own; a later visit to the same
    // place, labelled unknown, has one. The PlaceId ends in a tab on one side.
    await visit({ point: null, semanticType: 'work', placeId: 'ChIJ-fake-work\t' });
    await visit({ point: LISBON_WORK, semanticType: 'unknown', placeId: 'ChIJ-fake-work' });

    expect((await run(await stayAt(north(LISBON_HOME, 30)))).outcomes).toEqual(['skipped:private_place']);
    expect((await run(await stayAt(north(LISBON_WORK, 120)))).outcomes).toEqual(['skipped:private_place']);
  });

  it('counts a visit the importer marked PrivatePlace while Google said unknown, and its place', async () => {
    // The importer's verdict from evidence the label does not carry (the phone's
    // frequent places, a coordinate match), trimmed like the label.
    await visit({ point: LISBON_HOME, semanticType: 'unknown', privatePlace: '\u00a0Home\t' });
    // A work verdict with no coordinate; another visit to its place has one.
    await visit({
      point: null,
      semanticType: 'unknown',
      privatePlace: 'work',
      placeId: 'ChIJ-fake-verdict-work',
    });
    await visit({ point: LISBON_WORK, semanticType: 'unknown', placeId: 'ChIJ-fake-verdict-work' });

    const home = await run(await stayAt(north(LISBON_HOME, 50)));
    const work = await run(await stayAt(north(LISBON_WORK, 120)));
    const away = await run(await stayAt(north(LISBON_HOME, 500)));

    expect(home).toEqual({ asked: [], outcomes: ['skipped:private_place'] });
    expect(work).toEqual({ asked: [], outcomes: ['skipped:private_place'] });
    expect(away.outcomes).toEqual(['done:']);
  });

  it('counts a known home by its Location and a known workplace by the point confirmed on it', async () => {
    await knownPlace({ role: 'LIVES_IN', locationPoint: LISBON_HOME });
    // A Location that is not the person's: only the confirmed point counts.
    const other = await user();
    await knownPlace({
      role: 'WORKS_AT',
      locationPoint: north(LISBON_WORK, 5000),
      locationOwner: other,
      confirmedPoint: LISBON_WORK,
    });

    const home = await run(await stayAt(north(LISBON_HOME, 50)));
    const work = await run(await stayAt(north(LISBON_WORK, 50)));
    const notTheirs = await run(await stayAt(north(LISBON_WORK, 5000)));

    expect(home).toEqual({ asked: [], outcomes: ['skipped:private_place'] });
    expect(work).toEqual({ asked: [], outcomes: ['skipped:private_place'] });
    expect(notTheirs.outcomes).toEqual(['done:']);
  });

  it("is not moved by somebody else's home, or by a role that was retired", async () => {
    const other = await user();
    await visit({ point: LISBON_HOME, semanticType: 'home', owner: other });
    await knownPlace({ role: 'LIVES_IN', locationPoint: LISBON_WORK, active: false });

    expect((await run(await stayAt(north(LISBON_HOME, 50)))).outcomes).toEqual(['done:']);
    expect((await run(await stayAt(north(LISBON_WORK, 50)))).outcomes).toEqual(['done:']);
  });
});
