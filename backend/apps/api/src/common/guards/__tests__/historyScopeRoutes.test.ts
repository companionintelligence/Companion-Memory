import 'reflect-metadata';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { buildSchema, type FragmentDefinitionNode, Kind, type OperationDefinitionNode, parse } from 'graphql';

import {
  HISTORY_SCOPE,
  READ_CAPABILITY,
  REQUIRE_CAPABILITY_KEY,
  REQUIRE_SCOPES_KEY,
} from '@ci/common/decorators';

import { ActivityResolver } from '../../../domains/graphql/resolvers/ActivityResolver';
import { EventResolver } from '../../../domains/graphql/resolvers/EventResolver';
import { FileResolver } from '../../../domains/graphql/resolvers/FileResolver';
import { KnownPlacesResolver } from '../../../domains/graphql/resolvers/KnownPlacesResolver';
import { PlaceResolver } from '../../../domains/graphql/resolvers/PlaceResolver';
import { PositionResolver } from '../../../domains/graphql/resolvers/PositionResolver';
import { SearchResolver } from '../../../domains/graphql/resolvers/SearchResolver';
import { HISTORY_GRAPHQL_FIELDS } from '../historyScope';
import { JwtOrApiKeyAuthGuard } from '../JwtOrApiKeyAuthGuard';
import type { PortalPrincipal, PortalTokenVerifier } from '../PortalTokenVerifier';

type ResolverClass = new (...args: never[]) => object;

const handlerOf = (resolver: ResolverClass, method: string) =>
  (resolver.prototype as Record<string, unknown>)[method] as (...args: unknown[]) => unknown;

/** The root queries a device app's token may run, and the resolver method behind each. */
const HISTORY_QUERIES: [ResolverClass, string][] = [
  [SearchResolver, 'search'],
  [ActivityResolver, 'activityTimeline'],
  [EventResolver, 'events'],
  [EventResolver, 'event'],
  [PlaceResolver, 'places'],
  [PlaceResolver, 'place'],
  [PlaceResolver, 'placesNear'],
  [PlaceResolver, 'placesContaining'],
  [KnownPlacesResolver, 'knownPlaces'],
  [PositionResolver, 'positionTrack'],
  [PositionResolver, 'positionTrackExtent'],
  [FileResolver, 'refreshMediaUrls'],
];

/**
 * A device app's Portal token (Companion Compass on a headset) holds the `history` scope at
 * `read`. These resolver methods grant it, each declaring `read`; nothing else on the same
 * resolvers does, and the root fields they answer are exactly the ones historyScope.ts lists.
 */
describe('the queries that grant the history scope', () => {
  it.each(HISTORY_QUERIES.map(([resolver, method]) => [resolver.name, method, resolver] as const))(
    '%s.%s grants it, at read',
    (_name, method, resolver) => {
      expect(Reflect.getMetadata(REQUIRE_SCOPES_KEY, handlerOf(resolver, method))).toEqual([HISTORY_SCOPE]);
      expect(Reflect.getMetadata(REQUIRE_CAPABILITY_KEY, handlerOf(resolver, method))).toBe(READ_CAPABILITY);
    },
  );

  it('and no other method of those resolvers does', () => {
    const granting = new Set(HISTORY_QUERIES.map(([resolver, method]) => `${resolver.name}.${method}`));
    const others = [...new Set(HISTORY_QUERIES.map(([resolver]) => resolver))].flatMap((resolver) =>
      Object.getOwnPropertyNames(resolver.prototype)
        .filter((method) => method !== 'constructor' && !granting.has(`${resolver.name}.${method}`))
        .filter((method) => {
          const scopes = Reflect.getMetadata(REQUIRE_SCOPES_KEY, handlerOf(resolver, method) as object) as
            string[] | undefined;

          return scopes?.includes(HISTORY_SCOPE) ?? false;
        })
        .map((method) => `${resolver.name}.${method}`),
    );

    expect(others).toEqual([]);
  });

  it('answers exactly the root fields historyScope.ts lets through', () => {
    const roots = [...HISTORY_GRAPHQL_FIELDS]
      .filter((coordinate) => coordinate.startsWith('Query.'))
      .map((coordinate) => coordinate.slice('Query.'.length));

    expect(roots.sort()).toEqual(HISTORY_QUERIES.map(([, method]) => method).sort());
  });
});

/**
 * The whole chain at the guard, as a GraphQL root field sees it: the verifier hands back a
 * device app's principal, and the guard holds it to the scope, then to the fields.
 */
describe('JwtOrApiKeyAuthGuard with a device app token', () => {
  const schema = buildSchema(
    readFileSync(resolve(__dirname, '../../../domains/graphql/__generated__/schema.graphql'), 'utf8'),
  );
  const devicePrincipal: PortalPrincipal = {
    user: { id: 'owner', role: 'admin' },
    limits: { scopes: [HISTORY_SCOPE], capability: READ_CAPABILITY },
    credentialRoutes: false,
    admin: false,
  };
  const guard = () =>
    new JwtOrApiKeyAuthGuard(
      {
        enabled: true,
        verifyAndProvision: jest.fn().mockResolvedValue(devicePrincipal),
        verifyClaims: jest.fn(),
      } as PortalTokenVerifier,
      new Reflector(),
    );

  /** The root field `method` of `resolver`, answering `source`, as the guard sees it. */
  function rootField(resolver: ResolverClass, method: string, source: string, args: Record<string, unknown>) {
    const document = parse(source);
    const operation = document.definitions.find(
      (definition): definition is OperationDefinitionNode => definition.kind === Kind.OPERATION_DEFINITION,
    )!;
    const fragments = Object.fromEntries(
      document.definitions
        .filter(
          (definition): definition is FragmentDefinitionNode => definition.kind === Kind.FRAGMENT_DEFINITION,
        )
        .map((fragment) => [fragment.name.value, fragment]),
    );
    const req: Record<string, unknown> = { headers: { authorization: 'Bearer device-token' } };
    const context = {
      getType: () => 'graphql',
      getArgs: () => [{}, args, { req }, { schema, operation, fragments, fieldName: method }],
      getClass: () => resolver,
      getHandler: () => handlerOf(resolver, method),
    } as unknown as ExecutionContext;

    return { context, req };
  }

  it('lets it read an event card with its photo', async () => {
    const { context, req } = rootField(
      EventResolver,
      'event',
      'query { event(id: "e") { id title startTime locationName previewUrl mediaUrl } }',
      { id: 'e' },
    );

    await expect(guard().canActivate(context)).resolves.toBe(true);
    expect(req.apiKeyScopes).toEqual([HISTORY_SCOPE]);
    expect(req.apiKeyCapability).toBe(READ_CAPABILITY);
  });

  it('refuses it the people at that event, though the root field is one it may run', async () => {
    const { context } = rootField(
      EventResolver,
      'event',
      'query { event(id: "e") { id participants { edges { node { id } } } } }',
      { id: 'e' },
    );

    await expect(guard().canActivate(context)).rejects.toThrow(ForbiddenException);
  });

  it('refuses it a root query that does not grant the scope', async () => {
    const { context } = rootField(EventResolver, 'eventsInRange', 'query { event(id: "e") { id } }', {});

    await expect(guard().canActivate(context)).rejects.toThrow(ForbiddenException);
  });

  it('refuses it a search for things without a location', async () => {
    const { context } = rootField(
      SearchResolver,
      'search',
      'query { search(input: { startTime: "2026-12-01" }) { totalCount } }',
      {
        input: { startTime: '2026-12-01' },
      },
    );

    await expect(guard().canActivate(context)).rejects.toThrow(/location/);
  });

  it('refuses it a search by words, though it asks for located things: they reach descriptions', async () => {
    const { context } = rootField(
      SearchResolver,
      'search',
      'query { search(input: { hasLocation: true, query: "x" }) { totalCount } }',
      {
        input: { hasLocation: true, query: 'x' },
      },
    );

    await expect(guard().canActivate(context)).rejects.toThrow(/not by SearchInput\.query/);
  });
});
