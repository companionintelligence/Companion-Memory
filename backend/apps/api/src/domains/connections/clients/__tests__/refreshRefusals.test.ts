const ciPortal = { url: 'https://portal.example.com', deviceId: 'device-1', apiKey: 'device-key-1' };

jest.mock('@ci/configuration', () => {
  const actual = jest.requireActual('@ci/configuration').default;

  return {
    __esModule: true,
    default: {
      ...actual,
      get ciPortal() {
        return { ...actual.ciPortal, ...ciPortal };
      },
    },
  };
});

import type { Connection } from '../../entities/ConnectionEntity';
import { CloudOAuthProxyService } from '../../services/CloudOAuthProxyService';
import { SignInEndedError } from '../../utils/signInEnded';
import { GitHubClient } from '../GitHubClient';
import { GoogleClient } from '../GoogleClient';
import { RedditClient } from '../RedditClient';
import { SlackClient } from '../SlackClient';

/**
 * Which refusals of a renewal mean that the person must sign in again. Only those mark a connection,
 * so an outage, a rate limit or wrong app credentials must not be among them.
 */
const logger = { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() } as never;
const connection = {
  id: 'conn-1',
  providerId: 'p',
  provider: { id: 'p' },
  accessToken: 'a',
  refreshToken: 'r',
  activeEndpoints: [],
} as unknown as Connection;
const clients = { google: GoogleClient, github: GitHubClient, reddit: RedditClient, slack: SlackClient };
const realFetch = global.fetch;

afterEach(() => {
  global.fetch = realFetch;
});

async function refusal(service: keyof typeof clients, viaPortal: boolean, status: number, body: string) {
  global.fetch = jest.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
  const client = new clients[service](logger);
  Object.assign(client, {
    providerKeyService: {
      findByProviderId: async () => (viaPortal ? null : { clientId: 'id', clientSecret: 'secret' }),
    },
    cloudOAuthProxyService: new CloudOAuthProxyService(logger),
  });

  return client.refreshAccessToken(connection).then(
    () => null,
    (error: unknown) => error,
  );
}

it.each([
  ['google', true, 400, '{"error":"Failed","code":"sign_in_ended","message":"No stored tokens"}'],
  ['reddit', true, 400, '{"error":"Failed","code":"sign_in_ended"}'],
  ['google', false, 400, '{"error":"invalid_grant"}'],
  ['github', false, 200, '{"error":"bad_refresh_token"}'],
  ['slack', false, 200, '{"ok":false,"error":"invalid_refresh_token"}'],
  ['reddit', false, 400, '{"message":"Bad Request","error":400}'],
] as const)(
  '%s (through CI Portal: %s) answering %i %s: the sign-in has ended',
  async (service, viaPortal, status, body) => {
    expect(await refusal(service, viaPortal, status, body)).toBeInstanceOf(SignInEndedError);
  },
);

it.each([
  // An older CI Portal gives every failure this shape.
  ['google', true, 500, '{"error":"Failed to refresh access token","message":"No stored tokens"}'],
  ['google', true, 429, 'Too many requests'],
  ['google', true, 401, '{"error":"Invalid client credentials"}'],
  ['google', false, 401, '{"error":"invalid_client"}'],
  ['google', false, 503, 'upstream exploded'],
  ['github', false, 200, '{"error":"incorrect_client_credentials"}'],
  ['slack', false, 200, '{"ok":false,"error":"ratelimited"}'],
  ['reddit', false, 429, '{"message":"Too Many Requests","error":429}'],
] as const)(
  '%s (through CI Portal: %s) answering %i %s: may pass',
  async (service, viaPortal, status, body) => {
    const error = await refusal(service, viaPortal, status, body);

    expect(String(error)).toMatch(/token refresh failed/i);
    expect(error).not.toBeInstanceOf(SignInEndedError);
  },
);
