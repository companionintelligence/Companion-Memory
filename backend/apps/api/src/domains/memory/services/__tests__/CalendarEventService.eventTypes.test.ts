import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import type { ServiceContext } from '@ci/common/context';
import { EventService } from '@ci/domains/events';

import { EventBaseEntity } from '../../entities/EventBaseEntity';
import { EventEntity } from '../../entities/EventEntity';
import { CalendarEventService } from '../CalendarEventService';
import { GraphDeltaWriter } from '../GraphDeltaWriter';

import { noopGraphDeltaWriter } from './harness/noopGraphDeltaWriter';

/** Chainable query-builder mock that records every call and returns a
 * configurable `getRawMany` result. */
function makeQueryBuilder(rawMany: unknown[]) {
  const calls: Record<string, unknown[][]> = {};
  const record = (name: string) => {
    calls[name] ??= [];

    return (...args: unknown[]) => {
      calls[name].push(args);

      return qb;
    };
  };

  const qb = {
    select: record('select'),
    where: record('where'),
    andWhere: record('andWhere'),
    limit: record('limit'),
    orderBy: record('orderBy'),
    getRawMany: jest.fn(async () => rawMany),
    calls,
  };

  return qb;
}

describe('CalendarEventService — event-type ("how") filtering', () => {
  let service: CalendarEventService;
  let qb: ReturnType<typeof makeQueryBuilder>;

  const ctx = { userId: 'user-1' } as ServiceContext;

  function setup(rawMany: unknown[]) {
    qb = makeQueryBuilder(rawMany);
    const dataSource = {
      getRepository: jest.fn(() => ({ createQueryBuilder: jest.fn(() => qb) })),
    };

    return Test.createTestingModule({
      providers: [
        CalendarEventService,
        { provide: getRepositoryToken(EventEntity), useValue: {} },
        { provide: getRepositoryToken(EventBaseEntity), useValue: { find: jest.fn(async () => []) } },
        { provide: EventService, useValue: { send: jest.fn() } },
        { provide: DataSource, useValue: dataSource },
        { provide: GraphDeltaWriter, useValue: noopGraphDeltaWriter() },
      ],
    })
      .compile()
      .then((moduleRef) => {
        service = moduleRef.get(CalendarEventService);
      });
  }

  describe('getEntitiesForEvents', () => {
    it('narrows by event_type when eventTypes is provided', async () => {
      await setup([{ event_id: 'e1' }]);

      const result = await service.getEntitiesForEvents(ctx, {
        limit: 25,
        eventTypes: ['visited', 'messaged'],
      });

      const typeFilter = qb.calls.andWhere?.find(([clause]) =>
        String(clause).includes('event.event_type IN (:...eventTypes)'),
      );
      expect(typeFilter).toBeDefined();
      expect(typeFilter?.[1]).toEqual({ eventTypes: ['visited', 'messaged'] });
      expect(result).toEqual([{ id: 'e1', type: 'event' }]);
    });

    it('does not add an event_type filter when eventTypes is empty', async () => {
      await setup([]);

      await service.getEntitiesForEvents(ctx, { limit: 25, eventTypes: [] });

      const typeFilter = (qb.calls.andWhere ?? []).find(([clause]) =>
        String(clause).includes('event.event_type IN'),
      );
      expect(typeFilter).toBeUndefined();
    });

    it('does not add an event_type filter when eventTypes is omitted', async () => {
      await setup([]);

      await service.getEntitiesForEvents(ctx, { limit: 25 });

      const typeFilter = (qb.calls.andWhere ?? []).find(([clause]) =>
        String(clause).includes('event.event_type IN'),
      );
      expect(typeFilter).toBeUndefined();
    });
  });

  describe('getEntitiesForEvents with excludeEventTypes', () => {
    const exclusionOf = () =>
      (qb.calls.andWhere ?? []).find(([clause]) => String(clause).includes('excludeEventTypes'));

    it('leaves out the listed event types and keeps events that have no type', async () => {
      await setup([{ event_id: 'e1' }]);

      await service.getEntitiesForEvents(ctx, {
        limit: 25,
        excludeEventTypes: ['visit', 'travel', 'journey'],
      });

      const exclusion = exclusionOf();
      expect(exclusion?.[0]).toBe(
        '(event.event_type IS NULL OR event.event_type NOT IN (:...excludeEventTypes))',
      );
      expect(exclusion?.[1]).toEqual({ excludeEventTypes: ['visit', 'travel', 'journey'] });
    });

    it('adds no exclusion when the list is empty or omitted', async () => {
      await setup([]);
      await service.getEntitiesForEvents(ctx, { limit: 25, excludeEventTypes: [] });
      expect(exclusionOf()).toBeUndefined();

      await setup([]);
      await service.getEntitiesForEvents(ctx, { limit: 25 });
      expect(exclusionOf()).toBeUndefined();
    });

    it('binds the exclusion apart from eventTypes, so both apply', async () => {
      await setup([]);

      await service.getEntitiesForEvents(ctx, {
        limit: 25,
        eventTypes: ['visit', 'photo'],
        excludeEventTypes: ['visit'],
      });

      const clauses = (qb.calls.andWhere ?? []).map(([clause, params]) => [String(clause), params]);
      expect(clauses).toContainEqual([
        'event.event_type IN (:...eventTypes)',
        { eventTypes: ['visit', 'photo'] },
      ]);
      expect(clauses).toContainEqual([
        '(event.event_type IS NULL OR event.event_type NOT IN (:...excludeEventTypes))',
        { excludeEventTypes: ['visit'] },
      ]);
    });
  });

  describe('getDistinctEventTypes', () => {
    it('selects distinct, non-null event types for the user', async () => {
      await setup([{ event_type: 'called' }, { event_type: 'visited' }]);

      const result = await service.getDistinctEventTypes(ctx);

      expect(qb.calls.select?.[0]?.[0]).toBe('DISTINCT event.event_type');
      expect(qb.calls.where?.[0]?.[0]).toContain('event.user_id = :userId');
      expect(
        (qb.calls.andWhere ?? []).some(([clause]) => String(clause).includes('event.event_type IS NOT NULL')),
      ).toBe(true);
      expect(result).toEqual(['called', 'visited']);
    });
  });
});
