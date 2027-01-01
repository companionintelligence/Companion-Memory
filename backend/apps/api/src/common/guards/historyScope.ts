import { type ExecutionContext, ForbiddenException } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import {
  type DocumentNode,
  type FragmentDefinitionNode,
  getNamedType,
  type GraphQLInputType,
  type GraphQLResolveInfo,
  type GraphQLSchema,
  isInputObjectType,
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
 * - `search` (only with the inputs {@link HISTORY_GRAPHQL_ARGUMENTS} lists, and `hasLocation:
 *   true`, see {@link historyArgumentRefusal}) and `events` / `event`: events with their time,
 *   place, source and media links, without description, metadata, people, contents or tags;
 * - `mapPins`: the same located events as `search` finds, held to the same inputs and rules, as
 *   map markers (a point, a title, the time, kind and place name, all fields of an event above);
 * - `eventTypes`: the kinds of event the person has, which `events` already shows one at a time;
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
  'Query.mapPins',
  'Query.activityTimeline',
  'Query.events',
  'Query.event',
  'Query.eventTypes',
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

  // mapPins: a located event as a marker, and how much of the matching set came back.
  'MapPinsType.pins',
  'MapPinsType.totalCount',
  'MapPinsType.truncated',
  'MapPinType.id',
  'MapPinType.title',
  'MapPinType.latitude',
  'MapPinType.longitude',
  'MapPinType.startTime',
  'MapPinType.endTime',
  'MapPinType.eventType',
  'MapPinType.locationName',
  'MapPinType.timeSource',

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

/**
 * Every input a `history`-scoped caller may set, as a schema coordinate: `Query.field(argument:)`
 * for an argument of a root query, `Input.field` for a field of an input object. A request that
 * sets any other input is refused, even when it sets it to null.
 *
 * {@link HISTORY_GRAPHQL_FIELDS} decides what a request may select, but a filter reads too: the
 * rows it lets through say what matched. `search` takes `people` (participant and organizer names,
 * matched with `ILIKE '%…%'`, so `%` and `_` are wildcards), `tags`, and `query`, `semantic` and
 * `prefix`, which run the search index over an event's description and camera details and over the
 * file and content rows of its media. `activityTimeline` takes the same filters and counts what
 * they match per day. One value at a time, they would spell out participants, tags and the words
 * of descriptions, none of which the caller may select.
 *
 * So the list names only inputs that match on what the caller may select anyway, and on `search`,
 * `mapPins` and `activityTimeline` only those Companion Compass uses (companion-unity's
 * `MemoryHistory.cs` and `CiServerMemories.cs`) and Atlas uses (CI-Spatial-Atlas's
 * `packages/story-schema/src/memory.ts`):
 * - `search`: located events (`hasLocation`, `includeTypes`, whose values
 *   {@link historyArgumentRefusal} checks) in a box (`bbox`), a time range (`startTime`,
 *   `endTime`) and kinds (`eventTypes`, or `excludeEventTypes` to leave kinds out: both match on
 *   `EventType.eventType`, which the caller may select), paged (`first`, `after`) and sorted
 *   (`sortBy`, `sortOrder`); and `places`, which matches the event's location name and its place's
 *   name, both fields the caller may select, so its wildcards reach nothing more;
 * - `mapPins`: how many pins (`limit`), and a `SearchInput` like `search`'s, held to the same
 *   fields because the list names an input object's fields, not the query that takes it. Compass
 *   sets `bbox`, `hasLocation`, `startTime`, `endTime` and `eventTypes`; `mapPins` runs the same
 *   SQL filters as `search` for `places`, and ignores paging and sorting. Its free text and tags
 *   (`query`, `semantic`, `prefix`, `tags`) and `people` are refused as on `search`;
 * - `activityTimeline`: a range of days, counting events (`filters.includeTypes`);
 * - every argument of the other root queries, none of which filters on anything the caller may
 *   not select (`places(query:)` matches a place's name).
 *
 * No field below the root that {@link HISTORY_GRAPHQL_FIELDS} lists takes an argument, so a root
 * query's own arguments are all the inputs a request has.
 */
export const HISTORY_GRAPHQL_ARGUMENTS: ReadonlySet<string> = new Set([
  // search: located events in a box, a time range and kinds (in or out), by place name, paged and sorted.
  'Query.search(input:)',
  'SearchInput.hasLocation',
  'SearchInput.includeTypes',
  'SearchInput.bbox',
  'SearchInput.startTime',
  'SearchInput.endTime',
  'SearchInput.eventTypes',
  'SearchInput.excludeEventTypes',
  'SearchInput.places',
  'SearchInput.first',
  'SearchInput.after',
  'SearchInput.sortBy',
  'SearchInput.sortOrder',

  // mapPins: the same SearchInput as search, and how many pins.
  'Query.mapPins(input:)',
  'Query.mapPins(limit:)',

  // activityTimeline: events counted per day.
  'Query.activityTimeline(start:)',
  'Query.activityTimeline(end:)',
  'Query.activityTimeline(filters:)',
  'ActivityTimelineFiltersInput.includeTypes',

  // events / event.
  'Query.events(first:)',
  'Query.events(after:)',
  'Query.events(last:)',
  'Query.events(before:)',
  'Query.event(id:)',

  // Places.
  'Query.places(first:)',
  'Query.places(after:)',
  'Query.places(last:)',
  'Query.places(before:)',
  'Query.places(query:)',
  'Query.place(id:)',
  'Query.placesNear(latitude:)',
  'Query.placesNear(longitude:)',
  'Query.placesNear(radiusMeters:)',
  'Query.placesNear(limit:)',
  'Query.placesContaining(latitude:)',
  'Query.placesContaining(longitude:)',
  'Query.placesContaining(limit:)',
  'Query.knownPlaces(kind:)',

  // The location trail.
  'Query.positionTrack(input:)',
  'Query.positionTrackExtent(input:)',
  'PositionTrackInput.startTime',
  'PositionTrackInput.endTime',
  'PositionTrackInput.bbox',
  'PositionTrackInput.maxPoints',
  'PositionTrackInput.first',
  'PositionTrackInput.after',

  // Re-signing media links.
  'Query.refreshMediaUrls(urls:)',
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
 * The inputs a call to the root query `fieldName` sets that {@link HISTORY_GRAPHQL_ARGUMENTS} does
 * not list, as coordinates: its arguments, and the fields of the input objects among them, at any
 * depth. `args` are the call's arguments as its resolver gets them, variables already in place. An
 * input left out is not set; one sent as null is. Empty when the call may run.
 */
export function historyInputRefusals(
  schema: GraphQLSchema,
  fieldName: string,
  args: Record<string, unknown>,
): string[] {
  const refused = new Set<string>();
  const field = schema.getQueryType()?.getFields()[fieldName];

  for (const [name, value] of Object.entries(args)) {
    if (value === undefined) {
      continue;
    }

    const coordinate = `Query.${fieldName}(${name}:)`;
    const argument = field?.args.find((candidate) => candidate.name === name);

    if (!argument || !HISTORY_GRAPHQL_ARGUMENTS.has(coordinate)) {
      refused.add(coordinate);
    } else {
      collectInputRefusals(argument.type, value, refused);
    }
  }

  return [...refused];
}

/** Adds to `refused` every field `value`, an input of `type`, sets that the list does not name. */
function collectInputRefusals(type: GraphQLInputType, value: unknown, refused: Set<string>): void {
  const named = getNamedType(type);

  if (!isInputObjectType(named) || value === null || typeof value !== 'object') {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectInputRefusals(named, item, refused);
    }

    return;
  }

  const fields = named.getFields();

  for (const [name, fieldValue] of Object.entries(value)) {
    if (fieldValue === undefined) {
      continue;
    }

    const coordinate = `${named.name}.${name}`;
    const inputField = Object.hasOwn(fields, name) ? fields[name] : undefined;

    if (!inputField || !HISTORY_GRAPHQL_ARGUMENTS.has(coordinate)) {
      refused.add(coordinate);
    } else {
      collectInputRefusals(inputField.type, fieldValue, refused);
    }
  }
}

/** Whether a list of kinds names events and nothing else. */
const isEventsOnly = (types: unknown): boolean =>
  Array.isArray(types) && types.length === 1 && types[0] === 'event';

/**
 * What the inputs {@link HISTORY_GRAPHQL_ARGUMENTS} lets a `history`-scoped caller set must say, or
 * null when they may run:
 *
 * - `search` must ask for located things only (`hasLocation: true`), which also keeps its results
 *   to events, and may name no other kind (`includeTypes` left out, or `["event"]`);
 * - `mapPins` is held to the same, so its `SearchInput` means what it means on `search`. Its
 *   resolver returns located events whatever it is sent; the rule keeps the request saying so too,
 *   should the resolver change. Compass already sends `hasLocation: true` and no `includeTypes`;
 * - `activityTimeline` must count events only (`filters.includeTypes: ["event"]`): its default
 *   counts every kind, messages included.
 */
export function historyArgumentRefusal(fieldName: string, args: Record<string, unknown>): string | null {
  if (fieldName === 'search' || fieldName === 'mapPins') {
    const input = (args.input ?? {}) as { hasLocation?: unknown; includeTypes?: unknown };

    if (input.hasLocation !== true) {
      return 'This sign-in can search only for things with a location: set hasLocation to true';
    }

    if (input.includeTypes != null && !isEventsOnly(input.includeTypes)) {
      return 'This sign-in can search events only: leave out includeTypes or set it to ["event"]';
    }
  }

  if (fieldName === 'activityTimeline') {
    const filters = (args.filters ?? {}) as { includeTypes?: unknown };

    if (!isEventsOnly(filters.includeTypes)) {
      return 'This sign-in can count events only: set filters.includeTypes to ["event"]';
    }
  }

  return null;
}

/**
 * Holds a `history`-scoped caller's GraphQL request to {@link HISTORY_GRAPHQL_FIELDS},
 * {@link HISTORY_GRAPHQL_ARGUMENTS} and {@link historyArgumentRefusal}; 403 otherwise. Run by
 * `enforceApiKeyScopes` once the root field has been found to grant the scope. Not a GraphQL
 * request: nothing to add, the scope check has already decided.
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

  const args = gql.getArgs<Record<string, unknown>>() ?? {};
  const unlisted = historyInputRefusals(info.schema, info.fieldName, args);

  if (unlisted.length > 0) {
    throw new ForbiddenException(
      `This sign-in can narrow history only by area, place name, time and kind, not by ${unlisted.slice(0, 5).join(', ')}`,
    );
  }

  const argumentRefusal = historyArgumentRefusal(info.fieldName, args);

  if (argumentRefusal) {
    throw new ForbiddenException(argumentRefusal);
  }
}
