import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The notice a reminder push carries instead of the reminder's text (ADR 005 decision 5,
 * `docs/adr/005-post-quantum-identity-keys.md` in CI-Hub).
 *
 * Web Push encrypts each payload with ECDH P-256 (RFC 8291), and browsers accept nothing else, so
 * a recording of push traffic is readable once P-256 falls. A push therefore carries only the
 * reminder's id and this notice. The service worker presents the notice to
 * `GET /reminders/:reminderId/notice` over the app's own connection, which uses a hybrid
 * post-quantum key exchange, and shows the text that comes back.
 *
 * Stateless: an HMAC-SHA256 over the reminder, its owner and an expiry, so there is nothing to
 * store or clean up. A symmetric MAC with a 256-bit key is not weakened by a quantum computer, and
 * the notice expires long before anyone could decrypt a recording, so a recorded push yields
 * neither the text nor a way to fetch it. The key is derived from AUTH_TOKEN_SECRET for this one
 * purpose, so no other token the API signs reads as one of these.
 */

/** The request header that carries the notice. A header, so it never lands in an access log's URL. */
export const REMINDER_NOTICE_HEADER = 'x-reminder-notice';

/**
 * How long a notice can fetch its text. A push service holds an undelivered push for weeks, so a
 * phone that was off for a few days still shows the reminder's text; past this it shows only that
 * a reminder is due.
 */
export const REMINDER_NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface NoticePayload {
  /** The reminder. */
  r: string;
  /** Its owner. */
  u: string;
  /** Expiry, ms since the epoch. */
  e: number;
}

function noticeKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('reminder-notice-v1').digest();
}

function mac(secret: string, body: string): Buffer {
  return createHmac('sha256', noticeKey(secret)).update(body).digest();
}

/** The notice for `reminderId`, owned by `userId`. */
export function signReminderNotice(
  secret: string,
  reminderId: string,
  userId: string,
  now: number = Date.now(),
): string {
  const payload: NoticePayload = { r: reminderId, u: userId, e: now + REMINDER_NOTICE_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');

  return `${body}.${mac(secret, body).toString('base64url')}`;
}

/**
 * The owner a notice names, when it is genuine, unexpired and for `reminderId`; otherwise null.
 */
export function verifyReminderNotice(
  secret: string,
  value: unknown,
  reminderId: string,
  now: number = Date.now(),
): string | null {
  if (typeof value !== 'string' || value.length > 512) {
    return null;
  }

  const [body, tag, ...rest] = value.split('.');

  if (!body || !tag || rest.length > 0) {
    return null;
  }

  const given = Buffer.from(tag, 'base64url');
  const expected = mac(secret, body);

  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null;
  }

  let payload: Partial<NoticePayload>;

  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<NoticePayload>;
  } catch {
    return null;
  }

  if (
    payload.r !== reminderId ||
    typeof payload.u !== 'string' ||
    payload.u === '' ||
    typeof payload.e !== 'number' ||
    payload.e <= now
  ) {
    return null;
  }

  return payload.u;
}
