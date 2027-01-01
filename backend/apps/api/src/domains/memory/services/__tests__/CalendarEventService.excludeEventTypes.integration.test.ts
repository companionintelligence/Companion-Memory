import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import type { UserServiceContext } from '@ci/common/context';
import { UserEntity } from '@ci/domains/user';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { HAPPENED, insertEvent } from '../../../__tests__/support/eventLifecycleFixtures';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { BaseEntity } from '../../entities/BaseEntity';
import { EventBaseEntity } from '../../entities/EventBaseEntity';
import { EventEntity } from '../../entities/EventEntity';
import { PlaceEntity } from '../../entities/PlaceEntity';
import { CalendarEventService } from '../CalendarEventService';

/**
 * `excludeEventTypes` in Postgres: the located events Atlas loads once Google Timeline is in
 * Memory, with the visits, travel and journeys left out. The rows, their total and the map pins
 * read through one filter (`applyEventFilters`), so each is asked here.
 *
 * What a stubbed query builder cannot show is the NULL. `event_type` is nullable.
 * `NULL NOT IN ('visit')` is NULL, which a WHERE drops. An exclusion written as a bare NOT IN
 * would take every untyped event off the globe along with the visits. The untyped row below
 * must come back.
 *
 * Opt-in like its neighbours: set `MEMORY_TEST_DATABASE_URL` to a migrated database of your own,
 * or run `make test-db ARGS=CalendarEventService.excludeEventTypes`. Every fixture belongs to a
 * synthetic user and is deleted in `afterAll`.
 */
const DATABASE_ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(DATABASE_ENV);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[memory/CalendarEventService.excludeEventTypes.integration] SKIPPED: ${availability.reason}`);
}

jest.setTimeout(60_000);

const TIMELINE = ['visit', 'travel', 'journey'];
/** Made-up places in Lisbon. */
const ALFAMA = { lat: 38.7139, lng: -9.1335 };
const BELEM = { lat: 38.6916, lng: -9.2157 };

describeWithDb(`CalendarEventService excludeEventTypes (${availability.target})`, () => {
  let dataSource: DataSource;
  let schemaLock: SchemaLock | null = null;
  let service: CalendarEventService;
  let owner: UserServiceContext;

  const query = (sql: string, params?: unknown[]): Promise<unknown> => dataSource.query(sql, params);
  const ids: Record<string, string> = {};

  async function seed(
    name: string,
    eventType: string | null,
    point: { lat: number; lng: number } | null,
    at: string,
  ) {
    const id = uuidv7();

    ids[name] = id;
    await insertEvent(query, owner.userId, {
      id,
      title: name,
      at: Date.parse(at),
      lifecycle: HAPPENED,
      point,
    });
    await query('UPDATE ci.events SET event_type = $2 WHERE event_id = $1', [id, eventType]);
  }

  const named = (found: { id: string }[]) =>
    found.map(({ id }) => Object.keys(ids).find((name) => ids[name] === id) ?? id).sort();

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(DATABASE_ENV),
      entities: [EventEntity, BaseEntity, EventBaseEntity, PlaceEntity, UserEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await dataSource.initialize();
    schemaLock = await acquireSchemaWriteLock(dataSource, 'memory/CalendarEventService.excludeEventTypes');

    owner = { userId: await createSyntheticTestUser(query, 'ExcludeEventTypes') } as UserServiceContext;
    // Reads only: nothing here writes an event through the service.
    service = new CalendarEventService(
      dataSource.getRepository(EventEntity),
      dataSource.getRepository(EventBaseEntity),
      {} as never,
      dataSource,
      {} as never,
    );

    await seed('photo', 'photo', ALFAMA, '2026-06-02T10:00:00Z');
    await seed('untyped', null, BELEM, '2026-06-02T11:00:00Z');
    await seed('visit', 'visit', ALFAMA, '2026-06-02T12:00:00Z');
    await seed('travel', 'travel', BELEM, '2026-06-02T13:00:00Z');
    await seed('journey', 'journey', ALFAMA, '2026-06-02T14:00:00Z');
    await seed('unlocated', 'note', null, '2026-06-02T15:00:00Z');
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await query('DELETE FROM ci.graph_deltas WHERE owner_user_id = $1', [owner?.userId]);
      await query('DELETE FROM ci.events WHERE user_id = $1', [owner?.userId]);
      await query('DELETE FROM ci.entities WHERE owner_user_id = $1', [owner?.userId]);
      await query('DELETE FROM ci.users WHERE id = $1', [owner?.userId]);

      // Before `destroy()`: the lock is held on a connection from this pool.
      await schemaLock?.release();
      await dataSource.destroy();
    }
  });

  it('leaves the Timeline types out of the rows, their total and the map pins but keeps an untyped event', async () => {
    const options = { hasLocation: true, excludeEventTypes: TIMELINE };

    const rows = await service.getEntitiesForEvents(owner, { ...options, limit: 100 });
    const total = await service.countEntitiesForEvents(owner, options);
    const pins = await service.findMapPins(owner, { ...options, limit: 100 });

    expect(named(rows)).toEqual(['photo', 'untyped']);
    expect(total).toBe(2);
    expect(named(pins)).toEqual(['photo', 'untyped']);
  });

  it('changes nothing when the list is empty', async () => {
    const rows = await service.getEntitiesForEvents(owner, {
      hasLocation: true,
      excludeEventTypes: [],
      limit: 100,
    });

    expect(named(rows)).toEqual(['journey', 'photo', 'travel', 'untyped', 'visit']);
    expect(await service.countEntitiesForEvents(owner, { hasLocation: true })).toBe(5);
  });

  it('reads the visits alone through eventTypes, which the Timeline layer asks for', async () => {
    const pins = await service.findMapPins(owner, { eventTypes: ['visit'], limit: 100 });

    expect(named(pins)).toEqual(['visit']);
  });

  it('applies both lists together', async () => {
    const rows = await service.getEntitiesForEvents(owner, {
      eventTypes: ['visit', 'photo', 'note'],
      excludeEventTypes: TIMELINE,
      limit: 100,
    });

    expect(named(rows)).toEqual(['photo', 'unlocated']);
  });
});
