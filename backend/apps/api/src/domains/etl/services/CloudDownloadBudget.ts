import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { CLOUD_DOWNLOAD_DISK_RESERVE_BYTES, cloudDownloadFreeBytes } from '@ci/common/cloudDownloadReserve';
import { uploadsRoot } from '@ci/domains/import';

/** Stop this page before advancing its cursor or registering a partial source. */
export class CloudDownloadDeferred extends Error {}

// A missing file permission can be permanent for this file alone.
export class CloudFileRefused extends Error {}

export function deferOnProviderError(response: Response): void {
  if ([401, 403, 429].includes(response.status)) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 403 && !response.headers?.get('retry-after')) {
      throw new CloudFileRefused('Provider refused this file (HTTP 403)');
    }

    throw new CloudDownloadDeferred(`Cloud download deferred after provider HTTP ${response.status}`);
  }
}

export function downloadSize(size: number | null | undefined): number {
  // Unknown lengths get a bounded allowance, never an unlimited stream.
  if (size == null) {
    return 64 * 1024 ** 2;
  }

  if (!Number.isSafeInteger(size) || size < 0) {
    throw new CloudDownloadDeferred('Cloud download deferred because its size is invalid');
  }

  return size;
}

async function checkFree(bytes: number): Promise<void> {
  const free = await cloudDownloadFreeBytes();
  if (
    free == null ||
    !Number.isSafeInteger(free) ||
    !Number.isSafeInteger(bytes) ||
    free - bytes < CLOUD_DOWNLOAD_DISK_RESERVE_BYTES
  ) {
    throw new CloudDownloadDeferred('Cloud download deferred to preserve free disk space');
  }
}

export interface CloudReservation {
  /** Called before passing a chunk to disk. Shared by all workers writing this drop. */
  check(bytes: number): Promise<void>;
  discard(bytes: number): void;
  release(): Promise<void>;
}

/**
 * Serialize only admission, never network I/O. Hold the reservation until the
 * import takes ownership. Each incoming byte needs staging plus another copy
 * in the store. Already staged imports need only their future store copy.
 * Archive extraction has its own expanded-size check in the unpack stage.
 */
@Injectable()
export class CloudDownloadBudget {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  async reserve(
    dropId: string,
    userId: string,
    connectionId: string,
    bytes: number,
  ): Promise<CloudReservation> {
    const dir = uploadsRoot();
    try {
      await mkdir(dir, { recursive: true });
    } catch (error) {
      throw new CloudDownloadDeferred('Cloud download staging is unavailable', { cause: error });
    }

    const projected = downloadSize(bytes) * 2;
    const admit = async (remaining: number) => {
      try {
        await this.db.transaction('READ COMMITTED', async (tx) => {
          await tx.query("SELECT pg_advisory_xact_lock(hashtext('ci_etl.cloud_download_reservations'))");
          await tx.query(
            'DELETE FROM ci_etl.cloud_download_reservations WHERE expires_at <= clock_timestamp()',
          );
          const [state] = await tx.query(
            `SELECT EXISTS (
              SELECT 1 FROM ci.connections
              WHERE id = $1 AND user_id = $2 AND active AND NOT needs_reauth AND revocation_pending_at IS NULL
            ) AS enabled,
            (SELECT COALESCE(sum(projected_bytes), 0) FROM ci_etl.cloud_download_reservations WHERE (user_id,drop_id) <> ($2::uuid,$3::uuid))
              + (SELECT COALESCE(sum(s.size_bytes), 0) FROM ci_import.staged_sources s
                 JOIN ci_import.import_runs r ON r.id = s.run_id
                 WHERE s.status IN ('claimed', 'moved') AND r.status IN ('queued', 'running')) AS committed`,
            [connectionId, userId, dropId],
          );
          if (!state.enabled) {
            throw new CloudDownloadDeferred('Cloud download deferred because the connection is inactive');
          }

          await checkFree(Number(state.committed) + remaining);
          await tx.query(
            `INSERT INTO ci_etl.cloud_download_reservations (user_id, drop_id, projected_bytes, expires_at)
             VALUES ($1, $2, $3, clock_timestamp() + interval '5 minutes')
             ON CONFLICT (user_id, drop_id) DO UPDATE
             SET projected_bytes = excluded.projected_bytes, expires_at = excluded.expires_at`,
            // Other workers see the full projection until handoff, even when a
            // retry removes a partial file and has to write those bytes again.
            [userId, dropId, projected],
          );
        });
      } catch (error) {
        if (error instanceof CloudDownloadDeferred) {
          throw error;
        }

        throw new CloudDownloadDeferred('Cloud download deferred because storage could not be reserved', {
          cause: error,
        });
      }
    };

    await admit(projected);
    let checked = Date.now();
    let sinceCheck = 0;
    let credited = 0;

    let renewing: Promise<void> | undefined;

    return {
      async check(size) {
        sinceCheck += size;
        // Renew on demand. A suspended process must regain admission before
        // another write. Coalesce concurrent workers onto the same renewal.
        if (Date.now() - checked >= 30_000) {
          renewing ??= admit(projected - credited).then(() => {
            checked = Date.now();
            renewing = undefined;
          });
          await renewing;
        }

        if (sinceCheck >= 16 * 1024 ** 2) {
          sinceCheck = 0;
          await checkFree(projected - credited);
        }

        credited += size;
      },
      discard(size) {
        credited -= size;
      },
      release: async () => {
        // A failed cleanup must never unwind a registered import. Its lease expires.
        await this.db
          .query('DELETE FROM ci_etl.cloud_download_reservations WHERE user_id = $1 AND drop_id = $2', [
            userId,
            dropId,
          ])
          .catch(() => undefined);
      },
    };
  }
}

/** Stop admitting work on failure and wait for active writers before removing an incomplete drop. */
export async function downloadWorkers<T>(
  files: T[],
  concurrency: number,
  download: (file: T) => Promise<void>,
): Promise<void> {
  const queue = [...files];
  const worker = async () => {
    while (queue.length) {
      const file = queue.shift()!;
      try {
        await download(file);
      } catch (error) {
        queue.length = 0;
        throw error;
      }
    }
  };

  const results = await Promise.allSettled(
    Array.from({ length: Math.min(files.length, concurrency) }, worker),
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

/** Enforce the listing size while streaming. A larger body must never consume another worker's reservation. */
export async function streamDownload(
  response: Response,
  target: string,
  label: string,
  expected: number | null | undefined,
  lease: CloudReservation,
): Promise<{ byteSize: number; contentSha256: string }> {
  deferOnProviderError(response);
  if (response.status !== 200 || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(label + ' content download failed: ' + response.status + ' ' + response.statusText);
  }

  const limit = downloadSize(expected);
  const length = response.headers.get('content-encoding') ? null : response.headers.get('content-length');
  if (length != null && Number(length) > limit) {
    void response.body.cancel().catch(() => undefined);
    throw new CloudFileRefused('Cloud download exceeds its reserved size');
  }

  const hash = createHash('sha256');
  let byteSize = 0;
  let admitted = 0;
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          byteSize += chunk.length;
          if (byteSize > limit) {
            callback(new CloudFileRefused('Cloud download exceeds its reserved size'));

            return;
          }

          hash.update(chunk);
          void lease.check(chunk.length).then(() => {
            admitted += chunk.length;
            callback(null, chunk);
          }, callback);
        },
      }),
      createWriteStream(target),
    );

    const expectedBytes = expected ?? (length == null ? null : Number(length));
    if (expectedBytes != null && byteSize !== expectedBytes) {
      throw new Error(label + ' download ended at ' + byteSize + ' of ' + expectedBytes + ' bytes');
    }
  } catch (error) {
    lease.discard(admitted);
    await rm(target, { force: true }).catch(() => undefined);
    if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
      throw new CloudDownloadDeferred('Cloud download deferred because the disk is full');
    }

    throw error;
  }

  return { byteSize, contentSha256: hash.digest('hex') };
}
