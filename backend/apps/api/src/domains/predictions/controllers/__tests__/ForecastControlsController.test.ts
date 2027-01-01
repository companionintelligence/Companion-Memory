import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';

import type { RequestContext } from '@ci/common/context';
import { JwtAuthGuard } from '@ci/common/guards';

import { ForecastControlsController } from '../ForecastControlsController';

const owner = { userId: 'owner' } as RequestContext;

function setup(paused = false) {
  const access = { preferences: jest.fn().mockResolvedValue({ paused, calendar: false }), save: jest.fn() };
  const history = { getRecentDays: jest.fn().mockResolvedValue([]) };
  const database = {
    query: jest.fn().mockResolvedValue([{ forecast_feedback: {}, forecast_last_shared_at: null }]),
  };
  const features = { isFeatureEnabled: jest.fn().mockResolvedValue(true) };
  const controller = new ForecastControlsController(
    access as never,
    history as never,
    features as never,
    database as never,
  );

  return { controller, database, history, access };
}

describe('Forecast owner settings API', () => {
  it('requires a personal sign-in and binds changes to the authenticated owner', async () => {
    const { controller, access } = setup();
    expect(Reflect.getMetadata(GUARDS_METADATA, ForecastControlsController)).toEqual([JwtAuthGuard]);
    await controller.update(owner, { training: true });
    expect(access.save).toHaveBeenCalledWith('owner', { training: true });
    await expect(controller.read({} as RequestContext)).rejects.toThrow();
  });

  it('never reads activity for a paused owner', async () => {
    const { controller, history, database } = setup(true);
    await expect(controller.review(owner)).rejects.toBeInstanceOf(ForbiddenException);
    expect(history.getRecentDays).not.toHaveBeenCalled();
    expect(database.query).not.toHaveBeenCalled();
  });

  it('does not query calendar data by default or accept another owner’s receipt', async () => {
    const { controller, history, database } = setup();
    await expect(controller.rate(owner, { id: 'other', vote: 'useful' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(history.getRecentDays).toHaveBeenCalledWith({ userId: 'owner' }, 14);
    expect(database.query).toHaveBeenCalledTimes(1);
    expect(database.query).toHaveBeenCalledWith(expect.stringContaining('FROM ci.users'), ['owner']);
  });
});
