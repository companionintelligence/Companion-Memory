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
