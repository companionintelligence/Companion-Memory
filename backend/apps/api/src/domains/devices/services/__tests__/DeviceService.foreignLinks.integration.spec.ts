import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { SYSTEM_USER, type UserServiceContext } from '@ci/common/context';
import type { EventService } from '@ci/domains/events';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { DeviceEntity } from '../../entities/DeviceEntity';
import { DeviceService } from '../DeviceService';

/**
 * A device's `device_entity_id` names one of the owner's own entities, in Postgres.
 *
 * The column has no key, and the deterministic edges draw an OWNS edge from the
 * owner's person to whatever it names, so it has to name one of the owner's own
 * entities on create and on update.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated
 * database of your OWN, or run `make test-db`, which provides one.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[devices/DeviceService.foreignLinks.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

const refused = (id: string) =>
  `device_entity_id ${id} is not a row of ci.entities in this account, so the device was refused.`;

describeWithDb(`DeviceService links to entities, in Postgres (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: DeviceService;

  const ownerId = uuidv7();
  const otherId = uuidv7();
  const owner = { userId: ownerId } as UserServiceContext;

  const myDeviceEntity = uuidv7();
  const theirPerson = uuidv7();

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [DeviceEntity, UserEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'devices/DeviceService.foreignLinks');

    for (const userId of [ownerId, otherId]) {
      await createSyntheticTestUser((sql, params) => dataSource.query(sql, params), 'DeviceLinks', userId);
    }

    await dataSource.query(
      `INSERT INTO ci.entities (entity_id, entity_type, owner_user_id, name)
       VALUES ($1, 'Device', $2, 'My phone'), ($3, 'Person', $4, 'Them')`,
      [myDeviceEntity, ownerId, theirPerson, otherId],
    );

    service = new DeviceService(dataSource.getRepository(DeviceEntity), {
      send: jest.fn(async () => undefined),
    } as unknown as EventService);
  });

  afterEach(async () => {
    await dataSource.query('DELETE FROM ci.devices WHERE user_id = $1', [ownerId]);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      const users = [ownerId, otherId];

      await dataSource.query('DELETE FROM ci.devices WHERE user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.entities WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await dataSource.query('DELETE FROM ci.users WHERE id = ANY($1::uuid[])', [users]);
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  const stored = async (): Promise<Array<{ device_entity_id: string | null }>> =>
    dataSource.query('SELECT device_entity_id FROM ci.devices WHERE user_id = $1', [ownerId]);

  it("takes a device that names one of the owner's entities", async () => {
    const device = await service.create(owner, {
      device_type: 'smartphone',
      device_entity_id: myDeviceEntity,
    });

    expect(device).toEqual(expect.objectContaining({ device_entity_id: myDeviceEntity }));
  });

  it("refuses a device that names another account's person, and stores nothing", async () => {
    await expect(
      service.create(owner, [
        { device_type: 'smartphone', device_entity_id: myDeviceEntity },
        { device_type: 'tablet', device_entity_id: theirPerson },
      ]),
    ).rejects.toThrow(refused(theirPerson));
    expect(await stored()).toEqual([]);
  });

  it("gives an id that names nothing the answer another account's person gets", async () => {
    const nothing = uuidv7();

    await expect(
      service.create(owner, { device_type: 'smartphone', device_entity_id: nothing }),
    ).rejects.toThrow(refused(nothing));
    expect(await stored()).toEqual([]);
  });

  it("refuses an update that points the device at another account's person, whoever asks", async () => {
    const device = await service.create(owner, {
      device_type: 'smartphone',
      device_entity_id: myDeviceEntity,
    });
    const deviceId = (device as { device_id: string }).device_id;

    await expect(service.update(owner, deviceId, { device_entity_id: theirPerson })).rejects.toThrow(
      refused(theirPerson),
    );
    await expect(
      service.update({ userId: SYSTEM_USER }, deviceId, { device_entity_id: theirPerson }),
    ).rejects.toThrow(refused(theirPerson));
    expect(await stored()).toEqual([{ device_entity_id: myDeviceEntity }]);

    await expect(
      service.update(owner, deviceId, { device_name: 'Renamed', device_entity_id: myDeviceEntity }),
    ).resolves.toEqual(expect.objectContaining({ device_name: 'Renamed' }));
  });
});
