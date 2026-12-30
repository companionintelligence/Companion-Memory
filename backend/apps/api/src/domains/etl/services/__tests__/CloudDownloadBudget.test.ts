import { tmpdir } from 'node:os';

import {
  CLOUD_DOWNLOAD_DISK_RESERVE_BYTES as reserve,
  cloudDownloadFreeBytes,
} from '@ci/common/cloudDownloadReserve';

import { CloudDownloadBudget, CloudDownloadDeferred, downloadWorkers } from '../CloudDownloadBudget';

jest.mock('@ci/common/cloudDownloadReserve', () => ({
  CLOUD_DOWNLOAD_DISK_RESERVE_BYTES: 32 * 1024 ** 3,
  cloudDownloadFreeBytes: jest.fn(),
}));
jest.mock('@ci/domains/import', () => ({ uploadsRoot: () => tmpdir() }));

const free = jest.mocked(cloudDownloadFreeBytes);

function build(enabled = true, committed = 5) {
  const query = jest.fn(async (sql: string) =>
    sql.includes('SELECT EXISTS') ? [{ enabled, committed }] : [],
  );
  const transaction = jest.fn(async (_level: string, fn: (tx: { query: typeof query }) => Promise<void>) =>
    fn({ query }),
  );

  return { budget: new CloudDownloadBudget({ query, transaction } as never), query };
}

describe('CloudDownloadBudget', () => {
  it('includes other downloads and pending storage copies in projected space', async () => {
    const { budget, query } = build();
    free.mockResolvedValue(reserve + 14);
    await expect(budget.reserve('drop', 'owner', 'conn', 5)).rejects.toThrow(CloudDownloadDeferred);
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO'), expect.anything());
    free.mockResolvedValue(reserve + 15);
    const lease = await budget.reserve('drop', 'owner', 'conn', 5);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO'), ['owner', 'drop', 10]);
    await lease.release();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE user_id = $1 AND drop_id = $2'), [
      'owner',
      'drop',
    ]);
  });

  it('fails closed when storage is unavailable or the connection is inactive', async () => {
    free.mockResolvedValue(null);
    await expect(build().budget.reserve('drop', 'owner', 'conn', 1)).rejects.toThrow('disk space');
    free.mockResolvedValue(reserve * 2);
    await expect(build(false).budget.reserve('drop', 'owner', 'conn', 1)).rejects.toThrow('inactive');
  });

  it('does not double-charge streamed bytes at renewal and restores the allowance after a retry', async () => {
    const clock = jest.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(0);
      free.mockResolvedValue(reserve + 10);
      const lease = await build(true, 0).budget.reserve('drop', 'owner', 'conn', 5);
      await lease.check(3);
      free.mockResolvedValue(reserve + 7);
      clock.mockReturnValue(31_000);
      await lease.check(1);
      lease.discard(4);
      clock.mockReturnValue(62_000);
      await expect(lease.check(1)).rejects.toThrow('disk space');
    } finally {
      clock.mockRestore();
    }
  });

  it('checks for other disk activity as bytes arrive', async () => {
    free.mockResolvedValueOnce(reserve * 2).mockResolvedValue(reserve);
    const lease = await build().budget.reserve('drop', 'owner', 'conn', 32 * 1024 ** 2);
    await expect(lease.check(16 * 1024 ** 2)).rejects.toThrow('disk space');
  });

  it('stops taking new files but drains active workers before propagating failure', async () => {
    const done: number[] = [];
    await expect(
      downloadWorkers([1, 2, 3], 2, async (id) => {
        if (id === 1) {
          throw new CloudDownloadDeferred('defer');
        }

        await new Promise((resolve) => setTimeout(resolve, 5));
        done.push(id);
      }),
    ).rejects.toThrow('defer');
    expect(done).toEqual([2]);
  });
});
