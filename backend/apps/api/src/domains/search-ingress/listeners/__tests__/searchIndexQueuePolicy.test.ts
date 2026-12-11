import { EventListenerRegistry, type QueueOptions } from '@ci/domains/events';

import { SEARCH_INDEX_QUEUE, SEARCH_INDEX_QUEUE_OPTIONS } from '../../constants';

// Side-effect imports: `@OnEvent` registers a listener and its queue options
// when the class is DECLARED, so importing every listener is what fills the
// registry. `EventListenerRegistry.register` throws at import time if two
// registrants of one queue disagree on an option, so this also proves they
// all share the one constant.
import '../AnswerSearchIndexListener';
import '../BrowserActivitySearchIndexListener';
import '../CommunicationSearchIndexListener';
import '../ConceptSearchIndexListener';
import '../ContentSearchIndexListener';
import '../EventSearchIndexListener';
import '../FileChunkSearchIndexListener';
import '../FileSearchIndexListener';
import '../GraphNodeSearchIndexListener';
import '../ItemSearchIndexListener';
import '../MessageSearchIndexListener';
import '../NoteSearchIndexListener';
import '../PersonSearchIndexListener';
import '../PlaceSearchIndexListener';
import '../PositionSearchIndexListener';
import '../ProductSearchIndexListener';
import '../ReceiptSearchIndexListener';
import '../TaskSearchIndexListener';
import '../ThreadSearchIndexListener';

/**
 * The waits pg-boss puts before each retry, in seconds, with its random part
 * at `share` (0 for the shortest, 1 for the longest). pg-boss 12's failJobs
 * SQL: `LEAST(retry_delay_max, GREATEST(retry_delay, 1) * (2 ^ LEAST(16,
 * retry_count + 1) / 2 + 2 ^ LEAST(16, retry_count + 1) / 2 * random()))`.
 */
function retryWaits(options: QueueOptions, share: 0 | 1): number[] {
  const { retryLimit = 0, retryDelay = 0, retryDelayMax = Infinity } = options;

  return Array.from({ length: retryLimit }, (_, retryCount) => {
    const step = 2 ** Math.min(16, retryCount + 1) / 2;

    return Math.min(retryDelayMax, Math.max(retryDelay, 1) * (step + step * share));
  });
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/**
 * The retry options pg-boss runs the queue with: the appliance-wide policy
 * (`QUEUE_RETRY_POLICY` in PGBossEventService, which the provisioning spec
 * pins), then whatever the queue's listeners declared over it.
 */
function effectiveOptions(): QueueOptions {
  return { retryLimit: 3, retryDelay: 10, ...EventListenerRegistry.getQueueOptions(SEARCH_INDEX_QUEUE) };
}

describe('search-index queue policy', () => {
  it('is declared by every search-index listener, all with the same options', () => {
    expect(EventListenerRegistry.getQueueOptions(SEARCH_INDEX_QUEUE)).toEqual(SEARCH_INDEX_QUEUE_OPTIONS);

    const classes = new Set(
      EventListenerRegistry.getListeners()
        .filter(([, registration]) => registration.queue === SEARCH_INDEX_QUEUE)
        .map(([, registration]) => registration.className),
    );

    expect(classes.size).toBe(19);
  });

  // A four-minute Ollama outage used to dead-letter the indexing queued in it:
  // three retries at 10 s doubling are spent in about two minutes.
  it('keeps retrying for an hour, which outlasts a model restart or a short outage', () => {
    expect(sum(retryWaits(effectiveOptions(), 0))).toBeGreaterThanOrEqual(60 * 60);
  });

  it('never waits more than ten minutes between tries, so the work resumes soon after the model does', () => {
    expect(Math.max(...retryWaits(effectiveOptions(), 1))).toBeLessThanOrEqual(10 * 60);
  });

  it('still gives up within two hours, so work that fails for good reaches the dead letters', () => {
    expect(sum(retryWaits(effectiveOptions(), 1))).toBeLessThanOrEqual(2 * 60 * 60);
  });
});
