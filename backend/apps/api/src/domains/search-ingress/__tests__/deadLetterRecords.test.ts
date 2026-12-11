import { EventListenerRegistry } from '@ci/domains/events';

import { SEARCH_INDEX_QUEUE } from '../constants';
import { SEARCH_INDEX_JOB_RECORDS, searchIndexRecordIsLive } from '../deadLetterRecords';

// Side-effect imports: `@OnEvent` registers each handler when its class is
// declared, so importing every listener fills the registry with the events
// the search-index queue handles today.
import '../listeners/AnswerSearchIndexListener';
import '../listeners/BrowserActivitySearchIndexListener';
import '../listeners/CommunicationSearchIndexListener';
import '../listeners/ConceptSearchIndexListener';
import '../listeners/ContentSearchIndexListener';
import '../listeners/EventSearchIndexListener';
import '../listeners/FileChunkSearchIndexListener';
import '../listeners/FileSearchIndexListener';
import '../listeners/GraphNodeSearchIndexListener';
import '../listeners/ItemSearchIndexListener';
import '../listeners/MessageSearchIndexListener';
import '../listeners/NoteSearchIndexListener';
import '../listeners/PersonSearchIndexListener';
import '../listeners/PlaceSearchIndexListener';
import '../listeners/PositionSearchIndexListener';
import '../listeners/ProductSearchIndexListener';
import '../listeners/ReceiptSearchIndexListener';
import '../listeners/TaskSearchIndexListener';
import '../listeners/ThreadSearchIndexListener';

/** The events the search-index queue handles, read from the registry. */
function searchIndexEvents(): string[] {
  return EventListenerRegistry.getListeners()
    .filter(([, registration]) => registration.queue === SEARCH_INDEX_QUEUE)
    .map(([key]) => key.slice(0, -`:${SEARCH_INDEX_QUEUE}`.length))
    .sort();
}

const listed = SEARCH_INDEX_JOB_RECORDS.flatMap((record) => record.events);

describe('the records search-index dead letters name', () => {
  it('names the record for every event a search-index listener indexes', () => {
    // A listener added without a line here would have its dead letters left
    // alone by the automatic rerun, with nothing to say why. The removal
    // events are the ones deliberately left out: they never call the model and
    // their record is gone by design.
    const unlisted = searchIndexEvents().filter((event) => !listed.includes(event));

    // Fails listing the events that need a line.
    expect(unlisted.filter((event) => !event.endsWith('.deleted'))).toEqual([]);
    expect(unlisted.length).toBeGreaterThan(0);
  });

  it('lists only events the search-index queue handles, each once', () => {
    const handled = new Set(searchIndexEvents());

    expect(listed.filter((event) => !handled.has(event))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
  });

  it('builds one arm per record, keyed on the letter alias it is given', () => {
    const sql = searchIndexRecordIsLive('d');

    expect(sql.match(/ THEN EXISTS \(/g)).toHaveLength(SEARCH_INDEX_JOB_RECORDS.length);
    expect(sql).toContain("WHEN d.event_name IN ('person.created', 'person.updated')");
    expect(sql).toContain("(d.payload #>> '{node,entityId}')");
    expect(sql).toMatch(/ELSE false\s+END$/);
  });

  it('refuses an alias that is not a plain identifier', () => {
    expect(() => searchIndexRecordIsLive('d; DROP TABLE ci.users')).toThrow('Not a plain SQL identifier');
  });
});
