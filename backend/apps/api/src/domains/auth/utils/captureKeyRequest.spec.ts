import { ForbiddenException } from '@nestjs/common';

import { captureKeyRequest } from './captureKeyRequest';

describe('the key a capture client may mint', () => {
  it('gives a request that names no scope the capture scope, never the full access an empty list means', () => {
    expect(captureKeyRequest({ name: 'Companion Capture (box)' })).toEqual({
      name: 'Companion Capture (box)',
      scopes: ['capture'],
      capability: 'write',
    });
    expect(captureKeyRequest({ name: 'k', scopes: [] })).toMatchObject({ scopes: ['capture'] });
  });

  it.each([['write'], ['read']] as const)('keeps capability %s', (capability) => {
    expect(captureKeyRequest({ name: 'k', scopes: ['capture'], capability })).toEqual({
      name: 'k',
      scopes: ['capture'],
      capability,
    });
  });

  it('keeps an expiry', () => {
    expect(captureKeyRequest({ name: 'k', expires_at: '2027-01-01T00:00:00.000Z' })).toMatchObject({
      expires_at: '2027-01-01T00:00:00.000Z',
    });
  });

  it.each([
    [{ name: 'k', scopes: ['memory'] }],
    [{ name: 'k', scopes: ['capture', 'memory'] }],
    [{ name: 'k', scopes: ['mcp'] }],
    [{ name: 'k', scopes: ['intents'] }],
    [{ name: 'k', scopes: ['agent-jobs'] }],
    [{ name: 'k', capability: 'full' as const }],
    [{ name: 'k', scopes: ['capture'], capability: 'full' as const }],
  ])('refuses a request for more (%j)', (input) => {
    expect(() => captureKeyRequest(input)).toThrow(ForbiddenException);
  });
});
