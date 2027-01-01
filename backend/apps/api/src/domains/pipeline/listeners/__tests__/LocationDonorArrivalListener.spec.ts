import { LocationDonorArrivalListener } from '../LocationDonorArrivalListener';

function makeListener() {
  const arrivals = { reopenNear: jest.fn(async () => ({ reopened: 2, dispatched: 2 })) };
  const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const listener = new LocationDonorArrivalListener(arrivals as never, logger as never);

  return { listener, arrivals, logger };
}

const USER = '00000000-0000-4000-8000-0000000000aa';
const FROM = '2024-03-10T09:00:00.123456Z';
const TO = '2024-03-10T11:00:00.000000Z';

describe('LocationDonorArrivalListener', () => {
  it('re-opens for the owner and the span the import wrote', async () => {
    const { listener, arrivals } = makeListener();

    await listener.handleRequest({ userId: USER, from: FROM, to: TO, requestedBy: 'import-run:r1' });

    expect(arrivals.reopenNear).toHaveBeenCalledTimes(1);
    // Passed on as written: the microseconds survive to the query.
    expect(arrivals.reopenNear).toHaveBeenCalledWith(USER, FROM, TO);
  });

  it('takes a span of one instant, a run with a single fix', async () => {
    const { listener, arrivals } = makeListener();

    await listener.handleRequest({ userId: USER, from: FROM, to: FROM });

    expect(arrivals.reopenNear).toHaveBeenCalledWith(USER, FROM, FROM);
  });

  it.each([
    ['no user', { from: FROM, to: TO }],
    ['a user that is not a uuid', { userId: 'everyone', from: FROM, to: TO }],
    ['no span', { userId: USER }],
    ['half a span', { userId: USER, from: FROM }],
    ['an unparsable instant', { userId: USER, from: 'yesterday', to: TO }],
    ['a span that ends before it starts', { userId: USER, from: TO, to: FROM }],
  ])('refuses %s rather than guess', async (_label, payload) => {
    const { listener, arrivals, logger } = makeListener();

    await listener.handleRequest({ ...payload, requestedBy: 'import-run:r2' });

    expect(arrivals.reopenNear).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('throws a failure so pg-boss retries the job', async () => {
    const { listener, arrivals } = makeListener();

    arrivals.reopenNear.mockRejectedValueOnce(new Error('connection reset'));

    await expect(listener.handleRequest({ userId: USER, from: FROM, to: TO })).rejects.toThrow(
      'connection reset',
    );
  });
});
