import { statfs } from 'node:fs/promises';
import { resolve } from 'node:path';

import config from '@ci/configuration';

/** Space left for operating the appliance after cloud downloads and their pending imports. */
export const CLOUD_DOWNLOAD_DISK_RESERVE_BYTES = 32 * 1024 ** 3;

/**
 * The import volume and, on a VM, its backing host volume both limit downloads.
 * Use the same measurement in the admission check and the admin status view.
 * Never interpret an unreadable configured volume as unlimited capacity.
 */
export async function cloudDownloadFreeBytes(): Promise<number | null> {
  try {
    const volumes = [resolve(config.import.uploadsDir)];
    const host = config.import.hostDiskDir.trim();
    if (host) {
      volumes.push(host);
    }

    const stats = await Promise.all(volumes.map((path) => statfs(path)));
    const free = Math.min(...stats.map(({ bavail, bsize }) => Number(bavail) * Number(bsize)));

    return Number.isSafeInteger(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}
