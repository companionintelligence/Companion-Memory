import type { RequestContext } from '@ci/common/context';
import { privateLabelSql, reverseBackfillSql, sharesPrivatePlaceSql } from '@ci/domains/geocode';

import { MaintenanceController } from '../controllers/MaintenanceController';

/**
 * POST /maintenance/reverse-geocode-locations counts candidates before it
 * enqueues a batch. The count must be the listener's own auto-selection:
 * a row the listener refuses (an estimate, home or work, a visit sharing their
 * PlaceId, any event with a PlaceId) would keep the count above zero and
 * enqueue an empty batch on every call.
 */

const USER = '00000000-0000-0000-0000-0000000000aa';

interface CountBuilder {
  where(clause: string): CountBuilder;
  andWhere(clause: string): CountBuilder;
  getCount(): Promise<number>;
}

function controllerWith(count: number) {
  const clauses: string[] = [];
  const builder: CountBuilder = {
    where: jest.fn((clause: string): CountBuilder => {
      clauses.push(clause);

      return builder;
    }),
    andWhere: jest.fn((clause: string): CountBuilder => {
      clauses.push(clause);

      return builder;
    }),
    getCount: jest.fn(async () => count),
  };
  const dataSource = { getRepository: () => ({ createQueryBuilder: () => builder }) };
  const send = jest.fn(async () => ['job-1']);
  // Only the count and the enqueue are reached on this route; every other
  // collaborator stays an empty stand-in.
  const args = Array.from({ length: MaintenanceController.length }, () => ({}));
  const controller = new MaintenanceController(
    ...(args as ConstructorParameters<typeof MaintenanceController>),
  );
  Object.assign(controller, { dataSource, signallingEventService: { send } });

  return { controller, clauses, send };
}

describe('POST /maintenance/reverse-geocode-locations', () => {
  it("counts with exactly the listener's auto-selection predicates", async () => {
    const { controller, clauses } = controllerWith(0);

    await controller.reverseGeocodeLocations({ userId: USER } as RequestContext, {});

    const { always, autoSelection } = reverseBackfillSql('event');
    expect(clauses).toEqual(['event.user_id = :userId', ...always, ...autoSelection]);
    // Home and work by either key (`SemanticType` or the importer's `PrivatePlace`) and their places.
    expect(clauses).toContain(`NOT ${privateLabelSql('event.metadata')}`);
    expect(clauses).toContain(`NOT ${sharesPrivatePlaceSql('event')}`);
  });

  it('enqueues nothing when the listener would name nothing', async () => {
    const { controller, send } = controllerWith(0);

    const response = await controller.reverseGeocodeLocations({ userId: USER } as RequestContext, {});

    expect(response).toEqual({ jobId: null, estimatedEventCount: 0, status: 'noop' });
    expect(send).not.toHaveBeenCalled();
  });

  it('enqueues one reverse batch when there is something to name', async () => {
    const { controller, send } = controllerWith(3);

    const response = await controller.reverseGeocodeLocations({ userId: USER } as RequestContext, {});

    expect(response).toMatchObject({ jobId: 'job-1', estimatedEventCount: 3, status: 'enqueued' });
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: USER, direction: 'reverse' }),
      { queue: 'geocode' },
    );
  });
});
