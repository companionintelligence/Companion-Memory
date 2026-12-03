import { rename } from 'node:fs/promises';
import path from 'node:path';

import { acquireLocalUnit } from '../../sources/localAcquire';

/**
 * Acquire `sourcePath` and stop before the last rename, leaving the disk as a server stop there
 * would. With `splitMounts` the inbox and scratch behave as two filesystems, so the acquire copies
 * and deletes first.
 */
export async function acquireStoppedBeforeLastRename(
  sourcePath: string,
  scratchDir: string,
  { splitMounts = false }: { splitMounts?: boolean } = {},
): Promise<void> {
  const destPath = path.join(scratchDir, path.basename(sourcePath));

  await expect(
    acquireLocalUnit({
      sourcePath,
      scratchDir,
      sizeBytes: null,
      log: () => undefined,
      renameImpl: async (from, to) => {
        // Only the first move starts outside scratch.
        if (splitMounts && !String(from).startsWith(scratchDir)) {
          throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
        }

        if (to === destPath) {
          throw Object.assign(new Error('input/output error'), { code: 'EIO' });
        }

        return rename(from, to);
      },
    }),
  ).rejects.toMatchObject({ code: 'EIO' });
}
