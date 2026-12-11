export const DEFAULT_QUEUE = 'default';

/**
 * The shared dead-letter queue. Jobs that exhaust their retries are copied here
 * by pg-boss (payload + failure output preserved) so a failure stays
 * inspectable after the original row is archived.
 *
 * Nothing consumes this queue, which makes its rows a trap for anything that
 * counts by state: a dead-lettered job is inserted in state `created`, exactly
 * like work that is waiting to run. Every aggregate over "pending" work has to
 * exclude this queue by name or it reports dead jobs as a live backlog — on a
 * live appliance that was 1,191 of a reported 13,907 "pending" jobs, each of
 * them ALSO counted under "failed" on its original queue.
 */
export const DEAD_LETTER_QUEUE = 'dead-letter';

// ---------------------------------------------------------------------------
// Job priority tiers.
//
// pg-boss fetches `ORDER BY priority DESC, created_on, id`, so a HIGHER number
// is worked SOONER. Priority only reorders jobs that are already waiting on the
// SAME queue — it does not preempt a running job and it does not arbitrate
// between queues (that is what the per-queue semaphores do). Three named tiers
// instead of ad-hoc magic numbers, so a call site declares intent ("this is a
// backfill") rather than a number whose meaning has to be reverse-engineered
// from the other call sites.
// ---------------------------------------------------------------------------

/**
 * Priority every job carries unless a caller asks for something else. Mirrors
 * pg-boss's own column default, so stating it explicitly changes no behaviour —
 * it just makes the baseline the other tiers are relative to visible at the call
 * site.
 */
export const DEFAULT_JOB_PRIORITY = 0;

/**
 * Work a human is currently waiting on: a chat turn, an upload the UI is showing
 * a spinner for, a tool call inside a live conversation. Jumps ahead of ordinary
 * traffic already queued.
 */
export const INTERACTIVE_JOB_PRIORITY = 10;

/**
 * Bulk/catch-up work with no one waiting: backfills, re-index sweeps, importer
 * fan-out, cron-driven maintenance. Sinks BELOW ordinary traffic so a million-row
 * backfill queued at 09:00 cannot delay a user action queued at 09:01 — without
 * it, ordinary work sits behind the whole backlog in `created_on` order.
 */
export const BACKFILL_JOB_PRIORITY = -10;

// ---------------------------------------------------------------------------
// In-process job liveness.
// ---------------------------------------------------------------------------

/**
 * Seconds a job that runs inside this process may go without a heartbeat
 * before pg-boss fails it, which retries it under the queue's policy.
 *
 * Without it a job the api or worker was running when the process died (a
 * restart, an update, an OOM kill) stayed `active` until its queue's
 * `expireInSeconds` (twelve hours on most queues) and nothing ran it again
 * before then. The worker loop now refreshes every job it holds every
 * {@link IN_PROCESS_JOB_HEARTBEAT_REFRESH_SECONDS}, so only a process that is
 * gone (or an event loop blocked for this long) lets the beat lapse.
 *
 * Five minutes: far past any pause a live process takes between two beats,
 * and short enough that a job lost in a restart runs again within about six
 * (this window, plus pg-boss's supervise pass, plus the first retry delay).
 *
 * Stamped per job at send time, not on the queue row, for the reason
 * `EventSendOptions.heartbeatSeconds` gives: pg-boss keeps a queue setting
 * that a later `updateQueue` leaves out, so a release whose worker loop does
 * not beat would inherit it for every job.
 */
export const IN_PROCESS_JOB_HEARTBEAT_SECONDS = 5 * 60;

/** How often the worker loop refreshes the heartbeat of every job it holds. */
export const IN_PROCESS_JOB_HEARTBEAT_REFRESH_SECONDS = 60;

/**
 * The least time a job held in-process has been silent by the time pg-boss
 * redelivers it after a lost heartbeat. Its last beat came at most one refresh
 * before anything it did last. pg-boss waits the whole heartbeat window
 * after that beat, so whatever the lost delivery claimed is at least this old.
 * A redelivered listener that holds leases of its own (the pipeline ledger's
 * claim) may treat rows older than this as its own lost delivery's.
 */
export const REDELIVERED_JOB_MIN_SILENCE_SECONDS =
  IN_PROCESS_JOB_HEARTBEAT_SECONDS - IN_PROCESS_JOB_HEARTBEAT_REFRESH_SECONDS;
