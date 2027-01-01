import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { type ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import {
  buildSchema,
  type FieldNode,
  type FragmentDefinitionNode,
  getArgumentValues,
  getNamedType,
  type GraphQLInputType,
  type GraphQLSchema,
  getVariableValues,
  GraphQLError,
  isInputObjectType,
  isObjectType,
  Kind,
  type OperationDefinitionNode,
  parse,
  validate,
} from 'graphql';

import { HISTORY_SCOPE, REQUIRE_SCOPES_KEY } from '@ci/common/decorators';
import { formatError } from '@ci/common/graphql/formatError';

import { type ApiKeyScopedRequest, enforceApiKeyScopes } from '../apiKeyScopeEnforcement';
import {
  enforceHistoryScope,
  HISTORY_GRAPHQL_ARGUMENTS,
  HISTORY_GRAPHQL_FIELDS,
  type HistoryDocument,
  historyArgumentRefusal,
  historyDocumentRefusals,
  historyInputRefusals,
} from '../historyScope';

/**
 * The `history` scope a device app's Portal token gets (Companion Compass on a headset), checked
 * against the committed schema: what Compass asks for runs, and nothing reaches messages, people,
 * contents, tags, metadata or a write.
 */
const schema: GraphQLSchema = buildSchema(
  readFileSync(resolve(__dirname, '../../../domains/graphql/__generated__/schema.graphql'), 'utf8'),
);

/** A request as the guard sees it, from its source; unless told otherwise, valid against the schema. */
function documentOf(source: string, options: { valid: boolean } = { valid: true }): HistoryDocument {
  const document = parse(source);

  if (options.valid) {
    expect(validate(schema, document)).toEqual([]);
  }

  const operation = document.definitions.find(
    (definition): definition is OperationDefinitionNode => definition.kind === Kind.OPERATION_DEFINITION,
  );
  const fragments = Object.fromEntries(
    document.definitions
      .filter(
        (definition): definition is FragmentDefinitionNode => definition.kind === Kind.FRAGMENT_DEFINITION,
      )
      .map((fragment) => [fragment.name.value, fragment]),
  );

  return { schema, operation: operation!, fragments };
}

const refusalsOf = (source: string) => historyDocumentRefusals(documentOf(source));

/** What Compass's History page, "Here, before" and the photo viewer send (DESIGN §2, §3). */
const COMPASS_QUERIES: Record<string, string> = {
  'days with activity': `
    query Days($start: String!, $end: String!) {
      activityTimeline(start: $start, end: $end, filters: { includeTypes: ["event"] }) { date count }
    }`,
  'a day of located events, paged, with thumbnails': `
    query Day($start: String, $end: String, $after: String) {
      search(input: { hasLocation: true, startTime: $start, endTime: $end, sortBy: "time", sortOrder: "asc", first: 30, after: $after }) {
        totalCount
        pageInfo { endCursor hasNextPage }
        edges {
          cursor
          node {
            __typename
            ... on EventType {
              id title startTime endTime isAllDay eventType sourceSystem
              locationName locationCoordinates previewUrl mediaContentType
              location { id name latitude longitude }
            }
          }
        }
      }
    }`,
  'here, before: memories and places near me': `
    query Near($bbox: [Float!]) {
      search(input: { hasLocation: true, bbox: $bbox, first: 20 }) {
        edges { node { ... EventCard } }
      }
      placesNear(latitude: 51.5, longitude: -0.12, radiusMeters: 200, limit: 10) {
        distanceMeters
        place { id name placeKind latitude longitude visitStats { visitCount lastVisitAt } }
      }
    }
    fragment EventCard on EventType { id title startTime locationName previewUrl }`,
  'an event in the detail card and the viewer': `
    query Detail($id: ID!) {
      event(id: $id) {
        id title startTime endTime eventType sourceSystem sourceType locationName
        previewUrl mediaUrl mediaContentType mediaWidth mediaHeight mediaSize playbackUrl playbackContentType
        location { id name parent { id name } }
      }
    }`,
  'the trail ribbon': `
    query Trail($start: String, $end: String) {
      positionTrackExtent(input: { startTime: $start, endTime: $end }) { start end count }
      positionTrack(input: { startTime: $start, endTime: $end, maxPoints: 2000 }) {
        bucketSeconds hasNextPage endCursor totalCount
        points { latitude longitude startTime endTime fixCount activityType }
      }
    }`,
  'places, known places and re-signed links': `
    query Places($urls: [String!]!) {
      places(first: 50, query: "park") { totalCount edges { node { id name boundary } } pageInfo { hasNextPage } }
      placesContaining(latitude: 51.5, longitude: -0.12) { id name locationBoundary }
      place(id: "p1") { id name visitStats { firstVisitAt status } }
      knownPlaces(kind: "home") { id kind label coordinates { lat lng } }
      refreshMediaUrls(urls: $urls)
      events(first: 10) { edges { cursor node { id title } } pageInfo { hasNextPage } }
    }`,
};

describe('the history scope, against the committed schema', () => {
  it('names only fields that exist, so a rename fails here and not on a headset', () => {
    for (const coordinate of HISTORY_GRAPHQL_FIELDS) {
      const [typeName, fieldName] = coordinate.split('.');
      const type = schema.getType(typeName!);

      expect({ coordinate, object: isObjectType(type) }).toEqual({ coordinate, object: true });
      expect({
        coordinate,
        field: Object.hasOwn(isObjectType(type) ? type.getFields() : {}, fieldName!),
      }).toEqual({
        coordinate,
        field: true,
      });
    }
  });

  it('opens only queries at the root, and no write', () => {
    const roots = [...HISTORY_GRAPHQL_FIELDS].filter((coordinate) => coordinate.startsWith('Query.'));

    expect(roots.sort()).toEqual(
      [
        'Query.activityTimeline',
        'Query.event',
        'Query.eventTypes',
        'Query.events',
        'Query.knownPlaces',
        'Query.mapPins',
        'Query.place',
        'Query.places',
        'Query.placesContaining',
        'Query.placesNear',
        'Query.positionTrack',
        'Query.positionTrackExtent',
        'Query.refreshMediaUrls',
        'Query.search',
      ].sort(),
    );
    expect(
      [...HISTORY_GRAPHQL_FIELDS].some((coordinate) => /^(Mutation|Subscription)\./.test(coordinate)),
    ).toBe(false);
  });

  it('reaches no type that holds messages, people or free-form content', () => {
    const reached = new Set<string>();

    for (const coordinate of HISTORY_GRAPHQL_FIELDS) {
      const [typeName, fieldName] = coordinate.split('.');
      const type = schema.getType(typeName!);

      if (isObjectType(type)) {
        reached.add(getNamedType(type.getFields()[fieldName!]!.type).name);
      }
    }

    for (const forbidden of [
      'CommunicationType',
      'ThreadType',
      'MessageType',
      'PersonType',
      'PersonConnection',
      'ContentType',
      'ContentConnection',
      'EntityTagType',
      'TagType',
      'NoteType',
      'FileType',
      'RelationshipType',
    ]) {
      expect({ forbidden, reached: reached.has(forbidden) }).toEqual({ forbidden, reached: false });
    }
  });

  it.each(Object.entries(COMPASS_QUERIES))('runs what Compass sends: %s', (_label, source) => {
    expect(refusalsOf(source)).toEqual([]);
  });

  it.each([
    [
      'the participants of an event',
      'query { event(id: "e") { id participants { edges { node { id } } } } }',
      'EventType.participants',
    ],
    ['the organizer of an event', 'query { event(id: "e") { organizer { id } } }', 'EventType.organizer'],
    [
      'the contents of an event',
      'query { event(id: "e") { contents { edges { node { id } } } } }',
      'EventType.contents',
    ],
    ['the tags of an event', 'query { event(id: "e") { tags { __typename } } }', 'EventType.tags'],
    ['the description of an event', 'query { event(id: "e") { description } }', 'EventType.description'],
    ['the metadata of an event', 'query { event(id: "e") { metadata } }', 'EventType.metadata'],
    ['the properties of a place', 'query { place(id: "p") { properties } }', 'PlaceType.properties'],
    [
      'the relationships of a place',
      'query { place(id: "p") { outgoingRelationships { id } } }',
      'PlaceType.outgoingRelationships',
    ],
    [
      'the tags a search matched',
      'query { search(input: { hasLocation: true, query: "x" }) { matchingTags { id } } }',
      'SearchResultConnection.matchingTags',
    ],
    [
      'messages in a search result',
      'query { search(input: { hasLocation: true }) { edges { node { ... on ThreadType { id } } } } }',
      'ThreadType.id',
    ],
    [
      'a communication through a named fragment',
      'query { search(input: { hasLocation: true }) { edges { node { ...Mail } } } } fragment Mail on CommunicationType { id }',
      'CommunicationType.id',
    ],
    ['communications', 'query { communications(first: 1) { totalCount } }', 'Query.communications'],
    ['any node by id', 'query { node(id: "x") { id } }', 'Query.node'],
    ['the sources of events, beside the kinds it may list', 'query { eventSources }', 'Query.eventSources'],
    ['introspection', 'query { __schema { queryType { name } } }', 'Query.__schema'],
  ])('refuses %s', (_label, source, coordinate) => {
    expect(refusalsOf(source)).toContain(coordinate);
  });

  it('is not fooled by an alias', () => {
    expect(refusalsOf('query { event(id: "e") { who: participants { totalCount } } }')).toContain(
      'EventType.participants',
    );
  });

  it('checks a fragment the operation never spreads, too', () => {
    // Not a valid document (a fragment must be used), so it is never executed; checked all the same.
    const document = documentOf(
      'query { event(id: "e") { id } } fragment Unused on EventType { participants { totalCount } }',
      { valid: false },
    );

    expect(historyDocumentRefusals(document)).toContain('EventType.participants');
  });

  it('refuses a mutation even when every field it names is listed', () => {
    const document = documentOf('mutation { updatePlace(input: { id: "p", name: "Home" }) { id name } }');

    expect(historyDocumentRefusals(document)).toEqual(
      expect.arrayContaining(['mutation operations', 'Mutation.updatePlace']),
    );
  });
});

/** The root queries the scope opens, by name. */
const HISTORY_ROOTS = [...HISTORY_GRAPHQL_FIELDS]
  .filter((coordinate) => coordinate.startsWith('Query.'))
  .map((coordinate) => coordinate.slice('Query.'.length));

/**
 * Each root query a request calls and the arguments its resolver gets, variables in place, worked
 * out as graphql-js does when it runs the request.
 */
function rootCallsOf(source: string, variables: Record<string, unknown> = {}) {
  const { operation } = documentOf(source);
  const coerced = getVariableValues(schema, operation.variableDefinitions ?? [], variables);

  if (coerced.errors) {
    throw new Error(coerced.errors.map((error) => error.message).join('; '));
  }

  const queries = schema.getQueryType()!.getFields();

  return operation.selectionSet.selections
    .filter((selection): selection is FieldNode => selection.kind === Kind.FIELD)
    .filter((field) => field.name.value !== '__typename')
    .map((field) => ({
      fieldName: field.name.value,
      args: getArgumentValues(queries[field.name.value]!, field, coerced.coerced),
    }));
}

/** Everything the guard refuses in a request with these variables, for any root query it calls. */
function refusalsOfRequest(source: string, variables?: Record<string, unknown>): string[] {
  const refused = historyDocumentRefusals(documentOf(source));

  for (const { fieldName, args } of rootCallsOf(source, variables)) {
    refused.push(...historyInputRefusals(schema, fieldName, args));

    const refusal = historyArgumentRefusal(fieldName, args);

    if (refusal) {
      refused.push(refusal);
    }
  }

  return refused;
}

/** The event fields every Compass document selects (companion-unity's `MemoryHistory.EventFields`). */
const COMPASS_EVENT_FIELDS =
  'id title startTime endTime eventType sourceSystem locationName locationCoordinates timeSource ' +
  'previewUrl mediaUrl mediaContentType mediaWidth mediaHeight';

/**
 * Compass's pins (`CiServerMemories.PinsQuery` in companion-unity, as of main 5d68ccf): the located
 * events in a box, in a time range and of the kinds the Filters page picked.
 */
const COMPASS_PINS = `query CompanionCompassPins($bbox: [Float!]!, $startTime: String, $endTime: String, $eventTypes: [String!], $pinLimit: Int!) {
  memories: mapPins(input: { bbox: $bbox, hasLocation: true, startTime: $startTime, endTime: $endTime, eventTypes: $eventTypes }, limit: $pinLimit) {
    pins { id title latitude longitude startTime endTime eventType locationName timeSource }
    totalCount
    truncated
  }
}`;

/** The Filters page's list of kinds (`MemoryHistory.EventTypesQuery` in companion-unity). */
const COMPASS_EVENT_TYPES = 'query CompanionCompassEventTypes { eventTypes }';

/**
 * Compass's own requests to Memory, document and variables, as companion-unity's main (6661f9f)
 * builds them in `MemoryHistory.cs` and `CiServerMemories.cs`, with its pins and its kinds of event
 * as of main 5d68ccf (`mapPins` and `eventTypes`, refused until they were listed: the pins came
 * from `search` instead, and the Filters page had no kinds). The web app's pins, asked with the
 * places near them, are companion-compass's `src/api/queries.ts`. The Search page's request is
 * below.
 */
const COMPASS_REQUESTS: Record<string, [string, Record<string, unknown>]> = {
  'History: the days with events (BuildActivityDaysRequest)': [
    `query CompanionCompassActivityDays($start: String!, $end: String!, $filters: ActivityTimelineFiltersInput) {
      activityTimeline(start: $start, end: $end, filters: $filters) { date count }
    }`,
    { start: '2026-11-02', end: '2026-12-01', filters: { includeTypes: ['event'] } },
  ],
  "History: a day's located events, a page at a time (BuildDayEventsRequest)": [
    `query CompanionCompassEvents($input: SearchInput!) {
      search(input: $input) {
        totalCount
        pageInfo { endCursor hasNextPage }
        edges { node { ... on EventType { ${COMPASS_EVENT_FIELDS} } } }
      }
    }`,
    {
      input: {
        includeTypes: ['event'],
        hasLocation: true,
        startTime: '2026-12-01T08:00:00Z',
        endTime: '2026-12-02T08:00:00Z',
        sortBy: 'time',
        sortOrder: 'asc',
        first: 30,
        after: 'cursor',
      },
    },
  ],
  'Here, before: events and known places around (BuildHereBeforeRequest)': [
    `query CompanionCompassHereBefore($input: SearchInput!, $lat: Float!, $lon: Float!, $radiusMeters: Float!, $placeLimit: Int!) {
      search(input: $input) {
        totalCount
        pageInfo { endCursor hasNextPage }
        edges { node { ... on EventType { ${COMPASS_EVENT_FIELDS} } } }
      }
      places: placesNear(latitude: $lat, longitude: $lon, radiusMeters: $radiusMeters, limit: $placeLimit) {
        distanceMeters
        place { id name latitude longitude placeKind }
      }
    }`,
    {
      input: {
        includeTypes: ['event'],
        hasLocation: true,
        bbox: [-0.1229, 51.4982, -0.1171, 51.5018],
        sortBy: 'time',
        sortOrder: 'desc',
        first: 30,
      },
      lat: 51.5,
      lon: -0.12,
      radiusMeters: 200,
      placeLimit: 10,
    },
  ],
  'an event in the card and the photo viewer (BuildEventRequest)': [
    `query CompanionCompassEvent($id: ID!) { event(id: $id) { ${COMPASS_EVENT_FIELDS} } }`,
    { id: 'event-1' },
  ],
  'the trail over a window (BuildTrailRequest)': [
    `query CompanionCompassTrail($input: PositionTrackInput) {
      positionTrack(input: $input) { points { latitude longitude startTime endTime } totalCount hasNextPage bucketSeconds }
    }`,
    {
      input: {
        startTime: '2026-12-01T00:00:00Z',
        endTime: '2026-12-02T00:00:00Z',
        maxPoints: 1999,
        first: 2000,
      },
    },
  ],
  "a headset's position from the phone's trail (BuildLatestPositionRequest)": [
    `query CompanionCompassLatestPosition($startTime: String, $maxPoints: Int) {
      positionTrack(input: { startTime: $startTime, maxPoints: $maxPoints }) {
        points { latitude longitude startTime endTime fixCount }
      }
    }`,
    { startTime: '2026-12-01T00:00:00Z', maxPoints: 50 },
  ],
  'fresh links for photos (BuildRefreshMediaRequest)': [
    'query CompanionCompassRefreshMedia($urls: [String!]!) { refreshMediaUrls(urls: $urls) }',
    { urls: ['/static/photo.jpg?signature=old'] },
  ],
  'Pins: the places the user knows around (BuildPlacesRequest)': [
    `query CompanionCompassPlaces($lat: Float!, $lon: Float!, $radiusMeters: Float!, $placeLimit: Int!) {
      places: placesNear(latitude: $lat, longitude: $lon, radiusMeters: $radiusMeters, limit: $placeLimit) {
        distanceMeters
        place { id name latitude longitude placeKind }
      }
    }`,
    { lat: 51.5, lon: -0.12, radiusMeters: 5000, placeLimit: 100 },
  ],
  'Pins, when mapPins is refused: the located events in a box (BuildPinsSearchRequest)': [
    `query CompanionCompassPinsSearch($input: SearchInput!) {
      search(input: $input) {
        totalCount
        pageInfo { hasNextPage }
        edges { node { ... on EventType { id title startTime endTime eventType locationName locationCoordinates timeSource } } }
      }
    }`,
    {
      input: {
        includeTypes: ['event'],
        hasLocation: true,
        bbox: [-0.19, 51.47, -0.05, 51.53],
        startTime: '2026-11-25T00:00:00Z',
        endTime: '2026-12-02T00:00:00Z',
        eventTypes: ['photo'],
        sortBy: 'time',
        sortOrder: 'desc',
        first: 100,
      },
    },
  ],
  'Pins: the located events in a box, in a time range and of kinds (BuildPinsRequest)': [
    COMPASS_PINS,
    {
      bbox: [-0.19, 51.47, -0.05, 51.53],
      startTime: '2026-11-25T00:00:00Z',
      endTime: '2026-12-02T00:00:00Z',
      eventTypes: ['photo'],
      pinLimit: 300,
    },
  ],
  'Pins with no filter picked: the time range and kinds sent as null (BuildPinsRequest)': [
    COMPASS_PINS,
    { bbox: [-0.19, 51.47, -0.05, 51.53], startTime: null, endTime: null, eventTypes: null, pinLimit: 300 },
  ],
  "the Filters page's kinds of event (EventTypesQuery)": [COMPASS_EVENT_TYPES, {}],
  "the web app's pins and the places near them, in one request (CompanionCompassMemories)": [
    `query CompanionCompassMemories($lat: Float!, $lon: Float!, $radiusMeters: Float!, $bbox: [Float!]!, $startTime: String, $placeLimit: Int!, $pinLimit: Int!) {
      places: placesNear(latitude: $lat, longitude: $lon, radiusMeters: $radiusMeters, limit: $placeLimit) {
        distanceMeters
        place { id name latitude longitude placeKind }
      }
      memories: mapPins(input: { bbox: $bbox, hasLocation: true, startTime: $startTime }, limit: $pinLimit) {
        pins { id title latitude longitude startTime endTime eventType locationName timeSource }
        totalCount
        truncated
      }
    }`,
    {
      lat: 51.5,
      lon: -0.12,
      radiusMeters: 5000,
      bbox: [-0.19, 51.47, -0.05, 51.53],
      startTime: null,
      placeLimit: 100,
      pinLimit: 300,
    },
  ],
};

/**
 * Compass's Search page (BuildSearchRequest): as main 6661f9f sends it, but for how it matches the
 * words typed, and as companionintelligence/companion-unity#41 sends it.
 */
const COMPASS_SEARCH = `query CompanionCompassSearch($input: SearchInput!) {
  search(input: $input) {
    totalCount
    pageInfo { endCursor hasNextPage }
    edges { node { ... on EventType { ${COMPASS_EVENT_FIELDS} } } }
  }
}`;
const COMPASS_SEARCH_INPUT = {
  includeTypes: ['event'],
  hasLocation: true,
  bbox: [-0.19, 51.47, -0.05, 51.53],
  startTime: '2025-12-01T00:00:00Z',
  endTime: '2026-12-02T00:00:00Z',
  eventTypes: ['photo', 'visited'],
  sortBy: 'relevance',
  first: 20,
};

/**
 * Atlas's located history (CI-Spatial-Atlas's `LOCATED_HISTORY_QUERY`, packages/story-schema/src/memory.ts). Its
 * main load leaves out Google Timeline's visits, travel and journeys, which would otherwise fill its 2,000. Its
 * Timeline layer asks for the visits alone in the area on screen.
 */
const ATLAS_HISTORY = `query AtlasLocatedHistory($first: Int = 100, $after: String, $startTime: String, $endTime: String, $bbox: [Float!], $eventTypes: [String!], $excludeEventTypes: [String!]) {
  search(input: {
    includeTypes: ["event"]
    eventTypes: $eventTypes
    excludeEventTypes: $excludeEventTypes
    hasLocation: true
    startTime: $startTime
    endTime: $endTime
    bbox: $bbox
    sortBy: "time"
    sortOrder: "desc"
    first: $first
    after: $after
  }) {
    totalCount
    pageInfo { hasNextPage endCursor }
    edges {
      cursor
      node {
        __typename
        ... on EventType {
          id eventType title startTime endTime locationName locationCoordinates mediaContentType previewUrl mediaUrl
          mediaWidth mediaHeight category durationMinutes sourceSystem timeSource
          location { id name placeKind }
        }
      }
    }
  }
}`;

const ATLAS_REQUESTS: Record<string, Record<string, unknown>> = {
  'the main load, without the Timeline kinds': {
    first: 100,
    excludeEventTypes: ['visit', 'travel', 'journey'],
  },
  'the main load of a selection, a page on': {
    first: 100,
    after: 'cursor',
    startTime: '2026-06-01T00:00:00.000Z',
    endTime: '2026-06-09T23:59:59.999Z',
    bbox: [-9.25, 38.68, -9.08, 38.8],
    excludeEventTypes: ['visit', 'travel', 'journey'],
  },
  'the Timeline layer: the visits in the area on screen': {
    first: 100,
    bbox: [-9.25, 38.68, -9.08, 38.8],
    eventTypes: ['visit'],
  },
};

/** What the guard refuses in a located search that also sets `input`. */
const searchRefusals = (input: Record<string, unknown>) =>
  historyInputRefusals(schema, 'search', { input: { hasLocation: true, ...input } });

/** What the guard refuses in map pins of located things that also set `input`. */
const mapPinRefusals = (input: Record<string, unknown>) =>
  historyInputRefusals(schema, 'mapPins', { input: { hasLocation: true, ...input }, limit: 300 });

/**
 * The `SearchInput` fields the scope refuses, on `search` and `mapPins` alike: both take a
 * `SearchInput`, and the list names its fields, whichever query takes it.
 */
const REFUSED_SEARCH_INPUTS: [string, Record<string, unknown>, string][] = [
  ['who was there', { people: ['Alice'] }, 'SearchInput.people'],
  ['who was there, by wildcard', { people: ['%'] }, 'SearchInput.people'],
  ['a name a letter at a time', { people: ['a_%'] }, 'SearchInput.people'],
  ['tags', { tags: ['therapy'] }, 'SearchInput.tags'],
  ['tags, by wildcard', { tags: ['%'] }, 'SearchInput.tags'],
  ['words of descriptions and photos', { query: 'diagnosis' }, 'SearchInput.query'],
  ['a word by its start, a letter at a time', { query: 'd', prefix: true }, 'SearchInput.query'],
  ['search as you type, alone', { prefix: true }, 'SearchInput.prefix'],
  ['meaning', { query: 'illness', semantic: true }, 'SearchInput.semantic'],
  ['meaning, alone', { semantic: true }, 'SearchInput.semantic'],
  [
    "someone's shared search, which ignores every other input",
    { shareToken: 'token' },
    'SearchInput.shareToken',
  ],
  ['the source of a message', { connectors: ['gmail'] }, 'SearchInput.connectors'],
  ['messages sent or received', { direction: 'inbound' }, 'SearchInput.direction'],
  ['the kinds left out', { excludeTypes: ['communication'] }, 'SearchInput.excludeTypes'],
  ['files', { includeFiles: true }, 'SearchInput.includeFiles'],
  ['kinds of file', { fileKinds: ['document'] }, 'SearchInput.fileKinds'],
  ['drawn areas, which Compass does not use', { areas: [[0, 0, 1, 1]] }, 'SearchInput.areas'],
];

/** What the guard refuses in a count of events per day that also sets `filters`. */
const dayCountRefusals = (filters: Record<string, unknown>) =>
  historyInputRefusals(schema, 'activityTimeline', {
    start: '2026-11-01',
    end: '2026-11-30',
    filters: { includeTypes: ['event'], ...filters },
  });

describe('the inputs the history scope lets a caller set, against the committed schema', () => {
  /** Whether a `Query.field(argument:)` or `Input.field` coordinate names something in the schema. */
  function exists(coordinate: string): boolean {
    const argument = /^Query\.(\w+)\((\w+):\)$/.exec(coordinate);

    if (argument) {
      const field = schema.getQueryType()!.getFields()[argument[1]!];

      return field?.args.some((candidate) => candidate.name === argument[2]) ?? false;
    }

    const [typeName, fieldName] = coordinate.split('.');
    const type = schema.getType(typeName!);

    return isInputObjectType(type) && Object.hasOwn(type.getFields(), fieldName!);
  }

  it('names only inputs that exist, so a rename fails here and not on a headset', () => {
    for (const coordinate of HISTORY_GRAPHQL_ARGUMENTS) {
      expect({ coordinate, exists: exists(coordinate) }).toEqual({ coordinate, exists: true });
    }
  });

  it('names arguments only of the queries the scope opens', () => {
    const queries = [...HISTORY_GRAPHQL_ARGUMENTS]
      .map((coordinate) => /^Query\.(\w+)\(/.exec(coordinate)?.[1])
      .filter((name): name is string => name != null);

    expect(queries.filter((name) => !HISTORY_ROOTS.includes(name))).toEqual([]);
  });

  it('has nothing to check below the root: no field the scope lists past it takes an argument', () => {
    const withArguments = [...HISTORY_GRAPHQL_FIELDS]
      .filter((coordinate) => !coordinate.startsWith('Query.'))
      .filter((coordinate) => {
        const [typeName, fieldName] = coordinate.split('.');
        const type = schema.getType(typeName!);

        return isObjectType(type) && type.getFields()[fieldName!]!.args.length > 0;
      });

    expect(withArguments).toEqual([]);
  });

  it('decides every input of the queries it opens: these, and only these, are refused', () => {
    const inputs = new Set<string>();
    const walked = new Set<string>();
    const walk = (type: GraphQLInputType) => {
      const named = getNamedType(type);

      if (!isInputObjectType(named) || walked.has(named.name)) {
        return;
      }

      walked.add(named.name);

      for (const field of Object.values(named.getFields())) {
        inputs.add(`${named.name}.${field.name}`);
        walk(field.type);
      }
    };

    for (const root of HISTORY_ROOTS) {
      for (const argument of schema.getQueryType()!.getFields()[root]!.args) {
        inputs.add(`Query.${root}(${argument.name}:)`);
        walk(argument.type);
      }
    }

    // A new input on one of these queries lands here, refused until someone lists it on purpose.
    expect([...inputs].filter((coordinate) => !HISTORY_GRAPHQL_ARGUMENTS.has(coordinate)).sort()).toEqual([
      'ActivityTimelineFiltersInput.connectors',
      'ActivityTimelineFiltersInput.eventTypes',
      'ActivityTimelineFiltersInput.excludeTypes',
      'ActivityTimelineFiltersInput.people',
      'ActivityTimelineFiltersInput.places',
      'ActivityTimelineFiltersInput.query',
      'ActivityTimelineFiltersInput.tags',
      'SearchInput.areas',
      'SearchInput.connectors',
      'SearchInput.direction',
      'SearchInput.excludeTypes',
      'SearchInput.fileKinds',
      'SearchInput.includeFiles',
      'SearchInput.people',
      'SearchInput.prefix',
      'SearchInput.query',
      'SearchInput.semantic',
      'SearchInput.shareToken',
      'SearchInput.tags',
    ]);
  });
});

describe('historyInputRefusals', () => {
  it.each(Object.entries(COMPASS_REQUESTS))('runs what Compass sends: %s', (_label, [source, variables]) => {
    expect(refusalsOfRequest(source, variables)).toEqual([]);
  });

  it("refuses Compass's Search page as main 6661f9f sends it: its words run the search index, descriptions and photo contents included", () => {
    expect(
      refusalsOfRequest(COMPASS_SEARCH, {
        input: { query: 'pala', prefix: true, ...COMPASS_SEARCH_INPUT },
      }).sort(),
    ).toEqual(['SearchInput.prefix', 'SearchInput.query']);
  });

  it('runs the Search page as Compass now sends it: the words as a place name, which matches only names the caller may read', () => {
    // No box: Memory takes an event by its place's name OR inside a box, so Compass keeps its radius itself.
    expect(
      refusalsOfRequest(COMPASS_SEARCH, {
        input: {
          places: ['pala'],
          includeTypes: ['event'],
          hasLocation: true,
          startTime: '2025-12-01T00:00:00Z',
          endTime: '2026-12-02T00:00:00Z',
          eventTypes: ['photo', 'visited'],
          sortBy: 'time',
          sortOrder: 'desc',
          first: 100,
        },
      }),
    ).toEqual([]);
  });

  it.each(Object.entries(ATLAS_REQUESTS))('runs what Atlas sends: %s', (_label, variables) => {
    expect(refusalsOfRequest(ATLAS_HISTORY, variables)).toEqual([]);
  });

  it('lets a search and map pins leave kinds of event out: that matches only the kind, which the caller may select', () => {
    expect(searchRefusals({ excludeEventTypes: ['visit', 'travel', 'journey'] })).toEqual([]);
    expect(mapPinRefusals({ excludeEventTypes: ['visit'] })).toEqual([]);
    expect(searchRefusals({ excludeEventTypes: null })).toEqual([]);
  });

  it.each(REFUSED_SEARCH_INPUTS)('refuses a search by %s', (_label, input, coordinate) => {
    expect(searchRefusals(input)).toContain(coordinate);
  });

  it.each(REFUSED_SEARCH_INPUTS)(
    'refuses map pins by %s, as it refuses such a search',
    (_label, input, coordinate) => {
      expect(mapPinRefusals(input)).toContain(coordinate);
    },
  );

  it('lets map pins take a place name and any limit, as a search may take a place name and a page', () => {
    expect(mapPinRefusals({ places: ['%'] })).toEqual([]);
    expect(
      historyInputRefusals(schema, 'mapPins', {
        input: { hasLocation: true, bbox: [0, 0, 1, 1] },
        limit: 20000,
      }),
    ).toEqual([]);
  });

  it('refuses map pins by words sent in a variable, as the resolver will see them', () => {
    const source =
      'query Pins($words: String, $bbox: [Float!]) { mapPins(input: { hasLocation: true, bbox: $bbox, query: $words }) { totalCount } }';

    expect(refusalsOfRequest(source, { words: 'diagnosis', bbox: [0, 0, 1, 1] })).toEqual([
      'SearchInput.query',
    ]);
  });

  it.each([
    ['who was there', { people: ['%'] }, 'ActivityTimelineFiltersInput.people'],
    ['tags', { tags: ['%'] }, 'ActivityTimelineFiltersInput.tags'],
    ['words of descriptions', { query: 'diagnosis' }, 'ActivityTimelineFiltersInput.query'],
    [
      'place names, which Compass does not count by',
      { places: ['Clinic'] },
      'ActivityTimelineFiltersInput.places',
    ],
    ['kinds of event', { eventTypes: ['photo'] }, 'ActivityTimelineFiltersInput.eventTypes'],
    ['the source of a message', { connectors: ['gmail'] }, 'ActivityTimelineFiltersInput.connectors'],
    ['the kinds left out', { excludeTypes: ['communication'] }, 'ActivityTimelineFiltersInput.excludeTypes'],
  ])('refuses a count of days by %s', (_label, filters, coordinate) => {
    expect(dayCountRefusals(filters)).toEqual([coordinate]);
  });

  it('sees a wildcard sent in a variable as the resolver will', () => {
    const source =
      'query Who($who: [String!], $words: String) { search(input: { hasLocation: true, people: $who, query: $words }) { totalCount } }';

    expect(refusalsOfRequest(source, { who: ['%'], words: '%' }).sort()).toEqual([
      'SearchInput.people',
      'SearchInput.query',
    ]);
  });

  it('takes an input that is left out as not set, through a variable nobody gave too', () => {
    const source =
      'query Who($who: [String!]) { search(input: { hasLocation: true, people: $who }) { totalCount } }';

    expect(refusalsOfRequest(source, {})).toEqual([]);
    expect(searchRefusals({ people: undefined })).toEqual([]);
  });

  it('refuses an input it does not list even when it is null, and lets a listed one be null', () => {
    expect(searchRefusals({ people: null })).toEqual(['SearchInput.people']);
    expect(searchRefusals({ after: null, startTime: null, places: null })).toEqual([]);
  });

  it('takes a place name with its wildcards: it matches only names the caller may select', () => {
    // `places` matches the event's locationName and its location's name, both on the field list.
    expect(searchRefusals({ places: ['%'] })).toEqual([]);
    expect(searchRefusals({ places: ['_a%'] })).toEqual([]);
  });

  it('refuses an argument the schema does not have', () => {
    expect(historyInputRefusals(schema, 'events', { first: 10, filter: { query: 'x' } })).toEqual([
      'Query.events(filter:)',
    ]);
    expect(historyInputRefusals(schema, 'communications', { first: 1 })).toEqual([
      'Query.communications(first:)',
    ]);
  });

  it('lets every other query it opens run with all its arguments', () => {
    expect(historyInputRefusals(schema, 'events', { first: 10, after: 'a', last: 5, before: 'b' })).toEqual(
      [],
    );
    expect(historyInputRefusals(schema, 'places', { first: 50, query: 'park' })).toEqual([]);
    expect(
      historyInputRefusals(schema, 'placesNear', { latitude: 1, longitude: 2, radiusMeters: 50, limit: 5 }),
    ).toEqual([]);
    expect(
      historyInputRefusals(schema, 'positionTrackExtent', {
        input: { startTime: 's', endTime: 'e', bbox: [0, 0, 1, 1], first: 1, after: 'a', maxPoints: 2 },
      }),
    ).toEqual([]);
  });
});

describe('historyArgumentRefusal', () => {
  it('lets search run only for located things, of no kind but events', () => {
    expect(historyArgumentRefusal('search', { input: { hasLocation: true, bbox: [0, 0, 1, 1] } })).toBeNull();
    expect(
      historyArgumentRefusal('search', { input: { hasLocation: true, includeTypes: ['event'] } }),
    ).toBeNull();
    expect(historyArgumentRefusal('search', { input: { hasLocation: true, includeTypes: null } })).toBeNull();
    expect(historyArgumentRefusal('search', { input: {} })).toMatch(/location/);
    expect(historyArgumentRefusal('search', { input: { hasLocation: false } })).toMatch(/location/);
    expect(historyArgumentRefusal('search', { input: { places: ['Home'] } })).toMatch(/location/);
    expect(
      historyArgumentRefusal('search', { input: { hasLocation: true, includeTypes: ['communication'] } }),
    ).toMatch(/events only/);
    expect(
      historyArgumentRefusal('search', { input: { hasLocation: true, includeTypes: ['event', 'person'] } }),
    ).toMatch(/events only/);
  });

  it('holds mapPins to the same: located things, of no kind but events', () => {
    expect(
      historyArgumentRefusal('mapPins', { input: { hasLocation: true, bbox: [0, 0, 1, 1] }, limit: 300 }),
    ).toBeNull();
    expect(
      historyArgumentRefusal('mapPins', { input: { hasLocation: true, includeTypes: ['event'] } }),
    ).toBeNull();
    expect(historyArgumentRefusal('mapPins', { input: { bbox: [0, 0, 1, 1] } })).toMatch(/location/);
    expect(historyArgumentRefusal('mapPins', { input: { hasLocation: false } })).toMatch(/location/);
    expect(
      historyArgumentRefusal('mapPins', { input: { hasLocation: true, includeTypes: ['person'] } }),
    ).toMatch(/events only/);
  });

  it('lets activityTimeline count events only', () => {
    expect(historyArgumentRefusal('activityTimeline', { filters: { includeTypes: ['event'] } })).toBeNull();
    expect(historyArgumentRefusal('activityTimeline', {})).toMatch(/events only/);
    expect(
      historyArgumentRefusal('activityTimeline', { filters: { includeTypes: ['communication'] } }),
    ).toMatch(/events only/);
    expect(
      historyArgumentRefusal('activityTimeline', { filters: { includeTypes: ['event', 'message'] } }),
    ).toMatch(/events only/);
  });

  it('has nothing to say about the other queries', () => {
    expect(historyArgumentRefusal('placesNear', { latitude: 1, longitude: 2 })).toBeNull();
    expect(historyArgumentRefusal('positionTrack', {})).toBeNull();
    expect(historyArgumentRefusal('eventTypes', {})).toBeNull();
  });
});

/** A GraphQL root field as the guard sees it: `(root, args, context, info)`. */
function graphqlContext(source: string, fieldName: string, args: Record<string, unknown>): ExecutionContext {
  return {
    getType: () => 'graphql',
    getArgs: () => [{}, args, { req: {} }, { ...documentOf(source), fieldName }],
    getClass: () => class {},
    getHandler: () => () => undefined,
  } as unknown as ExecutionContext;
}

/** What a GraphQL client is told of the error `call` throws: its message and code, as Memory sends them. */
function graphqlErrorOf(call: () => void): { message: string; code: unknown } | null {
  try {
    call();
  } catch (error) {
    const thrown = error as Error;
    const formatted = formatError(
      { message: thrown.message, extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      new GraphQLError(thrown.message, { originalError: thrown }),
    );

    return { message: formatted.message, code: formatted.extensions?.code };
  }

  return null;
}

describe('enforceHistoryScope and enforceApiKeyScopes', () => {
  const historyRoute = {
    getAllAndOverride: jest.fn((key: string) => (key === REQUIRE_SCOPES_KEY ? [HISTORY_SCOPE] : undefined)),
  } as unknown as Reflector;
  const asRequest = (request: Partial<ApiKeyScopedRequest>) => request as ApiKeyScopedRequest;
  const request = () => asRequest({ apiKeyScopes: [HISTORY_SCOPE], apiKeyCapability: 'read' });

  it('lets a history principal run what Compass sends', () => {
    const source = COMPASS_QUERIES['a day of located events, paged, with thumbnails']!;

    expect(() =>
      enforceApiKeyScopes(
        historyRoute,
        graphqlContext(source, 'search', { input: { hasLocation: true } }),
        request(),
      ),
    ).not.toThrow();
  });

  it("lets a history principal draw Compass's pins and list the kinds of event", () => {
    const pins = {
      input: {
        bbox: [-0.19, 51.47, -0.05, 51.53],
        hasLocation: true,
        startTime: null,
        endTime: null,
        eventTypes: null,
      },
      limit: 300,
    };

    expect(() =>
      enforceApiKeyScopes(historyRoute, graphqlContext(COMPASS_PINS, 'mapPins', pins), request()),
    ).not.toThrow();
    expect(() =>
      enforceApiKeyScopes(historyRoute, graphqlContext(COMPASS_EVENT_TYPES, 'eventTypes', {}), request()),
    ).not.toThrow();
  });

  it.each([
    ['words', { query: 'diagnosis' }, /not by SearchInput\.query/],
    ['words by their start', { query: 'd', prefix: true }, /SearchInput\.prefix/],
    ['meaning', { semantic: true }, /not by SearchInput\.semantic/],
    ['who was there', { people: ['%'] }, /not by SearchInput\.people/],
    ['tags', { tags: ['%'] }, /not by SearchInput\.tags/],
    ['things without a location', { hasLocation: false }, /only for things with a location/],
    ['kinds other than events', { includeTypes: ['person'] }, /events only/],
  ])('refuses it map pins by %s, with a 403 that GraphQL answers as FORBIDDEN', (_label, input, message) => {
    const source = 'query Pins($input: SearchInput!) { mapPins(input: $input, limit: 300) { totalCount } }';
    const args = { input: { hasLocation: true, bbox: [0, 0, 1, 1], ...input }, limit: 300 };
    const call = () => enforceApiKeyScopes(historyRoute, graphqlContext(source, 'mapPins', args), request());

    expect(call).toThrow(ForbiddenException);
    expect(graphqlErrorOf(call)).toEqual({ message: expect.stringMatching(message), code: 'FORBIDDEN' });
  });

  it("lets a history principal run Atlas's main load, which leaves the Timeline kinds out", () => {
    const args = {
      input: {
        includeTypes: ['event'],
        hasLocation: true,
        excludeEventTypes: ['visit', 'travel', 'journey'],
      },
    };

    expect(() =>
      enforceApiKeyScopes(historyRoute, graphqlContext(ATLAS_HISTORY, 'search', args), request()),
    ).not.toThrow();
  });

  it('refuses it a field outside the list, at any depth', () => {
    const source = 'query { event(id: "e") { id participants { totalCount } } }';

    expect(() =>
      enforceApiKeyScopes(historyRoute, graphqlContext(source, 'event', { id: 'e' }), request()),
    ).toThrow(ForbiddenException);
  });

  it('refuses it a search that is not held to located things', () => {
    const source = 'query { search(input: { startTime: "2026-12-01" }) { totalCount } }';

    expect(() =>
      enforceApiKeyScopes(
        historyRoute,
        graphqlContext(source, 'search', { input: { startTime: '2026-12-01' } }),
        request(),
      ),
    ).toThrow(/location/);
  });

  it('refuses it a located search by who was there, wildcards and all, with a 403', () => {
    const source = 'query { search(input: { hasLocation: true, people: ["%"] }) { totalCount } }';
    const call = () =>
      enforceApiKeyScopes(
        historyRoute,
        graphqlContext(source, 'search', { input: { hasLocation: true, people: ['%'] } }),
        request(),
      );

    expect(call).toThrow(ForbiddenException);
    expect(call).toThrow(/not by SearchInput\.people/);
  });

  it('refuses it a count of days by tag', () => {
    const source =
      'query { activityTimeline(start: "2026-11-01", end: "2026-11-30", filters: { includeTypes: ["event"], tags: ["%"] }) { date count } }';
    const args = {
      start: '2026-11-01',
      end: '2026-11-30',
      filters: { includeTypes: ['event'], tags: ['%'] },
    };

    expect(() =>
      enforceApiKeyScopes(historyRoute, graphqlContext(source, 'activityTimeline', args), request()),
    ).toThrow(/not by ActivityTimelineFiltersInput\.tags/);
  });

  it('leaves every other principal alone', () => {
    const source = 'query { event(id: "e") { id participants { totalCount } } }';
    const context = graphqlContext(source, 'event', { id: 'e' });

    // A session or full-authority bearer, and a key with another scope on a route that grants it.
    expect(() => enforceApiKeyScopes(historyRoute, context, asRequest({}))).not.toThrow();
    expect(() =>
      enforceApiKeyScopes(
        { getAllAndOverride: jest.fn(() => ['memory']) } as unknown as Reflector,
        context,
        asRequest({ apiKeyScopes: ['memory'] }),
      ),
    ).not.toThrow();
  });

  it('adds nothing outside GraphQL, where the route scope already decided', () => {
    expect(() => enforceHistoryScope({ getType: () => 'http' } as unknown as ExecutionContext)).not.toThrow();
  });
});
