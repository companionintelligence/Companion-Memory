import { ForbiddenException } from '@nestjs/common';

import { CAPTURE_SCOPE, capabilitySatisfies, WRITE_CAPABILITY } from '@ci/common/decorators';

import type { CreateApiKeyDto } from '../types';

/**
 * The key a capture client's Portal token may mint (`KeyMintAuthGuard`): one that records
 * captures, at `write` or less, which is no more than the token already does. A request that names
 * no scope gets the capture scope rather than the full access an empty list means elsewhere; one
 * that asks for more is refused rather than quietly narrowed.
 */
export function captureKeyRequest(input: CreateApiKeyDto): CreateApiKeyDto {
  const asksMoreScopes = (input.scopes ?? []).some((scope) => scope !== CAPTURE_SCOPE);
  const asksMoreCapability =
    input.capability !== undefined && !capabilitySatisfies(WRITE_CAPABILITY, input.capability);

  if (asksMoreScopes || asksMoreCapability) {
    throw new ForbiddenException(
      'This Companion sign-in can only mint a capture key: scopes ["capture"], at most "write".',
    );
  }

  return { ...input, scopes: [CAPTURE_SCOPE], capability: input.capability ?? WRITE_CAPABILITY };
}
