# Error reporting (Sentry)

CI-Server reports crashes to [Sentry](https://sentry.io). It is **opt-out**: on
any build configured with a DSN, reporting is **on by default**, and the user
turns it off with the **Share crash reports** toggle in the app store (or
`CI_TELEMETRY=off` directly).

Two statements are both true here and easy to conflate:

- **Configured with a DSN → reporting is on** unless the user turns it off. That
  is the shipped appliance: release images carry a DSN.
- **No DSN → nothing initialises**, and no component makes an outbound
  connection. That is a source checkout, a local `make dev`, or any build made
  without `SENTRY_DSN`. It is the absence of configuration, not a privacy
  setting.

So "opt-out" describes what a user of the appliance experiences. It does not
mean a DSN-less build quietly reports — it cannot.

This is the reference implementation for the rest of the first-party fleet. The
same env contract is implemented in CI-Planning, CI-Hermes,
CI-OpenClaw, CI-Spellbook, CI-WebXR-Time-Machine and
CI-Spatial-Companion-WebXR. (The now-retired CI-Import-Tools also carried this
contract; its import functionality lives on natively in CI-Server, which — as
this document already describes — is the reference implementation.)

## Privacy posture

The appliance holds the user's entire digital life, so reporting is deliberately
narrower than a Sentry default install:

| Setting | Value | Why |
|---|---|---|
| PII collection | off | No IPs, cookies, or request bodies: `dataCollection` in the API and the web app, `send_default_pii=False` in Python. |
| Tracing | API and services: `0.1` by default. Web app: none | Override the services' rate with `SENTRY_TRACES_SAMPLE_RATE`; keep consent and scrubbing enabled. The web app: [errors only](#the-web-app-reports-errors-only). |
| Session replay | none | Only the web app could record one: [errors only](#the-web-app-reports-errors-only). |
| `beforeSend` | scrubber | Redacts credentials and home paths, drops cookies/body/query string. |

Two kill switches disable reporting even when a DSN is baked into an image, so
an operator can turn it off without a rebuild:

| Variable | Effect |
|---|---|
| `CI_TELEMETRY=off` | Explicit opt-out (also `false`, `0`, `no`, `disabled`). |
| `CI_LOCAL_ONLY=true` | Local-only mode means zero phone-home. See [local-only-mode](https://github.com/companionintelligence/CI-Engineering/blob/main/proposals/local-only-mode.md). |

`CI_LOCAL_ONLY` takes precedence over `CI_TELEMETRY`, which takes precedence
over the DSN.

### The web app reports errors only

What leaves the browser, and the Capacitor shells that ship the same bundle, is
error events, after the scrubber, release-health sessions (release,
environment, user agent, status) and the SDK's counts of what it dropped. There
are no performance traces, no session replay, no logs and no metrics. `lib/telemetry.ts` fixes this in code; no build
variable turns any of them back on.

`beforeSend` sees error events only. Earlier builds also ran
`browserTracingIntegration` (sampled at 0.1) and `replayIntegration` (0.1 of
sessions, and every session with an error), and neither passed through any
scrubber:

- a trace carried page and request addresses without their query strings, but
  with record ids, the map tiles in view and, on a phone, the server's address
- a replay carried page addresses with their query strings (searches and map
  areas), request and tile addresses, the links in the page, the console with its
  arguments and the elements clicked. Its text masking hides text on the page,
  not any of these.

An error event still carries its type and message, the stack, page and request
paths (record ids removed), status codes, the user agent, locale and time zone,
the release and the environment. **The message is the free text that is left**:
an error that quotes what the user typed, such as a database syntax error naming
a search, is sent as written apart from the rules under
[What gets scrubbed](#what-gets-scrubbed).

Do not turn tracing or replay on again without a scrubber for everything they
send. `yarn workspace @ci/fe-web test:egress` runs the real SDK in a browser,
does what the app does with the user's data, and fails if any of it reaches the
ingest host, or if anything but an error event or a session is sent.

## What gets scrubbed

`backend/apps/api/src/common/telemetry/scrubEvent.ts` and its Python
counterpart (`backend/packages/telemetry/src/ci/telemetry/__init__.py`, shared
by every Python service) implement the same rules:

- Bearer tokens, `api_key=` / `password:` / `token:` style pairs, Tailscale
  `tskey-…`, and credentials in connection URLs → `[Filtered]`
- Home directories (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`) → `~`,
  since they leak the account name
- Object and header keys matching
  `password|secret|token|authorization|cookie|jwt|api[-_ ]?key|dsn|pepper|private[-_]?key|signature|assertion`
  → `[Filtered]`. The hyphenated form matters: `x-api-key` is the API's own
  key header, and the SDK ships request headers even with PII disabled.
  `assertion` covers `x-ci-hub-user-assertion`, the signed Hub identity Traefik
  adds to every request once the Hub has given Memory its own key.
- Request cookies and bodies dropped; **query strings removed from
  `request.query_string`, from `request.url`, and from the `referer` header** —
  the SDK builds `request.url` from `req.url`, which on a Node server is
  path+query, so filtering only `query_string` redacts nothing
- Stack frame `filename` / `abs_path` (absolute paths outside Docker) and
  captured `vars`; `include_local_variables` is off in the Python services,
  where frame locals would otherwise be note bodies and memory rows
- `server_name` (the machine hostname) removed, and `includeServerName: false`
  set at init — the hostname identifies the household like a home path does
- Breadcrumbs: message and every `data` value. This matters more than it
  sounds — the default integrations record fetch/xhr crumbs carrying `data.url`
  **with the query string**, console crumbs carrying raw arguments, and (in
  Python) every INFO+ log record. In the Python SDK the shape is
  `breadcrumbs.values`, not a bare list; both are handled.
- `logentry.formatted` and `logentry.params`, not just `logentry.message` —
  `message` is only the printf *format string*, so scrubbing it alone stamps
  `[Filtered]` on the template while shipping the interpolated user data intact
- Strings over 8,000 characters truncated (`MAX_STRING_LENGTH`), so a stray blob
  can't smuggle memory contents out inside an exception message

The browser bundle (`frontend/apps/web/src/lib/telemetry.ts`) applies the same
rules and drops chunk-load and `ResizeObserver` noise. On this app addresses, the
page and the console carry the user's searches, places and records, so it also:

- cuts the query string and hash from every address: URL fields, breadcrumb URLs,
  the `Referer` header, and addresses inside messages and `extra`
- replaces record ids (UUIDs) with `[id]`
- on a phone, replaces the user's server with `[server]`
  ([the native shell](#the-native-shell))
- records no console, click or key-press breadcrumbs. A console line carries its
  arguments, and a click carries the element's `aria-label`, `title`, `alt` and
  `name`, which here are people, file names and search terms
- removes `extra.__serialized__` and `extra.arguments`, the SDK's own copies of a
  thrown or rejected object and of a failing listener's arguments

### The browser consent check

A DSN baked into the bundle at build time cannot be revoked afterwards, so the
kill switches would not reach the browser on their own. Before calling
`Sentry.init`, the frontend asks `GET /api/config/telemetry` whether reporting is
permitted, and **fails closed** if that endpoint is unreachable or says no. This
is what makes the marketplace "Share crash reports" toggle — which sets
`CI_TELEMETRY` on the container — actually apply to the web UI.

The build-time DSN is still what gates bundling: with `VITE_SENTRY_DSN` unset the
whole init path folds to dead code and the SDK is tree-shaken out entirely
(measured: **0 bytes** without a DSN, **+88.8 kB raw** with one). Keep the
module-scope `const DSN = import.meta.env.VITE_SENTRY_DSN` shape without optional
chaining — `import.meta.env.X?.trim()` does not fold under rolldown, which
silently put the entire SDK back into a sibling repo's DSN-less bundle.

## Sentry projects

One project per component, matching the CI-Hub convention:

CI-Server reports into the **`ci-memory`** project in the `companion-intelligence`
org, named for the marketplace app id. The convention was set alongside
`ci-import-tools`, whose marketplace app is no longer published — the tool is
[retired](https://github.com/companionintelligence/ZARCHIVED-CI-Import-Tools/)
and its import functionality now lives natively in CI-Server — so `ci-memory` is
the only project still following it. CI-Hub's `hub-backend` / `hub-frontend` /
`hub-desktop` predate the convention.

Each component still gets its own DSN variable, and every event carries a
`component` tag, so one project or four both work:

| Component | `component` tag | DSN variable |
|---|---|---|
| `backend/apps/api` | `ci-server-api` | `SENTRY_DSN_API` |
| `frontend/apps/web` | `ci-server-web` | `VITE_SENTRY_DSN` (build time) |
| `frontend/apps/ios` / `frontend/apps/android` | `ci-server-mobile` | `VITE_SENTRY_DSN` (build time — same `@ci/fe-web` bundle) |
| `backend/apps/hbpe` | `ci-server-hbpe` | `SENTRY_DSN_HBPE` |
| `backend/apps/summary` | `ci-server-summary` | `SENTRY_DSN_SUMMARY` |

Point them all at the same `ci-memory` DSN and filter by `component:` in Sentry,
or split them into per-component projects later without touching any code — the
env contract is the same either way. Compose maps each variable onto the
container's `SENTRY_DSN`, so a service only ever sees the one meant for it.

### The native shell

The Capacitor app has no bundle and no DSN of its own — it ships the very same
`@ci/fe-web` build. It is the *runtime* that differs, so the `component` tag is
resolved per session from `isNativePlatform()` rather than being a build-time
constant. Two things follow, neither of which the web path ever has to think
about:

- **The consent probe is not same-origin.** Capacitor serves the bundle from
  `capacitor://localhost` (iOS) or `https://localhost` (Android), so a relative
  `GET /api/config/telemetry` resolves against the WebView itself. It goes
  through `buildApiUrl()` against the server the user configured, and returns
  `null` — reporting off — before any server has been configured. This also means
  `initApiBaseUrl()` **must** run before `initTelemetry()` in `main.tsx`: the
  probe issues its fetch before its first `await` yields, so an origin resolved
  after it is too late. Reversing those two lines silently disables reporting for
  the entire mobile app, with no error raised anywhere.
- **The server origin is itself sensitive.** On web it is the page's own origin,
  which the ingest host is told in each request's `Origin` header, so the page URL
  and stack frames keep it. On a phone it is whatever the user typed, and that is
  routinely a tailnet hostname or a LAN IP identifying their machine and their
  network. `beforeSend` replaces it with `[server]` in messages, exception values,
  `extra` and breadcrumb URLs, including its host under another scheme (`wss://`)
  or on its own. `dataCollection` does not cover this, because the SDK cannot know
  the string is sensitive.

Native Swift/Java crashes are **not** captured; only errors that reach the JS
layer are. Capturing those needs `@sentry/capacitor` plus a privacy-manifest
update, and is deliberately outside this integration.

```
sentry issue list companion-intelligence/ci-memory --query "component:ci-server-hbpe"
```

## Enabling it

```bash
# .env — one DSN per component, all optional
SENTRY_DSN_API=https://<key>@o<org>.ingest.us.sentry.io/<id>
SENTRY_DSN_HBPE=https://<key>@o<org>.ingest.us.sentry.io/<id>
SENTRY_DSN_SUMMARY=https://<key>@o<org>.ingest.us.sentry.io/<id>
SENTRY_ENV=production
CI_SERVER_VERSION=2026.8.1
```

The web DSN is a **build-time** value — it must be present when
`yarn workspace @ci/fe-web build` runs (`make build ENV=production`), not at
container start.

Turning it off again:

```bash
CI_TELEMETRY=off make production
```

(`make production` is what composes the two files and selects the profile —
`docker compose --profile production up -d` on its own would miss
`docker-compose.production.yml`.)

## Verifying

```bash
sentry issue list companion-intelligence/ci-memory --query "is:unresolved"
sentry issue view CI-MEMORY-1
```

To confirm reporting is genuinely inert without a DSN, start the API with no
`SENTRY_DSN*` set and check that no request reaches `ingest.sentry.io`.

To check what the web app sends, run the egress test: the real SDK in headless
Chromium, with no network. No workflow runs it yet; CI's web test job installs no
browser.

```bash
yarn workspace @ci/fe-web exec playwright install chromium   # once
yarn workspace @ci/fe-web test:egress
```

## Where it hooks in

| Path | Role |
|---|---|
| `backend/apps/api/src/instrument.ts` | `Sentry.init`; must stay the first import in `main.ts` |
| `backend/apps/api/src/common/telemetry/settings.ts` | Resolves the telemetry gate from env |
| `backend/apps/api/src/common/filters/GlobalExceptionsFilter.ts` | Captures unexpected request failures (not 4xx) |
| `backend/apps/api/src/application.ts` | Crash handlers capture + flush before `process.exit` |
| `frontend/apps/web/src/main.tsx` | Calls `initTelemetry()` before render |
| `frontend/apps/web/src/lib/telemetry.ts` | The web app's `Sentry.init` (errors only) and browser scrubber |
| `frontend/apps/web/src/lib/telemetry.init.node.test.ts` | Holds those settings in the Vitest suite |
| `frontend/apps/web/tests/egress/` | `test:egress`: what reaches the ingest host, with the real SDK |
| `backend/apps/hbpe/src/ci/hbpe/api.py`, `backend/apps/summary/src/ci/summary/api.py` | `init_telemetry("ci-server-hbpe" \| "ci-server-summary")` at module scope in the FastAPI entry points |

## Not wired up yet

- **Release + source map upload in CI.** `publish.yml` does not yet pass
  `VITE_SENTRY_DSN` / `SENTRY_RELEASE` or run `sentry sourcemaps upload`, so
  browser stack traces are minified. CI-Hub's `desktop-release.yml` has the
  pattern to copy.
- **Consent UI.** Reporting is currently an operator-level switch, not a
  user-facing one — the same gap tracked for CI-Hub in
  [security-trust-and-ops](https://github.com/companionintelligence/CI-Engineering/blob/main/architecture/subsystems/security-trust-and-ops.md) (P2).
