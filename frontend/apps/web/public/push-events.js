/* global self */
/* Loaded by the PWA worker. Reminder payloads contain no executable content. */

// A reminder push carries no reminder text (ADR 005 decision 5). Web Push encrypts with P-256
// only, so a recording of push traffic would be readable once P-256 falls. The push names the
// reminder and carries a notice; the text is fetched here over the app's own connection, which
// uses a hybrid post-quantum key exchange. When it cannot be fetched, the notification says only
// that a reminder is due.
const FALLBACK = { title: 'Reminder', body: 'A reminder is due. Open Memory to see it.', url: '/plan' };

// Push events must show something soon; a fetch that hangs is given up on.
const NOTICE_TIMEOUT_MS = 8000;

// Only a same-origin path is followed; anything else opens the planning page.
function reminderPath(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? value : '/plan';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function reminderText(payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTICE_TIMEOUT_MS);

  try {
    const response = await fetch(`/api/reminders/${payload.reminderId}/notice`, {
      headers: { 'x-reminder-notice': payload.notice },
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });

    if (!response.ok) {
      return FALLBACK;
    }

    const text = await response.json();

    if (!text || typeof text.title !== 'string' || typeof text.body !== 'string') {
      return FALLBACK;
    }

    return { title: text.title, body: text.body, url: reminderPath(text.url) };
  } catch {
    return FALLBACK;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('push', (event) => {
  let payload;

  try {
    payload = event.data?.json();
  } catch {
    return;
  }

  if (
    !payload ||
    payload.v !== 2 ||
    typeof payload.reminderId !== 'string' ||
    !UUID.test(payload.reminderId) ||
    typeof payload.notice !== 'string'
  ) {
    return;
  }

  event.waitUntil(
    (async () => {
      const text = await reminderText(payload);

      await self.registration.showNotification(text.title, {
        body: text.body,
        tag: typeof payload.tag === 'string' ? payload.tag : 'memory-reminder',
        data: { url: text.url },
        icon: '/logo-192x192.png',
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const url = new URL(reminderPath(event.notification.data?.url), self.location.origin).href;
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = windows.find((client) => new URL(client.url).origin === self.location.origin);

      if (existing) {
        await existing.navigate(url);
        await existing.focus();
      } else {
        await self.clients.openWindow(url);
      }
    })(),
  );
});
