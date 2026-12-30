import { READ_CAPABILITY, REQUIRE_CAPABILITY_KEY } from '@ci/common/decorators';
import type { EmbeddingGenerationService } from '@ci/common/embeddings';
import { ApplianceAdminGuard, JwtOrApiKeyAuthGuard } from '@ci/common/guards';

import type { LlmEndpointService } from '../../services/LlmEndpointService';
import { LlmEndpointController } from '../LlmEndpointController';

/**
 * Pins the administrator gate on routes that change something for EVERY user of
 * the appliance, read via Nest's decorator metadata like
 * `events/__tests__/jobsControllerGating.spec.ts`: the assertion is on what the
 * controller DECLARES, so a refactor that drops a `@UseGuards` fails here
 * without a running app. Kept per domain — the dependency rules forbid a spec
 * in one domain importing another domain's controller.
 */
const GUARDS_METADATA = '__guards__';
const PATH_METADATA = 'path';

function guardsOn(controller: abstract new (...args: never[]) => unknown, method: string): unknown[] {
  const handler = (controller.prototype as Record<string, unknown>)[method] as object;
  // Guards against asserting on a helper that is not a route at all.
  expect(Reflect.getMetadata(PATH_METADATA, handler)).toBeDefined();

  return (Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[] | undefined) ?? [];
}

describe('LlmEndpointController — repointing the endpoint is administrator-only', () => {
  it('PATCH carries the admin guard after the auth guard; the reads do not', () => {
    // There is ONE inference endpoint per appliance: every user's prompts and the
    // stored bearer follow it. Any signed-in account could repoint it before this.
    const update = guardsOn(LlmEndpointController, 'updateEndpoint');
    expect(update).toContain(JwtOrApiKeyAuthGuard);
    expect(update).toContain(ApplianceAdminGuard);
    // Order matters: the auth guard must populate request.user before the admin guard reads it.
    expect(update.indexOf(JwtOrApiKeyAuthGuard)).toBeLessThan(update.indexOf(ApplianceAdminGuard));

    for (const method of ['getEndpoint', 'preflightEndpoint', 'getDestinations']) {
      expect(guardsOn(LlmEndpointController, method)).toContain(JwtOrApiKeyAuthGuard);
      expect(guardsOn(LlmEndpointController, method)).not.toContain(ApplianceAdminGuard);
    }
  });
});

describe('GET /llm/destinations', () => {
  const admin = { user: { role: 'admin' } };
  const controller = (url: string, pinned = false) =>
    new LlmEndpointController(
      {
        getOpenAiDriver: () => ({ baseUrl: url, apiKey: 'private' }),
        getOllamaHost: () => 'http://fallback.test:11434/hidden',
        getView: () => ({ locked: true }),
      } as unknown as LlmEndpointService,
      {
        peekDestination: () =>
          pinned
            ? { source: 'pinned', url: 'https://user:pass@embed.test:444/hidden?k=x#part' }
            : { source: 'unresolved', url: null },
      } as unknown as EmbeddingGenerationService,
    );

  it('allows read access and reveals only server origins, never bearer, path, credentials or query', () => {
    const handler = LlmEndpointController.prototype.getDestinations;
    expect(Reflect.getMetadata(REQUIRE_CAPABILITY_KEY, handler)).toBe(READ_CAPABILITY);
    const result = controller('https://user:pass@chat.test/private/v1?secret=1#hash', true).getDestinations(
      admin,
    );

    expect(result).toEqual({
      chat: { origin: 'https://chat.test', managed: true },
      embeddings: {
        source: 'pinned',
        origin: 'https://embed.test:444',
        fallbackOrigin: null,
        restricted: false,
      },
    });
  });

  it.each([
    { user: { role: 'user' } },
    { ...admin, apiKeyScopes: [] },
    { ...admin, portalPrincipal: { admin: false } },
  ])('withholds separate embedding and fallback servers without an admin session (%j)', (request) => {
    const url = 'https://chat.test';
    expect(controller(url, true).getDestinations(request)).toEqual({
      chat: { origin: url, managed: true },
      embeddings: { source: 'pinned', origin: null, fallbackOrigin: null, restricted: true },
    });
    expect(controller(url).getDestinations(request).embeddings.fallbackOrigin).toBeNull();
  });

  it.each(['malformed private config', 'file:///path', 'ftp://bad.test'])(
    'withholds invalid origins and distinguishes possible fallback from a resolved route (%s)',
    (url) => {
      expect(controller(url).getDestinations(admin)).toEqual({
        chat: { origin: null, managed: true },
        embeddings: {
          source: 'unresolved',
          origin: null,
          fallbackOrigin: 'http://fallback.test:11434',
          restricted: false,
        },
      });
    },
  );
});
