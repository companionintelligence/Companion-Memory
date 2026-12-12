import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import type { ActionService } from '@ci/domains/intelligence';
import { UserEntity } from '@ci/domains/user';

import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { PlaceEntity } from '../../../memory/entities/PlaceEntity';
import { GraphDeltaWriter } from '../../../memory/services/GraphDeltaWriter';
import { type KnownPlaceCandidate, KnownPlacesService } from '../../../memory/services/KnownPlacesService';
import { PlaceService } from '../../../memory/services/PlaceService';
import { HomeConfirmService } from '../HomeConfirmService';

/**
 * "Yes" to the home question on a frequent place whose spot another of the person's places
 * already holds, against the real `entities_location_snap_dedup_uniq` index (one Location per
 * account per 0.001-degree cell). The candidate is no place yet, so the answer makes a Location
 * at its centre. That INSERT cannot get past the place already in the cell. The answer used
 * to fail there with advice to save the frequent place under that place's name, which the
 * question, having no name box, cannot follow.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database of your OWN,
 * or run `make test-db ARGS=HomeConfirmService.heldSpot.integration`. Every fixture belongs to a
 * synthetic user and is deleted in `afterAll`.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[daily-metrics/HomeConfirmService.heldSpot.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

/** Both in the 0.001-degree cell around (35.010, -116.010), about 28 m apart. */
const SUMMIT = { lat: 35.0104, lng: -116.0104 };
const SPOT = { lat: 35.0102, lng: -116.0102 };
/** The next cell north, about 110 m from the spot: close enough to be the same place after a merge. */
const NEXT_DOOR = { lat: 35.0112, lng: -116.0102 };
/** Another cell, well away from the spot. */
const FLAT = { lat: 34.0522, lng: -118.2437 };

/** Three Monday nights in three different weeks, 23:00 UTC: enough for GPS alone to tag Home. */
const NIGHTS = ['2026-11-02T23:00:00Z', '2026-11-09T23:00:00Z', '2026-11-16T23:00:00Z'];

function logger(): LoggerService {
  return {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as LoggerService;
}

/** A frequent place on SPOT that is no place yet, as buildKnownPlaces gives a GPS-only cluster. */
function spotCandidate(): KnownPlaceCandidate {
  return {
    locationId: null,
    label: 'Unknown place',
    kind: 'home',
    lat: SPOT.lat,
    lng: SPOT.lng,
    eventCount: 0,
    sampleEvents: [],
    confidence: 0.7,
    presenceDays: 3,
    presenceNights: 3,
  };
}

describeWithDb(`Home question "Yes" on a spot another place holds (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | undefined;
  let knownPlaces: KnownPlacesService;
  let homeConfirm: HomeConfirmService;

  const users: string[] = [];

  /** A user with a self node, on UTC. */
  async function newUser(): Promise<UserServiceContext> {
    const userId = uuidv7();
    const selfId = uuidv7();
    users.push(userId);

    await dataSource.query(`INSERT INTO ci.users (id, name, email, timezone) VALUES ($1, $2, $3, 'UTC')`, [
      userId,
      'Home question fixture',
      `home-held-spot.${userId}@example.invalid`,
    ]);
    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, name, properties, owner_user_id)
       VALUES ($1, 'Person', 'Self', '{"is_self": true}'::jsonb, $2)`,
      [selfId, userId],
    );
    await dataSource.query(`UPDATE ci.users SET entity_id = $2 WHERE id = $1`, [userId, selfId]);

    return { userId };
  }

  async function place(
    owner: UserServiceContext,
    name: string,
    at: { lat: number; lng: number },
    extra: { isActive?: boolean; mergedInto?: string } = {},
  ): Promise<string> {
    const id = uuidv7();
    await dataSource.query(
      `INSERT INTO ci.entities
         (entity_id, entity_type, name, properties, owner_user_id, location_point, is_active, merged_into_entity_id)
       VALUES ($1, 'Location', $2, '{}'::jsonb, $3, ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, $6, $7)`,
      [id, name, owner.userId, at.lng, at.lat, extra.isActive ?? true, extra.mergedInto ?? null],
    );

    return id;
  }

  async function livesIn(owner: UserServiceContext, locationId: string): Promise<void> {
    await dataSource.query(
      `INSERT INTO ci.relationships
         (from_entity_id, to_entity_id, relationship_type, strength, properties, owner_user_id,
          from_entity_type, to_entity_type)
       SELECT u.entity_id, $2, 'LIVES_IN', 0.9, '{"kind": "home", "label": "Home"}'::jsonb, u.id, 'User', 'Location'
         FROM ci.users u
        WHERE u.id = $1`,
      [owner.userId, locationId],
    );
  }

  /** A relationship from the user's self node to `locationId`, as its writer leaves it. */
  async function fromSelf(
    owner: UserServiceContext,
    locationId: string,
    type: string,
    properties: Record<string, unknown>,
  ): Promise<void> {
    await dataSource.query(
      `INSERT INTO ci.relationships
         (from_entity_id, to_entity_id, relationship_type, strength, properties, owner_user_id,
          from_entity_type, to_entity_type)
       SELECT u.entity_id, $2, $3, 0.5, $4::jsonb, u.id, 'User', 'Location'
         FROM ci.users u
        WHERE u.id = $1`,
      [owner.userId, locationId, type, JSON.stringify(properties)],
    );
  }

  /** The Locations each active LIVES_IN of the user ends at. */
  async function homes(owner: UserServiceContext): Promise<string[]> {
    const rows: Array<{ to_entity_id: string }> = await dataSource.query(
      `SELECT r.to_entity_id
         FROM ci.relationships r
         JOIN ci.users u ON u.entity_id = r.from_entity_id
        WHERE u.id = $1 AND r.relationship_type = 'LIVES_IN' AND r.is_active
        ORDER BY r.created_at`,
      [owner.userId],
    );

    return rows.map((row) => row.to_entity_id);
  }

  async function locationIds(owner: UserServiceContext): Promise<string[]> {
    const rows: Array<{ entity_id: string }> = await dataSource.query(
      `SELECT entity_id FROM ci.entities WHERE owner_user_id = $1 AND entity_type = 'Location' ORDER BY entity_id`,
      [owner.userId],
    );

    return rows.map((row) => row.entity_id);
  }

  /** Everything about a Location row a write could change. */
  async function snapshot(locationId: string): Promise<unknown> {
    const rows: unknown[] = await dataSource.query(
      `SELECT name, properties, is_active, merged_into_entity_id, updated_at,
              ST_AsText(location_point::geometry) AS point
         FROM ci.entities
        WHERE entity_id = $1`,
      [locationId],
    );

    return rows[0];
  }

  /** Relationships of any account that end at `locationId`. */
  async function linksTo(locationId: string): Promise<number> {
    const rows: Array<{ count: number }> = await dataSource.query(
      `SELECT count(*)::int AS count FROM ci.relationships WHERE to_entity_id = $1`,
      [locationId],
    );

    return rows[0].count;
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [PlaceEntity, UserEntity],
      synchronize: false,
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(
      dataSource,
      'daily-metrics/HomeConfirmService.heldSpot.integration',
    );

    const log = logger();
    const placeService = new PlaceService(
      dataSource.getRepository(PlaceEntity),
      { send: async () => [] } as never,
      new GraphDeltaWriter(dataSource, log),
    );
    knownPlaces = new KnownPlacesService(dataSource, log, placeService);
    homeConfirm = new HomeConfirmService(
      dataSource,
      knownPlaces,
      { create: jest.fn() } as unknown as ActionService,
      log,
    );
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.position WHERE user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.relationships WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.graph_deltas WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('UPDATE ci.users SET entity_id = NULL WHERE id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [users]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('makes the place already on the spot Home when the GPS-only home is confirmed', async () => {
    const owner = await newUser();
    const summit = await place(owner, 'Summit', SUMMIT);
    for (const night of NIGHTS) {
      await dataSource.query(
        `INSERT INTO ci.position (time, user_id, location, accuracy_meters, source, source_system)
         VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, 10, 'gps', 'home_held_spot_spec')`,
        [night, owner.userId, SPOT.lng, SPOT.lat],
      );
    }

    // The question's own candidate: a GPS-only cluster on Summit's cell, tagged Home.
    const { candidates } = await homeConfirm.snapshot(owner);
    expect(homeConfirm.topHomeCandidate(candidates)).toMatchObject({
      locationId: null,
      label: 'Unknown place',
    });

    await expect(homeConfirm.confirmFromResponse(owner, 'yes')).resolves.toBe(true);

    expect(await homes(owner)).toEqual([summit]);
    expect(await locationIds(owner)).toEqual([summit]);
    expect(await knownPlaces.getKnownPlaces(owner, 'home')).toEqual([
      expect.objectContaining({ kind: 'home', label: 'Summit', locationId: summit }),
    ]);
  });

  it('lists the place once, as Home, when GPS visits had already made it a known place', async () => {
    const owner = await newUser();
    const summit = await place(owner, 'Summit', SUMMIT);
    // What the position.visited projection writes once fixes snap to Summit.
    const visit = { derived_from: 'position.location_entity_id', rule: 'position.visited' };
    await fromSelf(owner, summit, 'VISITED', visit);
    expect(await knownPlaces.getKnownPlaces(owner)).toEqual([
      expect.objectContaining({ kind: 'other', label: 'Summit', locationId: summit }),
    ]);

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    expect(await homes(owner)).toEqual([summit]);
    expect(await knownPlaces.getKnownPlaces(owner)).toEqual([
      expect.objectContaining({ kind: 'home', label: 'Summit', locationId: summit }),
    ]);
  });

  it('leaves one Home when two answers land at once', async () => {
    const owner = await newUser();
    const summit = await place(owner, 'Summit', SUMMIT);

    await expect(
      Promise.all([
        homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()]),
        homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()]),
      ]),
    ).resolves.toEqual([true, true]);

    expect(await homes(owner)).toEqual([summit]);
    expect(await locationIds(owner)).toEqual([summit]);
  });

  it('makes an archived place on the spot Home and leaves it archived', async () => {
    const owner = await newUser();
    const gone = await place(owner, 'Old flat', SUMMIT, { isActive: false });

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    expect(await homes(owner)).toEqual([gone]);
    expect(await locationIds(owner)).toEqual([gone]);
    expect(await snapshot(gone)).toMatchObject({ is_active: false });
  });

  it('makes the place a merged-away place on the spot was merged into Home when it is close by', async () => {
    const owner = await newUser();
    const cabin = await place(owner, 'Cabin', NEXT_DOOR);
    const old = await place(owner, 'Cabin (old)', SUMMIT, { isActive: false, mergedInto: cabin });

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    expect(await homes(owner)).toEqual([cabin]);
    expect(await linksTo(old)).toBe(0);
  });

  it('makes Home at the spot when a merged-away place there was merged into a place far away', async () => {
    const owner = await newUser();
    const cafe = await place(owner, 'Cafe', FLAT);
    const old = await place(owner, 'Cafe (old)', SUMMIT, { isActive: false, mergedInto: cafe });
    const cafeBefore = await snapshot(cafe);

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    // Time at home is counted around Home's own point, so Home is the spot, not the cafe in another city.
    // The merged-away place lets go of its pin, as a merge does for the place that takes it.
    const [home] = await homes(owner);
    expect([cafe, old]).not.toContain(home);
    expect(await snapshot(home)).toMatchObject({
      name: 'Unknown place',
      point: `POINT(${SPOT.lng} ${SPOT.lat})`,
    });
    expect(await snapshot(old)).toMatchObject({ merged_into_entity_id: cafe, is_active: false, point: null });
    expect(await snapshot(cafe)).toEqual(cafeBefore);
    expect(await linksTo(cafe)).toBe(0);
    expect(await linksTo(old)).toBe(0);
  });

  it("neither uses nor changes another account's place on the spot", async () => {
    const neighbour = await newUser();
    const theirs = await place(neighbour, "Neighbour's flat", SUMMIT);
    const before = await snapshot(theirs);
    const owner = await newUser();

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    // The index is per account, so the spot is free for this one and Home is a place of its own.
    const [home] = await homes(owner);
    expect(await locationIds(owner)).toEqual([home]);
    expect(home).not.toBe(theirs);
    expect(await knownPlaces.getKnownPlaces(owner, 'home')).toEqual([
      expect.objectContaining({ label: 'Unknown place', locationId: home }),
    ]);
    expect(await snapshot(theirs)).toEqual(before);
    expect(await linksTo(theirs)).toBe(0);
  });

  it("does not follow a place on the spot into another account's place it points at", async () => {
    const stranger = await newUser();
    const theirs = await place(stranger, 'Their cafe', FLAT);
    const before = await snapshot(theirs);
    const owner = await newUser();
    // Not something a merge writes (it refuses another account's place), but a row can still say it.
    const mine = await place(owner, 'My cafe', SUMMIT, { isActive: false, mergedInto: theirs });

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    // The row is merged away and Places doesn't list it, so it is no Home either. It frees the spot.
    const [home] = await homes(owner);
    expect([mine, theirs]).not.toContain(home);
    const known = await knownPlaces.getKnownPlaces(owner, 'home');
    expect(known).toEqual([expect.objectContaining({ label: 'Unknown place', locationId: home })]);
    expect(JSON.stringify(known)).not.toContain('Their cafe');
    expect(await snapshot(mine)).toMatchObject({ merged_into_entity_id: theirs, point: null });
    expect(await snapshot(theirs)).toEqual(before);
    expect(await linksTo(theirs)).toBe(0);
    expect(await linksTo(mine)).toBe(0);
  });

  it('keeps one Home when the place on the spot is Home already', async () => {
    const owner = await newUser();
    const summit = await place(owner, 'Summit', SUMMIT);
    await livesIn(owner, summit);

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    expect(await homes(owner)).toEqual([summit]);
    expect(await locationIds(owner)).toEqual([summit]);
  });

  it('keeps the one Home there is when another place is Home', async () => {
    const owner = await newUser();
    const flat = await place(owner, 'Flat', FLAT);
    const summit = await place(owner, 'Summit', SUMMIT);
    await livesIn(owner, flat);

    await expect(homeConfirm.confirmFromResponse(owner, 'yes', [spotCandidate()])).resolves.toBe(true);

    // As before: re-confirming Home re-points the Home there is instead of adding a second one.
    expect(await homes(owner)).toEqual([flat]);
    expect(await linksTo(summit)).toBe(0);
    expect((await locationIds(owner)).sort()).toEqual([flat, summit].sort());
  });
});
