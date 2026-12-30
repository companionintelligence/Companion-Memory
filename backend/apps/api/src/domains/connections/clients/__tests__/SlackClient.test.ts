import type { LoggerService } from '@ci/common/logging';
import { getSlackScopesFromActiveEndpoints, SlackClient } from '@ci/domains/connections/clients/SlackClient';

describe('SlackClient setup steps', () => {
  // The person creates the Slack app, so it has to carry whatever a connect goes on to ask for.
  it('lists every scope a connect can ask for', () => {
    const client = new SlackClient({ setContext: () => undefined } as unknown as LoggerService);
    const asked = client.getScopesFromActiveEndpoints(['Messages', 'Channels']).split(',');

    expect([...client.getScopes()].sort()).toEqual(asked.sort());
  });
});

describe('getSlackScopesFromActiveEndpoints', () => {
  const endpointScopeMap = {
    Messages: [
      'channels:history',
      'groups:history',
      'im:history',
      'mpim:history',
      'channels:read',
      'groups:read',
      'im:read',
      'mpim:read',
      'users:read',
    ],
    Channels: ['channels:read', 'groups:read', 'im:read', 'mpim:read', 'users:read'],
    default: ['users:read'],
  };

  it('returns default scopes when no endpoints are active', () => {
    expect(getSlackScopesFromActiveEndpoints([], endpointScopeMap)).toBe('users:read');
  });

  it('includes history scopes for messages endpoint', () => {
    const scopes = getSlackScopesFromActiveEndpoints(['Messages'], endpointScopeMap).split(',');

    expect(scopes).toEqual(expect.arrayContaining(['channels:history', 'im:history', 'users:read']));
  });

  it('merges scopes for messages and channels endpoints', () => {
    const scopes = getSlackScopesFromActiveEndpoints(['Messages', 'Channels'], endpointScopeMap).split(',');

    expect(scopes).toEqual(expect.arrayContaining(['channels:read', 'channels:history']));
  });
});
