/**
 * What error reporting sends, with the real SDK in a real page (src/lib/telemetry.ts).
 *
 * The harness builds that module with Vite, with a DSN of its own and every sample-rate and switch variable set to the
 * most a build could ask for. The page then does what the app does with the user's data: searches and a map area in
 * the address, a record's page, names on buttons and images, requests, console lines, errors. Every request to the
 * ingest host is read in full: URL, headers, envelope and items, a replay recording inflated. Every host is answered
 * here, so nothing leaves the machine. It runs as the web app and as the phone app, where the address of the user's
 * own Memory must not leave either.
 *
 *   yarn workspace @ci/fe-web test:egress
 *
 * What arrived is written to `ingest.txt` in the test's output directory, to read when it fails.
 *
 * It needs a browser once: `yarn workspace @ci/fe-web exec playwright install chromium`.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

import { expect, test, type Page } from 'playwright/test';
import { build } from 'vite';

const HARNESS = fileURLToPath(new URL('./harness.ts', import.meta.url));
const WEB = fileURLToPath(new URL('../..', import.meta.url));

const DSN = 'https://publickey@o1.ingest.sentry.invalid/4200';
const INGEST = 'https://o1.ingest.sentry.invalid/';

/** As much as a build could ask for. Anything the code reads from the build is switched on here. */
const BUILD_ENV = {
  VITE_SENTRY_DSN: DSN,
  // With no release the SDK sends no release-health session, and that is one of the ways out.
  VITE_SENTRY_RELEASE: 'companion-memory@egress-test',
  VITE_SENTRY_TRACES_SAMPLE_RATE: '1',
  VITE_SENTRY_REPLAYS_SESSION_SAMPLE_RATE: '1',
  VITE_SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE: '1',
  VITE_SENTRY_ENABLE_METRICS: 'true',
  VITE_SENTRY_ENABLE_LOGS: 'true',
};

/** The user's data, in the forms the app handles it. All of it is invented. */
const DATA = {
  searchTerm: 'oncology biopsy',
  person: 'Wilhelmina Featherstone',
  fileName: 'divorce-settlement.pdf',
  noteTitle: 'Fertility clinic questions',
  answer: 'I started seeing a therapist',
  recordId: '5f0c1b9e-7d3a-4c2e-9a51-2b6f8e0d4a17',
  lat: '37.7749295',
  lon: '-122.4194155',
  // The map tile that position is in (components/Map/Map.tsx).
  tile: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/18/101324/41928',
};

/** Each is part of one of the forms above, URL-encoded or not: finding one means it left. */
const FORBIDDEN = [
  'oncology',
  'biopsy',
  'Wilhelmina',
  'Featherstone',
  'divorce-settlement',
  'Fertility',
  'therapist',
  '5f0c1b9e',
  '37.7749',
  '122.4194',
  '101324/41928',
];

/** The address of the user's own Memory, as typed into the phone app. */
const SERVER = 'https://quimby-house.tail0f0f.ts.net';

const SHELLS = [
  // The web app's own origin is not forbidden: the ingest host is told it by the browser, in the Origin header.
  { name: 'web app', origin: 'https://memory.invalid', server: '', forbidden: FORBIDDEN },
  // Capacitor serves the bundle from https://localhost on Android.
  {
    name: 'phone app',
    origin: 'https://localhost',
    server: SERVER,
    forbidden: [...FORBIDDEN, 'quimby-house'],
  },
];

/** Errors, and release-health sessions, which carry nothing from the page. Anything else is a new way out. */
const ALLOWED_ITEMS = ['client_report', 'event', 'session', 'sessions'];

interface Sent {
  url: string;
  headers: string;
  body: Buffer;
}

/** The harness and whatever it imports, as a browser would load them. */
let files = new Map<string, string>();

test.beforeAll(async () => {
  const result = await build({
    root: WEB,
    configFile: false,
    // No developer's .env: the variables above are the whole build environment.
    envDir: false,
    logLevel: 'error',
    publicDir: false,
    define: Object.fromEntries(
      Object.entries(BUILD_ENV).map(([name, value]) => [`import.meta.env.${name}`, JSON.stringify(value)]),
    ),
    build: {
      write: false,
      minify: false,
      modulePreload: false,
      rolldownOptions: {
        input: HARNESS,
        output: { entryFileNames: 'harness.js', chunkFileNames: '[name].js' },
      },
    },
  });

  files = new Map(
    [result]
      .flat()
      .flatMap((bundle) => ('output' in bundle ? bundle.output : []))
      .flatMap((file) => (file.type === 'chunk' ? [[file.fileName, file.code] as const] : [])),
  );
  expect([...files.keys()]).toContain('harness.js');
});

/** Answer the app, its API and everything else; record what goes to the ingest host. */
async function answerEveryHost(page: Page, origin: string): Promise<Sent[]> {
  const sent: Sent[] = [];
  const cors = { 'access-control-allow-origin': '*' };

  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (request.url().startsWith(INGEST)) {
      sent.push({
        url: request.url(),
        headers: JSON.stringify(await request.allHeaders()),
        body: request.postDataBuffer() ?? Buffer.alloc(0),
      });

      return route.fulfill({ headers: cors, body: '{}' });
    }

    if (url.pathname === '/api/config/telemetry') {
      return route.fulfill({ headers: cors, contentType: 'application/json', body: '{"enabled":true}' });
    }

    if (url.origin === origin) {
      const script = files.get(url.pathname.slice(1));

      if (script !== undefined) {
        return route.fulfill({ contentType: 'text/javascript', body: script });
      }

      if (request.isNavigationRequest()) {
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><meta charset="utf-8"><title>harness</title><body><script type="module" src="/harness.js"></script>',
        });
      }
    }

    return route.fulfill({ headers: cors, contentType: 'application/json', body: '{}' });
  });

  return sent;
}

/** What the app does with the data, in the page. */
async function useTheApp({ data, server }: { data: typeof DATA; server: string }): Promise<void> {
  const { egress } = window;

  if (server) {
    egress.setApiBaseUrl(server);
  }

  await egress.initTelemetry();

  const api = server;
  const search = encodeURIComponent(data.searchTerm);
  const area = `${data.lon},${data.lat},${data.lon},${data.lat}`;

  // Routes: a search narrowed to a map area, then one record's page.
  window.history.pushState(null, '', `/memory?search=${search}&areas=${area}`);
  window.history.pushState(null, '', `/memory/places/${data.recordId}?search=${search}`);

  // What the lists, chips and map put on the page: text, and attributes that name things.
  const add = (tag: string, attributes: Record<string, string>, text = '') => {
    const element = document.createElement(tag);

    for (const [name, value] of Object.entries(attributes)) {
      element.setAttribute(name, value);
    }

    element.textContent = text;
    document.body.append(element);

    return element;
  };

  const clicked = [
    add('button', { type: 'button', 'aria-label': `Remove ${data.fileName}` }, '×'),
    add('button', { type: 'button', title: data.person }, data.person),
    add('button', { type: 'button', 'aria-label': `Remove recent search ${data.searchTerm}` }, '×'),
    add('button', { type: 'button', title: `${data.lat}, ${data.lon}` }, 'Pin'),
    add('img', { alt: data.noteTitle, src: `${api}/static/companion/${data.recordId}?X-Amz-Signature=abc` }),
  ];
  add('a', { href: `/memory?search=${search}` }, data.searchTerm);
  const box = add('input', { type: 'search', name: 'search', placeholder: data.searchTerm });

  clicked.forEach((element) => element.click());
  box.dispatchEvent(new KeyboardEvent('keypress', { key: 'a', bubbles: true }));
  new Image().src = data.tile;

  // Requests: GraphQL goes by POST and its body is never collected, so these are the REST ones.
  await fetch(`${api}/api/graph/search?q=${search}`);
  await fetch(`${api}/api/devices/${data.recordId}`, { method: 'DELETE' }).catch(() => undefined);
  await new Promise<void>((done) => {
    const request = new XMLHttpRequest();
    request.open('GET', `${api}/api/audit/deltas?entityId=${data.recordId}`);
    request.onloadend = () => done();
    request.send();
  });

  // The console, as the app writes it. PromptsPage logs the answers it fetched.
  console.log('AnswersPage: Successfully fetched 1 answers', [{ answer: data.answer }]);
  console.warn('[search] On-device search failed', new Error(`fts5: syntax error near "${data.searchTerm}"`));
  console.error('Failed to save note', { title: data.noteTitle });

  // Errors whose text quotes an address, and one nobody catches.
  egress.captureException(egress.appError(`Request failed: GET ${api}/api/graph/search?q=${search}`), {
    retry: `${api}/memory?areas=${area}`,
  });
  egress.captureException(
    egress.appError(`Could not open /memory/places/${data.recordId}?search=${search}.`),
  );
  window.setTimeout(() => {
    throw new Error('kaboom, uncaught');
  });

  // The two ways the SDK itself copies data into an event: a listener that throws is reported with its arguments (an
  // element among them is written out with its attributes), and a thrown or rejected plain object with its contents.
  const failing = add('button', { type: 'button', 'aria-label': `Open ${data.person}` });
  failing.addEventListener('ci:open', () => {
    throw egress.appError('listener failed');
  });
  failing.dispatchEvent(new CustomEvent('ci:open', { detail: { title: data.noteTitle } }));
  // Later: for a moment after a listener has thrown, the SDK ignores global errors.
  await new Promise((later) => setTimeout(later, 100));
  egress.rejectUnhandled({ answer: data.answer });

  // The phone's own errors name the host without the origin: Android when it cannot resolve it, and a socket URL.
  if (server) {
    const { host } = new URL(server);
    egress.captureException(
      egress.appError(`Unable to resolve host "${host}": No address associated with hostname`),
    );
    egress.captureException(egress.appError(`WebSocket connection to 'wss://${host}/sync' failed`));
  }
}

/** An envelope's header and its items as text. What cannot be read throws: nothing goes unsearched. */
function readEnvelope(body: Buffer): { header: string; items: { type: string; text: string }[] } {
  let at = 0;
  const line = () => {
    const end = body.indexOf('\n', at);
    const found = body.subarray(at, end === -1 ? body.length : end);
    at += found.length + 1;

    return found;
  };

  const header = line().toString('utf8');
  const items: { type: string; text: string }[] = [];

  while (at < body.length) {
    const itemHeader = line().toString('utf8');

    if (!itemHeader) {
      continue;
    }

    const { type, length } = JSON.parse(itemHeader) as { type: string; length?: number };
    let payload: Buffer;

    if (length === undefined) {
      payload = line();
    } else {
      payload = body.subarray(at, at + length);
      at += length + 1;
    }

    if (type === 'replay_recording') {
      // `{"segment_id":n}`, a newline, then the events: JSON, or zlib when the SDK's compression worker ran.
      const events = payload.subarray(payload.indexOf('\n') + 1);
      payload = events[0] === '['.charCodeAt(0) ? events : inflateSync(events);
    }

    items.push({ type, text: `${itemHeader}\n${payload.toString('utf8')}` });
  }

  return { header, items };
}

/** Which forbidden forms turn up in `text`, with enough around the first of each to find the culprit. */
function leaksIn(label: string, text: string, forbidden: string[]): string[] {
  const lower = text.toLowerCase();

  return forbidden.flatMap((form) => {
    const found = lower.indexOf(form.toLowerCase());

    return found === -1
      ? []
      : [`${label} holds "${form}": …${text.slice(Math.max(0, found - 60), found + form.length + 20)}…`];
  });
}

for (const shell of SHELLS) {
  test(`${shell.name}: the user's data stays out of Sentry, whatever the build asks for`, async ({
    page,
  }, testInfo) => {
    const sent = await answerEveryHost(page, shell.origin);

    if (shell.server) {
      await page.addInitScript(() => {
        Object.assign(window, { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' } });
      });
    }

    // Opened from a saved search, so the first address the SDK sees already has one.
    await page.goto(`${shell.origin}/memory?search=${encodeURIComponent(DATA.searchTerm)}`);
    await page.waitForFunction(() => Boolean(window.egress));
    await page.evaluate(useTheApp, { data: DATA, server: shell.server });
    expect(await page.evaluate(() => window.egress.isTelemetryEnabled())).toBe(true);

    // Real time: past the 5 s the SDK wants before it sends a replay, and the idle second that ends a trace.
    await page.waitForTimeout(6_000);
    await page.evaluate(async () => {
      await window.egress.getReplay()?.flush();
      await window.egress.flush(5_000);
    });

    const envelopes = sent.map((request) => ({ ...request, ...readEnvelope(request.body) }));
    const items = envelopes.flatMap((envelope) => envelope.items);
    writeFileSync(
      testInfo.outputPath('ingest.txt'),
      envelopes
        .map((envelope) =>
          [envelope.url, envelope.headers, envelope.header, ...envelope.items.map((item) => item.text)].join(
            '\n',
          ),
        )
        .join('\n\n'),
    );
    const events = items
      .filter((item) => item.type === 'event')
      .map((item) => item.text)
      .join('\n');

    // Reporting still works: the errors arrive, with the stack and the request trail that explain them.
    expect(items.filter((item) => item.type === 'event').length).toBeGreaterThanOrEqual(3);
    expect(events).toContain('kaboom, uncaught');
    expect(events).toContain('listener failed');
    expect(events).toContain('captured as promise rejection');
    expect(events).toContain('/harness.js');
    expect(events).toContain(shell.server ? '[server]/api/graph/search' : '/api/graph/search');

    // Soft, so that one run reports both what leaked and what kind of item it left in.
    const leaks = new Set(
      envelopes.flatMap((envelope) => [
        ...leaksIn('request', `${envelope.url}\n${envelope.headers}\n${envelope.header}`, shell.forbidden),
        ...envelope.items.flatMap((item) => leaksIn(item.type, item.text, shell.forbidden)),
      ]),
    );
    expect.soft([...leaks]).toEqual([]);
    expect
      .soft([...new Set(items.map((item) => item.type))].filter((type) => !ALLOWED_ITEMS.includes(type)))
      .toEqual([]);

    // A trace or a replay sampled at a low rate would slip past one run, so the client is asked too.
    const client = await page.evaluate(() => {
      const found = window.egress.getClient()!;
      const options = found.getOptions() as unknown as Record<string, unknown>;

      return {
        tracing: found.getIntegrationByName('BrowserTracing') !== undefined,
        replay: found.getIntegrationByName('Replay') !== undefined,
        tracesSampleRate: options.tracesSampleRate ?? 0,
        replaysSessionSampleRate: options.replaysSessionSampleRate ?? 0,
        replaysOnErrorSampleRate: options.replaysOnErrorSampleRate ?? 0,
      };
    });
    expect.soft(client).toEqual({
      tracing: false,
      replay: false,
      tracesSampleRate: 0,
      replaysSessionSampleRate: 0,
      replaysOnErrorSampleRate: 0,
    });
  });
}
