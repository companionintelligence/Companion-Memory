/**
 * A stored sign-in that no retry can renew: the person has to sign in to the service again.
 *
 * Kept apart from every other renewal failure (a network error, a timeout, the service or CI Portal
 * having a problem, wrong app credentials). Those can pass without the person doing anything, so
 * they must not mark the connection.
 */
export class SignInEndedError extends Error {
  constructor(detail: string) {
    super(`This sign-in has ended. Sign in again to keep syncing. (${detail})`);
    this.name = 'SignInEndedError';
  }
}

/** The `code` with which CI Portal says that the grant it holds is over. */
const PORTAL_SIGN_IN_ENDED = 'sign_in_ended';

/** Error codes with which a service says that the refresh token itself is no good. */
const ENDED_CODES = new Set([
  'invalid_grant', // RFC 6749 §5.2: Google, Microsoft, Spotify, Dropbox and most others
  'interaction_required', // Microsoft: the person must be present
  'bad_refresh_token', // GitHub, with a 200
  'invalid_refresh_token', // Slack, with a 200
  'token_revoked', // Slack
]);

function field(body: unknown, name: string): unknown {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[name] : undefined;
}

/** Whether a service's answer to a renewal, asked directly, means that the sign-in is over. */
export function serviceEndedSignIn(body: unknown): boolean {
  const code = field(body, 'error');

  return typeof code === 'string' && ENDED_CODES.has(code);
}

/**
 * Whether CI Portal's answer to a renewal means that the sign-in is over. An older CI Portal sends
 * no `code`; its answers then count as a failure that can pass.
 */
export function portalEndedSignIn(text: string): boolean {
  try {
    return field(JSON.parse(text), 'code') === PORTAL_SIGN_IN_ENDED;
  } catch {
    return false;
  }
}
