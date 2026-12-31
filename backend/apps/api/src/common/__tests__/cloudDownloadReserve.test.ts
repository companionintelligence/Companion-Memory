import { statfs } from 'node:fs/promises';
import { resolve } from 'node:path';

import config from '@ci/configuration';

import { cloudDownloadFreeBytes } from '../cloudDownloadReserve';

jest.mock('node:fs/promises', () => ({ statfs: jest.fn() }));
jest.mock('@ci/configuration', () => ({ import: { uploadsDir: '/uploads', hostDiskDir: '/host' } }));

describe('cloud download capacity', () => {
  const measure = statfs as jest.Mock;
  beforeEach(() => {
    measure.mockReset();
    config.import.hostDiskDir = '/host';
  });

  it('uses the smaller amount available to non-root processes on host and VM', async () => {
    measure
      .mockResolvedValueOnce({ bavail: 8, bsize: 4096 })
      .mockResolvedValueOnce({ bavail: 10, bsize: 1024 });
    expect(await cloudDownloadFreeBytes()).toBe(10240);
    expect(measure.mock.calls).toEqual([[resolve('/uploads')], ['/host']]);
  });

  it('measures the uploads volume alone when no host mount is configured', async () => {
    config.import.hostDiskDir = '';
    measure.mockResolvedValueOnce({ bavail: 0, bsize: 4096 });
    expect(await cloudDownloadFreeBytes()).toBe(0);
    expect(measure.mock.calls).toEqual([[resolve('/uploads')]]);
  });

  it('reports unknown capacity when a configured volume is unavailable', async () => {
    measure.mockResolvedValueOnce({ bavail: 8, bsize: 4096 }).mockRejectedValueOnce(new Error('unmounted'));
    expect(await cloudDownloadFreeBytes()).toBeNull();
  });
});
