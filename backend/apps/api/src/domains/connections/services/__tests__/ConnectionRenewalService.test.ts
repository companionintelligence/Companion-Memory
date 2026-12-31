import type { Connection } from '../../entities/ConnectionEntity';
import { SignInEndedError } from '../../utils/signInEnded';
import { ConnectionRenewalService } from '../ConnectionRenewalService';

/** One stored row behind a transaction that keeps nothing when its callback throws. */
function build(refreshAccessToken: jest.Mock) {
  let row: Record<string, unknown> | null = {
    id: 'conn-1',
    userId: 'user-1',
    providerId: 'google',
    provider: { id: 'google', endpoints: [], theme: {} },
    accessToken: 'old',
    refreshToken: 'refresh',
    needsReauth: false,
  };
  const tx = {
    query: jest.fn(async () => []),
    findOne: jest.fn(async () => (row ? { ...row } : null)),
    update: jest.fn(async (_entity: unknown, _where: unknown, change: object) => {
      row = { ...row, ...change };
    }),
  };
  const db = {
    transaction: jest.fn(async (work: (manager: typeof tx) => Promise<unknown>) => {
      const before = row;
      try {
        return await work(tx);
      } catch (error) {
        row = before;
        throw error;
      }
    }),
  };
  const logger = { setContext: jest.fn(), warn: jest.fn() };
  const service = new ConnectionRenewalService(
    db as never,
    { getClientByProviderId: () => ({ refreshAccessToken }) } as never,
    logger as never,
  );

  return {
    service,
    stale: { ...row } as unknown as Connection,
    stored: () => row,
    store: (change: object | null) => (row = change && { ...row, ...change }),
  };
}

const tokens = (overrides: object = {}) => ({
  accessToken: 'new',
  refreshToken: 'rotated',
  tokenExpiry: new Date(),
  ...overrides,
});

describe('ConnectionRenewalService', () => {
  it('stores the new tokens, and keeps the refresh token when the service sends none', async () => {
    const refresh = jest.fn().mockResolvedValueOnce(tokens());
    const { service, stale, stored } = build(refresh);

    await expect(service.renew(stale)).resolves.toMatchObject({
      accessToken: 'new',
      refreshToken: 'rotated',
    });

    refresh.mockResolvedValueOnce(tokens({ accessToken: 'newer', refreshToken: null }));
    await service.renew(stored() as unknown as Connection);

    expect(stored()).toMatchObject({ accessToken: 'newer', refreshToken: 'rotated' });
  });

  it('renews once for everyone who asks at the same time, and not again for one who comes late', async () => {
    const refresh = jest.fn(async () => tokens());
    const { service, stale } = build(refresh);

    await Promise.all([service.renew(stale), service.renew(stale)]);
    await expect(service.renew(stale)).resolves.toMatchObject({ accessToken: 'new' });

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('marks the connection when its sign-in has ended', async () => {
    const { service, stale, stored } = build(
      jest.fn().mockRejectedValue(new SignInEndedError('invalid_grant')),
    );

    await expect(service.renew(stale)).rejects.toBeInstanceOf(SignInEndedError);

    expect(stored()).toMatchObject({ needsReauth: true, accessToken: 'old', refreshToken: 'refresh' });
  });

  it.each([
    ['a network failure', jest.fn().mockRejectedValue(new Error('fetch failed'))],
    ['an answer without a token', jest.fn().mockResolvedValue(tokens({ accessToken: null }))],
  ])('changes nothing after %s', async (_what, refresh) => {
    const { service, stale, stored } = build(refresh);

    await expect(service.renew(stale)).rejects.toThrow();

    expect(stored()).toMatchObject({ needsReauth: false, accessToken: 'old', refreshToken: 'refresh' });
  });

  it.each([
    ['refused', () => Promise.reject(new SignInEndedError('invalid_grant'))],
    ['answered', () => Promise.resolve(tokens())],
  ])('leaves a sign-in made while the old token was being %s', async (_what, answer) => {
    const harness = build(
      jest.fn(() => {
        harness.store({ accessToken: 'signed-in', refreshToken: 'signed-in-refresh' });

        return answer();
      }),
    );

    await expect(harness.service.renew(harness.stale)).resolves.toMatchObject({ accessToken: 'signed-in' });

    expect(harness.stored()).toMatchObject({ needsReauth: false, refreshToken: 'signed-in-refresh' });
  });

  it('does not ask for a connection that is gone', async () => {
    const refresh = jest.fn();
    const { service, stale, store } = build(refresh);
    store(null);

    await expect(service.renew(stale)).rejects.toThrow('no longer exists');
    expect(refresh).not.toHaveBeenCalled();
  });
});
