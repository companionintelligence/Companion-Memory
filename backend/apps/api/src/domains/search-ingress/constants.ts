import type { QueueOptions } from '@ci/domains/events';

/** The queue every search-index listener consumes. */
export const SEARCH_INDEX_QUEUE = 'search-index';

/**
 * Retries spread over about an hour, so indexing outlasts a short model outage.
 *
 * Indexing a record embeds its text. The embedding model is the one thing
 * here that goes away for minutes at a time: Ollama restarting, a model
 * reloading, the machine waking from sleep. Every queue gets 3 retries from
 * 10 s, doubling (waits of 10 to 20 s, 20 to 40 s and 40 to 80 s), so a
 * four-minute outage spent them all and dead-lettered the work. Nothing
 * replays a dead letter by itself.
 *
 * Ten retries from 30 s, doubling and capped at 10 minutes, wait about
 * 30 s, 1, 2, 4 and 8 minutes, then 10 minutes five times: a job keeps trying
 * for between 65 and 75 minutes before it gives up. pg-boss adds up to the
 * same again at random to each wait before the cap, which also spreads a burst
 * of failures out instead of retrying them together. A job that fails for
 * good costs eleven fast failures over that hour instead of four in about two minutes.
 */
export const SEARCH_INDEX_QUEUE_OPTIONS: QueueOptions = {
  retryLimit: 10,
  retryDelay: 30,
  retryDelayMax: 10 * 60,
};
