import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The queued job a listener is running under, as the worker loop fetched it.
 *
 * Kept out of the request context on purpose: that shape is shared with the
 * tool ledger (`toolCoreContract.ts` holds the two identical). This is
 * bus bookkeeping, not a fact about who is asking.
 */
export interface JobDelivery {
  readonly jobId: string;
  readonly queue: string;
  /**
   * How many earlier deliveries of this job pg-boss has already started (its
   * `retry_count`). Zero on the first run. A listener holding leases of its own
   * reads it to know the previous holder may have been an earlier delivery of
   * this same job that died with its process.
   */
  readonly retryCount: number;
  /**
   * How many retries pg-boss allows this job (its `retry_limit`). A delivery that fails while `retryCount` is below
   * it runs again. Absent when the fetched job did not say.
   */
  readonly retryLimit?: number;
}

const storage = new AsyncLocalStorage<JobDelivery>();

/** Run `fn` as the listener of `delivery`. Called by the worker loop around each job. */
export function runInJobDelivery<T>(delivery: JobDelivery, fn: () => T): T {
  return storage.run(delivery, fn);
}

/** The job the current code runs under. Undefined outside a queued job. */
export function currentJobDelivery(): JobDelivery | undefined {
  return storage.getStore();
}
