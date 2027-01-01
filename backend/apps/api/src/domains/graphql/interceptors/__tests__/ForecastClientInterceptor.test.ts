import { type ExecutionContext, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA, INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { firstValueFrom, of } from 'rxjs';

import { ContextService } from '@ci/common/context';
import { type ApiKeyScopedRequest, JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { enforceApiKeyAuthority } from '@ci/common/guards/apiKeyScopeEnforcement';

import { BranchialResolver } from '../../resolvers/BranchialResolver';
import { ForageResolver } from '../../resolvers/ForageResolver';
import { ForecastResolver } from '../../resolvers/ForecastResolver';
import { ForecastClientInterceptor } from '../ForecastClientInterceptor';

const userId = 'alice';
const key = { apiKeyId: 'delegated', apiKeyScopes: [], apiKeyCapability: 'read' as const };
const session = { ...key, apiKeyManagedBy: 'sign_in' as const, apiKeyCapability: 'full' as const };

function context(req: Partial<ApiKeyScopedRequest>, mutation = false): ExecutionContext {
  return {
    getType: () => 'graphql',
    getArgs: () => [{}, {}, { req }, { operation: { operation: mutation ? 'mutation' : 'query' } }],
    getClass: () => ForecastResolver,
    getHandler: () =>
      mutation ? ForecastResolver.prototype.triggerHbpe : ForecastResolver.prototype.forecast,
  } as unknown as ExecutionContext;
}

function setup(allowed = false, share = allowed) {
  const access = {
    allows: jest.fn().mockResolvedValue(allowed),
    markShared: jest.fn().mockResolvedValue(share),
  };
  const interceptor = new ForecastClientInterceptor(access as never);
  const next = { handle: jest.fn(() => of({ data: 'forecast' })) };
  const run = (req: Partial<ApiKeyScopedRequest>) =>
    ContextService.run({ traceId: 'test', userId }, async () =>
      firstValueFrom(await interceptor.intercept(context(req), next)),
    );

  return { access, next, run };
}

describe('GraphQL forecast clients', () => {
  it.each([ForecastResolver, BranchialResolver, ForageResolver])(
    'preserves the auth guard and adds a consent check to %p',
    (resolver) => {
      expect(Reflect.getMetadata(GUARDS_METADATA, resolver)).toContain(JwtOrApiKeyAuthGuard);
      expect(Reflect.getMetadata(INTERCEPTORS_METADATA, resolver)).toContain(ForecastClientInterceptor);
    },
  );

  it('scope-limited keys still cannot read and read-only keys still cannot mutate', () => {
    const scopes = { ...key, apiKeyScopes: ['memory'] } as unknown as ApiKeyScopedRequest;
    const read = key as unknown as ApiKeyScopedRequest;
    const reflector = new Reflector();
    expect(() => enforceApiKeyAuthority(reflector, context(scopes), scopes)).toThrow(ForbiddenException);
    expect(() => enforceApiKeyAuthority(reflector, context(read, true), read)).toThrow(ForbiddenException);
    // Empty scope allows a query through the existing guard. It still needs consent.
    expect(() => enforceApiKeyAuthority(reflector, context(read), read)).not.toThrow();
  });

  it.each([
    key,
    { ...key, apiKeyCapability: 'full' as const, apiKeyManagedBy: 'connect' as const },
    { ...key, apiKeyManagedBy: 'sign_in' as const },
    { ...key, apiKeyName: 'phone' },
  ])('blocks delegated reads before looking up any results for %p', async (req) => {
    const { run, next } = setup();
    await expect(run(req)).rejects.toBeInstanceOf(ForbiddenException);
    expect(next.handle).not.toHaveBeenCalled();
  });

  it.each([{}, session])(
    'retains personal timeline access for a session or full signed-in device',
    async (req) => {
      const { access, run } = setup();
      await expect(run(req)).resolves.toEqual({ data: 'forecast' });
      expect(access.markShared).not.toHaveBeenCalled();
    },
  );

  it('reports only the authenticated recipient and suppresses results after revocation', async () => {
    const { access, run } = setup(true);
    await expect(run(key)).resolves.toEqual({ data: 'forecast' });
    expect(access.markShared).toHaveBeenCalledWith(userId, 'API client');
    await expect(setup(true, false).run(key)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
