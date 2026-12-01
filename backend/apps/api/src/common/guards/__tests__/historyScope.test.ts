import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { type ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import {
  buildSchema,
  type FragmentDefinitionNode,
  getNamedType,
  type GraphQLSchema,
  isObjectType,
  Kind,
  type OperationDefinitionNode,
  parse,
  validate,
} from 'graphql';

import { HISTORY_SCOPE, REQUIRE_SCOPES_KEY } from '@ci/common/decorators';

import { type ApiKeyScopedRequest, enforceApiKeyScopes } from '../apiKeyScopeEnforcement';
import {
  enforceHistoryScope,
  HISTORY_GRAPHQL_FIELDS,
  type HistoryDocument,
  historyArgumentRefusal,
  historyDocumentRefusals,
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
        'Query.events',
        'Query.knownPlaces',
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
    ['map pins', 'query { mapPins(input: {}) { totalCount } }', 'Query.mapPins'],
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

describe('historyArgumentRefusal', () => {
  it('lets search run only for located things, and never a shared search', () => {
    expect(historyArgumentRefusal('search', { input: { hasLocation: true, bbox: [0, 0, 1, 1] } })).toBeNull();
    expect(historyArgumentRefusal('search', { input: {} })).toMatch(/location/);
    expect(historyArgumentRefusal('search', { input: { hasLocation: false } })).toMatch(/location/);
    expect(historyArgumentRefusal('search', { input: { query: 'party' } })).toMatch(/location/);
    expect(historyArgumentRefusal('search', { input: { hasLocation: true, shareToken: 'tok' } })).toMatch(
      /shared search/,
    );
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

  it('refuses it a field outside the list, at any depth', () => {
    const source = 'query { event(id: "e") { id participants { totalCount } } }';

    expect(() =>
      enforceApiKeyScopes(historyRoute, graphqlContext(source, 'event', { id: 'e' }), request()),
    ).toThrow(ForbiddenException);
  });

  it('refuses it a search that is not held to located things', () => {
    const source = 'query { search(input: { query: "x" }) { totalCount } }';

    expect(() =>
      enforceApiKeyScopes(
        historyRoute,
        graphqlContext(source, 'search', { input: { query: 'x' } }),
        request(),
      ),
    ).toThrow(/location/);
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
