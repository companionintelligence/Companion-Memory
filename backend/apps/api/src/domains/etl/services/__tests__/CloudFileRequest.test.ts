import type { Connection } from '@ci/domains/connections';

import { CloudDownloadDeferred } from '../CloudDownloadBudget';
import { CloudFileRequest } from '../CloudFileRequest';

function fixture() {
  const account = {
    id: 'conn',
    userId: 'a',
    externalId: 'original',
    providerId: 'drive',
    accessToken: 'first',
    refreshToken: 'existing',
    active: true,
    updatedAt: new Date(),
  } as Connection;
  const saved = { ...account };
  const builder = {
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getOne: jest.fn(async () => saved),
  };
  const renewal = {
    renew: jest.fn(async () => {
      saved.accessToken = 'second';

      return saved;
    }),
  };
  const service = new CloudFileRequest({ createQueryBuilder: () => builder } as never, renewal as never);
  const read = jest.fn(
    async (c: Connection) => new Response(null, { status: c.accessToken === 'first' ? 401 : 200 }),
  );

  return { account, renewal, read, service, builder, saved };
}

describe('CloudFileRequest', () => {
  it('coalesces refresh, retains the grant, and reuses newer credentials for subsequent reads', async () => {
    const { account, renewal, read, service, builder } = fixture();
    const one = () => service.fetch(account, read);
    const responses = await Promise.all([one(), one(), one()]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect((await one()).status).toBe(200);
    expect(renewal.renew).toHaveBeenCalledTimes(1);
    expect(builder.andWhere).toHaveBeenCalledWith(expect.stringContaining('revocation_pending_at IS NULL'));
  });
  it('refuses a missing, paused or replaced account without contacting the provider again', async () => {
    const { account, renewal, read, service, builder, saved } = fixture();
    builder.getOne.mockResolvedValueOnce(null as never);
    for (const externalId of ['original', 'changed']) {
      saved.externalId = externalId;
      await expect(service.fetch(account, read)).rejects.toThrow(CloudDownloadDeferred);
    }

    expect(renewal.renew).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('does not replay if the renewal failed', async () => {
    const { account, renewal, read, service } = fixture();
    renewal.renew.mockRejectedValueOnce(new Error('refused'));
    await expect(service.fetch(account, read)).rejects.toThrow(CloudDownloadDeferred);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('surfaces a second 401 and never loops on it', async () => {
    const { account, read, service } = fixture();
    read.mockImplementation(async () => new Response(null, { status: 401 }));
    expect((await service.fetch(account, read)).status).toBe(401);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it.each([
    [403, '1', 1],
    [429, '60', 1],
    [429, 'unknown', 1],
    [429, '1', 2],
  ] as const)('bounds repeats for %i and retry after %s', async (status, header, calls) => {
    const { account, renewal, read, service } = fixture();
    read.mockImplementation(async () => new Response(null, { status, headers: { 'Retry-After': header } }));
    expect((await service.fetch(account, read)).status).toBe(status);
    expect(read).toHaveBeenCalledTimes(calls);
    expect(renewal.renew).not.toHaveBeenCalled();
  });
});
