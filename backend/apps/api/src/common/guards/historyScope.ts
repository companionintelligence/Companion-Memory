import { type ExecutionContext, ForbiddenException } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import {
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLResolveInfo,
  Kind,
  type OperationDefinitionNode,
  TypeInfo,
  visit,
  visitWithTypeInfo,
} from 'graphql';

/**
 * Every GraphQL field a `history`-scoped caller may select, as `Type.field`, at any depth.
 *
 * The `history` scope (`HISTORY_SCOPE`) is what a device app's Portal token gets: Companion Compass
 * showing the person's history on a headset or a phone. `RequireScopes(HISTORY_SCOPE)` opens the
 * root queries below, but GraphQL guards run only on root fields, and the `@ResolveField`s under
 * them run unguarded. Without this list, `event` would lead to its participants (people, their
 * addresses and message counts), its contents and tags, and a tag's `entities` to threads and
 * their messages. So a request from such a caller is refused unless every field it selects, in the
 * operation and in every fragment, is listed here.
 *
 * What it allows, and nothing else:
 * - `search` (only with `hasLocation: true`, see {@link historyArgumentRefusal}) and `events` /
 *   `event`: events with their time, place, source and media links, without description,
 *   metadata, people, contents or tags;
 * - `activityTimeline`: counts per day, of events only;
 * - `places`, `place`, `placesNear`, `placesContaining`, `knownPlaces`: where places are, their
 *   visit statistics and parents, without free-form properties, tags or relationships;
 * - `positionTrack` / `positionTrackExtent`: the location trail;
 * - `refreshMediaUrls`: re-signing the media links the fields above returned.
 *
 * `__typename` is allowed everywhere; introspection (`__schema`, `__type`) is not.
 */
export const HISTORY_GRAPHQL_FIELDS: ReadonlySet<string> = new Set([
  // Root queries. Each resolver method also grants HISTORY_SCOPE with the RequireScopes decorator.
  'Query.search',
  'Query.activityTimeline',
  'Query.events',
  'Query.event',
  'Query.places',
  'Query.place',
  'Query.placesNear',
  'Query.placesContaining',
  'Query.knownPlaces',
  'Query.positionTrack',
  'Query.positionTrackExtent',
  'Query.refreshMediaUrls',

  // Paging.
  'PageInfo.startCursor',
  'PageInfo.endCursor',
  'PageInfo.hasNextPage',
  'PageInfo.hasPreviousPage',

  // search: located events only (the union's other members are never listed).
  'SearchResultConnection.edges',
  'SearchResultConnection.pageInfo',
  'SearchResultConnection.totalCount',
  'SearchResultConnection.nameSortCutShort',
  'SearchResultEdge.cursor',
  'SearchResultEdge.node',

  // events / event.
  'EventConnection.edges',
  'EventConnection.pageInfo',
  'EventConnection.totalCount',
  'EventEdge.cursor',
  'EventEdge.node',
  'EventType.id',
  'EventType.title',
  'EventType.startTime',
  'EventType.endTime',
  'EventType.isAllDay',
  'EventType.durationMinutes',
  'EventType.timePrecision',
  'EventType.timeSource',
  'EventType.eventType',
  'EventType.category',
  'EventType.status',
  'EventType.sourceSystem',
  'EventType.sourceType',
  'EventType.locationName',
  'EventType.locationCoordinates',
  'EventType.locationEntityId',
  'EventType.location',
  'EventType.previewUrl',
  'EventType.mediaUrl',
  'EventType.mediaContentType',
  'EventType.mediaWidth',
  'EventType.mediaHeight',
  'EventType.mediaSize',
  'EventType.playbackUrl',
  'EventType.playbackContentType',

  // activityTimeline.
  'ActivityBucketType.date',
  'ActivityBucketType.count',

  // Places.
  'PlaceConnection.edges',
  'PlaceConnection.pageInfo',
  'PlaceConnection.totalCount',
  'PlaceEdge.cursor',
  'PlaceEdge.node',
  'PlaceNearType.distanceMeters',
  'PlaceNearType.place',
  'PlaceType.id',
  'PlaceType.name',
  'PlaceType.type',
  'PlaceType.placeKind',
  'PlaceType.entityType',
  'PlaceType.latitude',
  'PlaceType.longitude',
  'PlaceType.geolocation',
  'PlaceType.geoFormat',
  'PlaceType.boundary',
  'PlaceType.locationBoundary',
  'PlaceType.estimated',
  'PlaceType.tracked',
  'PlaceType.appearedAt',
  'PlaceType.parentId',
  'PlaceType.parent',
  'PlaceType.visitStats',
  'PlaceVisitStatsType.firstVisitAt',
  'PlaceVisitStatsType.lastVisitAt',
  'PlaceVisitStatsType.status',
  'PlaceVisitStatsType.visitCount',
  'KnownPlaceType.id',
  'KnownPlaceType.kind',
  'KnownPlaceType.label',
  'KnownPlaceType.coordinates',
  'KnownPlaceType.locationId',
  'KnownPlaceCoordinates.lat',
  'KnownPlaceCoordinates.lng',

  // The location trail.
  'PositionTrackType.points',
  'PositionTrackType.bucketSeconds',
  'PositionTrackType.endCursor',
  'PositionTrackType.hasNextPage',
  'PositionTrackType.totalCount',
  'PositionPointType.latitude',
  'PositionPointType.longitude',
  'PositionPointType.startTime',
  'PositionPointType.endTime',
  'PositionPointType.fixCount',
  'PositionPointType.activityType',
  'PositionPointType.cursor',
  'PositionTrackExtentType.start',
  'PositionTrackExtentType.end',
  'PositionTrackExtentType.count',
]);

/** The parts of a resolve info this check reads. */
export type HistoryDocument = Pick<GraphQLResolveInfo, 'schema' | 'operation' | 'fragments'>;

/**
 * The `Type.field` coordinates a request selects that a `history`-scoped caller may not, in the
 * operation and in every fragment it defines, or `<operation> operations` for anything but a
 * query. Empty when the request may run.
 */
export function historyDocumentRefusals(document: HistoryDocument): string[] {
  const refused = new Set<string>();

  if (document.operation.operation !== 'query') {
    refused.add(`${document.operation.operation} operations`);
  }

  const typeInfo = new TypeInfo(document.schema);
  const definitions: (OperationDefinitionNode | FragmentDefinitionNode)[] = [
    document.operation,
    ...Object.values(document.fragments),
  ];
  const whole: DocumentNode = { kind: Kind.DOCUMENT, definitions };

  visit(
    whole,
    visitWithTypeInfo(typeInfo, {
      Field(node) {
        const field = node.name.value;

        if (field === '__typename') {
          return;
        }

        const coordinate = `${typeInfo.getParentType()?.name ?? '?'}.${field}`;

        if (!HISTORY_GRAPHQL_FIELDS.has(coordinate)) {
          refused.add(coordinate);
        }
      },
    }),
  );

  return [...refused];
}

/**
 * What a `history`-scoped caller's arguments to a root query must say, or null when they may run:
 *
 * - `search` must ask for located things only (`hasLocation: true`), which also keeps its results
 *   to events, and must not run someone's shared saved search (`shareToken`), which ignores the
 *   caller's filters;
 * - `activityTimeline` must count events only (`filters.includeTypes: ["event"]`): its default
 *   counts every kind, messages included.
 */
export function historyArgumentRefusal(fieldName: string, args: Record<string, unknown>): string | null {
  if (fieldName === 'search') {
    const input = (args.input ?? {}) as { hasLocation?: unknown; shareToken?: unknown };

    if (input.shareToken != null && input.shareToken !== '') {
      return 'This sign-in cannot open a shared search';
    }

    if (input.hasLocation !== true) {
      return 'This sign-in can search only for things with a location: set hasLocation to true';
    }
  }

  if (fieldName === 'activityTimeline') {
    const filters = (args.filters ?? {}) as { includeTypes?: unknown };
    const types = Array.isArray(filters.includeTypes) ? filters.includeTypes : [];

    if (types.length !== 1 || types[0] !== 'event') {
      return 'This sign-in can count events only: set filters.includeTypes to ["event"]';
    }
  }

  return null;
}

/**
 * Holds a `history`-scoped caller's GraphQL request to {@link HISTORY_GRAPHQL_FIELDS} and
 * {@link historyArgumentRefusal}; 403 otherwise. Run by `enforceApiKeyScopes` once the root field
 * has been found to grant the scope. Not a GraphQL request: nothing to add, the scope check has
 * already decided.
 */
export function enforceHistoryScope(context: ExecutionContext): void {
  if (context.getType<string>() !== 'graphql') {
    return;
  }

  const gql = GqlExecutionContext.create(context);
  const info = gql.getInfo<GraphQLResolveInfo | undefined>();

  if (!info?.schema || !info.operation) {
    throw new ForbiddenException('This sign-in can only read history, places and photos');
  }

  const refused = historyDocumentRefusals(info);

  if (refused.length > 0) {
    throw new ForbiddenException(
      `This sign-in can only read history, places and photos, not ${refused.slice(0, 5).join(', ')}`,
    );
  }

  const argumentRefusal = historyArgumentRefusal(
    info.fieldName,
    gql.getArgs<Record<string, unknown>>() ?? {},
  );

  if (argumentRefusal) {
    throw new ForbiddenException(argumentRefusal);
  }
}
