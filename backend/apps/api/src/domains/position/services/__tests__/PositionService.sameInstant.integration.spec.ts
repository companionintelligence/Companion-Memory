import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import type { LoggerService } from '@ci/common/logging';
import { POSITION_PAGE_SQL } from '@ci/domains/daily-metrics/places/placeSql';
import { DeviceEntity, type DeviceService } from '@ci/domains/devices';
import type { EventService } from '@ci/domains/events';
import { GraphNodeEntity } from '@ci/domains/memory';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { createPositionChunks } from '../../../__tests__/support/positionChunks';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { PositionEntity } from '../../entities/PositionEntity';
import type { CreatePositionDto } from '../../types';
import { PositionService } from '../PositionService';

/**
 * Two places recorded at one instant are two fixes, in Postgres.
 *
 * A saved-places export stamps every place with the time of the export, and a
 * photo album can carry one second for every picture. `create` kept one row
 * per instant and reported success, so all but one were lost.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated
 * database of your OWN, or run `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[position/PositionService.sameInstant.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const AT = '2026-10-21T09:00:00.000Z';

describeWithDb(`PositionService fixes that share an instant, in Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: PositionService;

  const ownerId = uuidv7();
  const owner = { userId: ownerId } as UserServiceContext;

  const place = (name: string, x: number, y: number, over: Partial<CreatePositionDto> = {}) =>
    ({
      time: AT,
      source: 'manual',
      name,
      location: { x, y },
      source_type: 'test-import',
      source_system: 'saved_places',
      source_id: `place:${name}`,
      ...over,
    }) as CreatePositionDto;
  const bare = (name: string, x: number, y: number) =>
    place(name, x, y, { source_type: undefined, source_system: undefined, source_id: undefined });

  // More decimals than TypeORM's GeoJSON read-back keeps (9).
  const library = () => place('Example Library', 10.123456789012, 50.987654321098);
  const cafe = () => place('Example Cafe', 10.2, 50.2);

  const names = async (): Promise<string[]> =>
    (await dataSource.query('SELECT name FROM ci.position WHERE user_id = $1 ORDER BY name', [ownerId])).map(
      (row: { name: string }) => row.name,
    );

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [PositionEntity, UserEntity, DeviceEntity, GraphNodeEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'position/PositionService.sameInstant');
    await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'PositionInstant', ownerId);
    await createPositionChunks(dataSource, ownerId, AT, AT);

    service = new PositionService(
      dataSource.getRepository(PositionEntity),
      { findByIds: jest.fn(async () => []) } as unknown as DeviceService,
      { send: jest.fn(async () => undefined) } as unknown as EventService,
      {
        setContext: jest.fn(),
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      } as unknown as LoggerService,
    );
  });

  afterEach(async () => {
    await dataSource.query('DELETE FROM ci.position WHERE user_id = $1', [ownerId]);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DELETE FROM ci.users WHERE id = $1', [ownerId]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('keeps two places sent together', async () => {
    const rows = await service.create(owner, [library(), cafe()], { emitCreated: false });

    expect(await names()).toEqual(['Example Cafe', 'Example Library']);
    expect(rows).toHaveLength(2);
  });

  it('keeps a second place sent later, and returns only that one', async () => {
    await service.create(owner, [library()]);
    const rows = await service.create(owner, [cafe()]);

    expect(await names()).toEqual(['Example Cafe', 'Example Library']);
    expect(rows.map((row) => row.name)).toEqual(['Example Cafe']);
  });

  it('keeps two places that carry no provenance', async () => {
    await service.create(owner, [bare('A', 10.1, 50.1), bare('B', 10.2, 50.2)]);

    expect(await names()).toEqual(['A', 'B']);
  });

  it('stores nothing new on a re-import, with or without provenance', async () => {
    const batch = [library(), cafe(), bare('C', 10.333333333333334, 50.3)];
    const first = await service.create(owner, batch);
    const again = await service.create(owner, batch);

    expect(await names()).toEqual(['C', 'Example Cafe', 'Example Library']);
    expect(again.map((row) => row.id).sort()).toEqual(first.map((row) => row.id).sort());
  });

  it('matches a fix stored before provenance was kept, to the last decimal', async () => {
    const { x, y } = library().location!;
    await service.create(owner, [bare('Example Library', x, y)]);
    await service.create(owner, [library(), cafe()]);

    expect(await names()).toEqual(['Example Cafe', 'Example Library']);
  });

  it('stores one row when two imports of the same places race', async () => {
    await Promise.all(
      Array.from({ length: 4 }, () => service.create(owner, [library(), cafe(), bare('C', 10.3, 50.3)])),
    );

    expect(await names()).toEqual(['C', 'Example Cafe', 'Example Library']);
  });

  it('pages the raw track through a shared instant without skipping a fix', async () => {
    await service.create(
      owner,
      Array.from({ length: 5 }, (_, i) => place(`P${i}`, 10 + i, 50)),
    );

    const seen: number[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const track = await service.findTrack(owner, { first: 2, maxPoints: 0, after });
      seen.push(...track.points.map((point) => point.longitude));
      if (!track.hasNextPage) {
        break;
      }

      after = track.endCursor!;
    }

    expect(seen.sort()).toEqual([10, 11, 12, 13, 14]);
  });

  it('pages the place clusters through a shared instant without skipping a fix', async () => {
    await service.create(
      owner,
      Array.from({ length: 5 }, (_, i) => place(`P${i}`, 10 + i, 50)),
    );

    const seen: number[] = [];
    let after = ['2026-10-21T08:00:00Z', 'ffffffff-ffff-ffff-ffff-ffffffffffff'];
    for (let page = 0; page < 4; page++) {
      const rows: Array<{ time: Date; id: string; lng: number }> = await dataSource.query(POSITION_PAGE_SQL, [
        ownerId,
        after[0],
        AT,
        100,
        2,
        after[1],
      ]);
      seen.push(...rows.map((row) => row.lng));
      if (rows.length < 2) {
        break;
      }

      const last = rows[rows.length - 1];
      after = [last.time.toISOString(), last.id];
    }

    expect(seen.sort()).toEqual([10, 11, 12, 13, 14]);
  });
});
