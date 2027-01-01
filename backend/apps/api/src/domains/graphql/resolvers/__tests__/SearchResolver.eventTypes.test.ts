import type { RequestContext } from '@ci/common/context';

import { GlobalUID } from '../../types/GlobalUID';
import type { SearchInput } from '../../types/SearchInput';
import { SearchResolver } from '../SearchResolver';

/**
 * Exercises the "how things happened" (event-type) narrowing across all three
 * search paths: the timed/recent path pushes the filter into the SQL query,
 * while the query and tags paths post-filter the resolved results. In every
 * case the filter only narrows events — other entity types pass through.
 */
describe('SearchResolver — event-type ("how") filter', () => {
  const context = { userId: 'user-1' } as RequestContext;

  function makeResolver(overrides: {
    searchResults?: { id: string; type: string }[];
    tagResults?: { id: string; type: string }[];
    resolved?: Map<string, unknown>;
  }) {
    const eventService = {
      getEntitiesForEvents: jest.fn().mockResolvedValue([]),
      // Real COUNT(*) counterpart (see SearchResolver.countTimedEntities) — this
      // suite asserts on the fetch call's args, not on totalCount, so 0 suffices.
      countEntitiesForEvents: jest.fn().mockResolvedValue(0),
    };
    const browserActivityService = {
      getEntitiesForBrowserActivities: jest.fn().mockResolvedValue([]),
      countEntitiesForBrowserActivities: jest.fn().mockResolvedValue(0),
    };
    const communicationService = {
      getEntitiesForCommunications: jest.fn().mockResolvedValue([]),
      countEntitiesForCommunications: jest.fn().mockResolvedValue(0),
    };
    const searchService = {
      search: jest.fn().mockResolvedValue(overrides.searchResults ?? []),
    };
    const tagService = {
      getEntitiesForTags: jest.fn().mockResolvedValue(overrides.tagResults ?? []),
      searchByLabel: jest.fn().mockResolvedValue([]),
    };
    const entityResolutionService = {
      resolve: jest.fn().mockResolvedValue(overrides.resolved ?? new Map()),
    };
    const savedSearchService = {
      findByShareToken: jest.fn().mockResolvedValue(null),
    };

    const conceptService = {
      getEntitiesForConcepts: jest.fn().mockResolvedValue([]),
      countEntitiesForConcepts: jest.fn().mockResolvedValue(0),
    };
    const contentService = {
      getEntitiesForContents: jest.fn().mockResolvedValue([]),
      findEventIdsForMedia: jest.fn().mockResolvedValue([]),
      countEntitiesForContents: jest.fn().mockResolvedValue(0),
    };
    const itemService = {
      getEntitiesForItems: jest.fn().mockResolvedValue([]),
      countEntitiesForItems: jest.fn().mockResolvedValue(0),
    };
    const noteService = {
      getEntitiesForNotes: jest.fn().mockResolvedValue([]),
      countEntitiesForNotes: jest.fn().mockResolvedValue(0),
    };
    const personService = {
      getEntitiesForPeople: jest.fn().mockResolvedValue([]),
      countEntitiesForPeople: jest.fn().mockResolvedValue(0),
    };
    const placeService = {
      getEntitiesForPlaces: jest.fn().mockResolvedValue([]),
      countEntitiesForPlaces: jest.fn().mockResolvedValue(0),
    };
    const answerService = {
      getEntitiesForAnswers: jest.fn().mockResolvedValue([]),
      countEntitiesForAnswers: jest.fn().mockResolvedValue(0),
    };
    const fileService = {
      getEntitiesForFiles: jest.fn().mockResolvedValue([]),
      countEntitiesForFiles: jest.fn().mockResolvedValue(0),
    };
    const fileChunkService = {
      getEntitiesForFileChunks: jest.fn().mockResolvedValue([]),
      countEntitiesForFileChunks: jest.fn().mockResolvedValue(0),
    };
    const productModelService = {
      getEntitiesForProducts: jest.fn().mockResolvedValue([]),
      countEntitiesForProducts: jest.fn().mockResolvedValue(0),
    };
    const receiptService = {
      getEntitiesForReceipts: jest.fn().mockResolvedValue([]),
      countEntitiesForReceipts: jest.fn().mockResolvedValue(0),
    };
    const resolver = new SearchResolver(
      browserActivityService as never,
      communicationService as never,
      conceptService as never,
      contentService as never,
      entityResolutionService as never,
      eventService as never,
      fileService as never,
      fileChunkService as never,
      itemService as never,
      noteService as never,
      personService as never,
      placeService as never,
      productModelService as never,
      receiptService as never,
      answerService as never,
      savedSearchService as never,
      {
        // Authorizes with no ceiling: these suites are not about consent, and a
        // share created before `share_max_disclosure` existed reads exactly this way.
        authorize: jest.fn().mockResolvedValue({ grantId: 'grant-test', ceiling: undefined }),
        recordRead: jest.fn().mockResolvedValue(undefined),
      } as never,
      searchService as never,
      tagService as never,
      { isFeatureEnabled: jest.fn().mockResolvedValue(true) } as never,
    );

    return { resolver, eventService, searchService, tagService };
  }

  /** Map of resolved entities: two events (visited, called) and one person. */
  function mixedResolved() {
    return new Map<string, unknown>([
      [
        'event:ev-visited',
        { type: 'event', id: 'ev-visited', entity: { id: 'ev-visited', eventType: 'visited' } },
      ],
      [
        'event:ev-called',
        { type: 'event', id: 'ev-called', entity: { id: 'ev-called', eventType: 'called' } },
      ],
      ['person:p1', { type: 'person', id: 'p1', entity: { id: 'p1', name: 'Bob' } }],
    ]);
  }

  const decodedTypesAndIds = (connection: { edges: { node: { id: string } }[] }) =>
    connection.edges.map((edge) => GlobalUID.decode(edge.node.id));

  it('pushes eventTypes into the SQL query on the timed/recent path', async () => {
    const { resolver, eventService } = makeResolver({});

    await resolver.search(context, {
      query: '',
      includeTypes: ['event'],
      eventTypes: ['visited'],
    } as SearchInput);

    expect(eventService.getEntitiesForEvents).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventTypes: ['visited'] }),
    );
  });

  it('post-filters events by type on the query path, leaving non-events untouched', async () => {
    const { resolver } = makeResolver({
      searchResults: [
        { id: 'ev-visited', type: 'event' },
        { id: 'ev-called', type: 'event' },
        { id: 'p1', type: 'person' },
      ],
      resolved: mixedResolved(),
    });

    const result = await resolver.search(context, {
      query: 'coffee',
      eventTypes: ['visited'],
    } as SearchInput);

    const decoded = decodedTypesAndIds(result);
    expect(decoded).toContainEqual({ type: 'event', id: 'ev-visited' });
    expect(decoded).toContainEqual({ type: 'person', id: 'p1' });
    expect(decoded).not.toContainEqual({ type: 'event', id: 'ev-called' });
  });

  it('post-filters events by type on the tags path', async () => {
    const { resolver } = makeResolver({
      tagResults: [
        { id: 'ev-visited', type: 'event' },
        { id: 'ev-called', type: 'event' },
        { id: 'p1', type: 'person' },
      ],
      resolved: mixedResolved(),
    });

    const result = await resolver.search(context, {
      tags: ['trip'],
      eventTypes: ['visited'],
    } as SearchInput);

    const decoded = decodedTypesAndIds(result);
    expect(decoded).toContainEqual({ type: 'event', id: 'ev-visited' });
    expect(decoded).toContainEqual({ type: 'person', id: 'p1' });
    expect(decoded).not.toContainEqual({ type: 'event', id: 'ev-called' });
  });

  /** Google Timeline's stop, a photo, an event with no type at all and a person. */
  function timelineResolved() {
    return new Map<string, unknown>([
      ['event:ev-visit', { type: 'event', id: 'ev-visit', entity: { id: 'ev-visit', eventType: 'visit' } }],
      ['event:ev-photo', { type: 'event', id: 'ev-photo', entity: { id: 'ev-photo', eventType: 'photo' } }],
      [
        'event:ev-untyped',
        { type: 'event', id: 'ev-untyped', entity: { id: 'ev-untyped', eventType: null } },
      ],
      ['person:p1', { type: 'person', id: 'p1', entity: { id: 'p1', name: 'Bob' } }],
    ]);
  }

  const timelineHits = [
    { id: 'ev-visit', type: 'event' },
    { id: 'ev-photo', type: 'event' },
    { id: 'ev-untyped', type: 'event' },
    { id: 'p1', type: 'person' },
  ];

  it('pushes excludeEventTypes into the SQL query and its total on the timed path', async () => {
    const { resolver, eventService } = makeResolver({});

    await resolver.search(context, {
      includeTypes: ['event'],
      hasLocation: true,
      excludeEventTypes: ['visit', 'travel', 'journey'],
    } as SearchInput);

    expect(eventService.getEntitiesForEvents).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ excludeEventTypes: ['visit', 'travel', 'journey'] }),
    );
    expect(eventService.countEntitiesForEvents).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ excludeEventTypes: ['visit', 'travel', 'journey'] }),
    );
  });

  it('sends no exclusion to SQL when the list is empty', async () => {
    const { resolver, eventService } = makeResolver({});

    await resolver.search(context, { includeTypes: ['event'], excludeEventTypes: [] } as SearchInput);

    const [[, options]] = eventService.getEntitiesForEvents.mock.calls as [
      unknown,
      Record<string, unknown>,
    ][];
    expect(options).not.toHaveProperty('excludeEventTypes');
  });

  it.each([
    ['query', { query: 'lisbon' }],
    ['tags', { tags: ['trip'] }],
  ])(
    'drops the excluded event types on the %s path, keeping untyped events and non-events',
    async (_path, input) => {
      const { resolver } = makeResolver({
        searchResults: timelineHits,
        tagResults: timelineHits,
        resolved: timelineResolved(),
      });

      const result = await resolver.search(context, {
        ...input,
        excludeEventTypes: ['visit', 'travel', 'journey'],
      } as SearchInput);

      expect(decodedTypesAndIds(result)).toEqual(
        expect.arrayContaining([
          { type: 'event', id: 'ev-photo' },
          { type: 'event', id: 'ev-untyped' },
          { type: 'person', id: 'p1' },
        ]),
      );
      expect(decodedTypesAndIds(result)).not.toContainEqual({ type: 'event', id: 'ev-visit' });
    },
  );

  it('narrows the located candidates of a text search by the exclusion too', async () => {
    const { resolver, eventService } = makeResolver({
      searchResults: timelineHits,
      resolved: timelineResolved(),
    });

    await resolver.search(context, {
      query: 'lisbon',
      hasLocation: true,
      excludeEventTypes: ['visit'],
    } as SearchInput);

    expect(eventService.getEntitiesForEvents).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ hasLocation: true, excludeEventTypes: ['visit'] }),
    );
  });

  it('applies eventTypes and excludeEventTypes together', async () => {
    const { resolver } = makeResolver({ searchResults: timelineHits, resolved: timelineResolved() });

    const result = await resolver.search(context, {
      query: 'lisbon',
      eventTypes: ['visit', 'photo'],
      excludeEventTypes: ['visit'],
    } as SearchInput);

    expect(decodedTypesAndIds(result).filter(({ type }) => type === 'event')).toEqual([
      { type: 'event', id: 'ev-photo' },
    ]);
  });

  it('does not narrow events when eventTypes is omitted', async () => {
    const { resolver } = makeResolver({
      searchResults: [
        { id: 'ev-visited', type: 'event' },
        { id: 'ev-called', type: 'event' },
      ],
      resolved: mixedResolved(),
    });

    const result = await resolver.search(context, { query: 'coffee' } as SearchInput);

    const decoded = decodedTypesAndIds(result);
    expect(decoded).toContainEqual({ type: 'event', id: 'ev-visited' });
    expect(decoded).toContainEqual({ type: 'event', id: 'ev-called' });
  });
});
