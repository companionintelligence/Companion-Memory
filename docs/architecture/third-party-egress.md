# Third-party egress from Companion Memory

Companion Memory's central claim is that your records stay on hardware you own. This document
records where that is *not* currently true, so the claim can be stated accurately and the gaps
closed deliberately.

This is **not an exhaustive audit.** It is what a targeted sweep of `backend/apps/api/src` and
`frontend/apps/web/src` turned up while correcting the product video's narration (see
[`video/README.md`](../../video/README.md)). User-initiated OAuth connectors — Google, Microsoft —
are out of scope: the user explicitly connects those and the data flow is the point of the feature.

> **Status 2026-11-27.** This page was checked against Companion Memory v2026.11.26, then the
> latest release, and `main`; the section on the map's route lines was added 2026-12-24. Since the first
> version of this page, two of the original four rows have moved (the Esri
> attribution is restored, #1, and the geocoder defaults to CI-Portal rather than
> Google, #2), and the sweep has been extended with the rows marked "added
> 2026-11-23". The most important change is not in the rows: **Settings → Privacy now
> has a switch for each of four paths** (crash reports, place lookups,
> link previews, and sign-in through Portal). See "The switches" below. The sections
> are updated in place and the original finding is kept as history, because the reason
> each was a problem still applies to the next one like it.

## What leaves the appliance today

| # | Egress | Trigger | Gate | What is sent |
|---|---|---|---|---|
| 1 | **Esri** `server.arcgisonline.com` | Only after browser opt-in | **Map imagery** | Tile coordinates — i.e. which part of the world your memories are in, at what zoom |
| 2 | **CI-Portal** `hub.ci.computer` (default), or **Google** `maps.googleapis.com` (`GEOCODING_PROVIDER=google`), or your own **Photon** server (`GEOCODING_PROVIDER=photon`, nothing sent to a third party) | Forward/reverse geocode, run by pipeline stages and on demand | Settings → Privacy → **Place lookups** (on by default); provider choice; Portal needs the appliance's device key (`HUB_API_KEY`, empty by default; a Hub paired with Portal supplies it); Google needs `GEOCODING_API_KEY` / `GOOGLE_MAPS_KEY`; Photon needs `GEOCODING_PHOTON_BASE_URL` | Free-text location strings and coordinates **derived from user records** |
| 3 | **unpkg.com** | Opening `/api/graphiql` | None (route is unauthenticated-by-route, developer-facing) | Nothing user-specific; pulls React + GraphiQL from a CDN |
| 4 | **TMDB** `api.themoviedb.org` | `media.streamingAvailability` (`GetStreamingAvailabilityTool`) | `TMDB_API_KEY` | Media titles / queries |
| 5 | **Google Fonts** `fonts.googleapis.com`, `fonts.gstatic.com` (added 2026-11-23) | Every page load of the web app | **None** | The browser's own request for the Manrope stylesheet and font files, so Google sees the visitor's address and browser details. Nothing from your records. |
| 6 | **Hosts named in your own links** (added 2026-11-23): provider oEmbed endpoints (YouTube, Spotify, Vimeo, SoundCloud, Dailymotion, X), Wikidata and Wikipedia for film and show titles, and, when `UNFURL_OPEN_GRAPH` is on (default), any public web page a link points to | The daily `enrich.unfurl` pipeline stage (scheduled runs stay inside the 01:00 to 06:00 enrichment window) and on-demand sweeps | Settings → Privacy → **Link previews** (on by default); `UNFURL_ENABLED=false` turns it off for the whole appliance | The link URL, with the fixed user agent `CI-Server/1.0 (+https://ci.computer; link preview)`, no cookies. At most 2 requests per second per host by default. |
| 7 | **Sentry** (added 2026-11-23) | When something crashes; traced requests and recorded web sessions are also sampled | Reports are sent only where a DSN is configured. For the API and web app: the production compose file reads `SENTRY_DSN_API` (empty by default) for the API, and the web build reads `VITE_SENTRY_DSN`; Settings → Privacy → **Crash reports**; `CI_TELEMETRY=off` or `CI_LOCAL_ONLY=true` force it off. The HBPE and summary services read `SENTRY_DSN_HBPE` and `SENTRY_DSN_SUMMARY` (both empty by default); `CI_TELEMETRY=off` or `CI_LOCAL_ONLY=true` turns them off | Error details such as stack traces and the app version. A web build with a DSN also records performance traces and session replays (by default 0.1 of sessions and every session with an error; text masked, media blocked), and the Python services sample traces and profiles at 0.1 with logs and metrics on ([error reporting](../operations/error-reporting.md)). The code is set not to attach IP addresses, cookies or request bodies |
| 8 | **CI-Portal** (added 2026-11-23) | Connecting Google, Microsoft and similar services starts through Portal | Settings → Privacy → **Sign-in through Portal** | The OAuth connection request. Services already connected keep working when the switch is off; new ones need your own OAuth credentials. |
| 9 | **Hugging Face** (added 2026-11-23) | First HBPE labeling run when no chat endpoint is configured (`HBPE_LABEL_API_BASE` and `LLM_API_BASE` both empty), unless the file is already cached | Setting a chat endpoint, or `QWEN_GGUF_PATH` to a local file | A download request for the model file `unsloth/Qwen3.5-0.8B-GGUF`; no records are sent |
| 10 | **Whatever `LLM_API_BASE` and `LLM_EMBEDDING_API_BASE` point at** (added 2026-11-23) | Chat, embeddings, summaries and HBPE labeling | Where you point them. Nothing in Memory checks that the endpoint is on the box. | Prompts, including recalled memory text, and text to embed. If the endpoint is on the box or a Hub on your network, this stays local. |
| 11 | **Whatever `EXTRACTION_LLM_URL` points at** (added 2026-11-27) | Agent-memory compaction, when the URL is set | Unset by default; compaction itself is behind `ENABLE_AGENT_MEMORY_COMPACTION`, and `POST /api/memory/compact` runs it on demand | Agent note fragments |
| 12 | **Whatever `DECISION_MODEL_URL` points at** (added 2026-11-27) | The HBPE sidecar's decision calls, the planning scans' pre-filter among them, and the labeler's decision step when it has no endpoint of its own | Unset by default | The text being scored, and the passages for a rerank |

Only **#1 and #5 fire in every browser session** with no key, connector or configuration. The two
background paths that are on by default are #2 (whenever places need resolving, on an appliance that
has a Portal device key) and #6 (whenever your content contains links); both can be switched off in
Settings → Privacy. #2 now goes to CI-Portal by default rather than to Google.

### The switches

Settings → Privacy lists the four paths in this order: **Crash reports**, **Place lookups**,
**Link previews** and **Sign-in through Portal**. Each is on by default (`OUTBOUND_DEFAULT_ENABLED`),
and the state is stored in `ci.outbound_settings`. The page says "The few things that can leave
this appliance. Each one can be switched off.", and its (?) help adds "Your memory stays on this
appliance. Everything else (search, chat with a local model, sync) never leaves." Read both beside
the table: rows 1, 3, 4, 5, 9, 10, 11 and 12 have no switch on that page. The switches are appliance-wide.
Any signed-in user can read them; changing one needs an administrator (`ApplianceAdminGuard`, which
also admits anyone on an appliance with no live accounts), and the page shows "Only an administrator
can change these." to everyone else.

An operator kill switch wins over the user's switch: with `CI_TELEMETRY=off`, `CI_LOCAL_ONLY=true`
or `UNFURL_ENABLED=false`, the matching row shows as locked and turning it on is refused. Turning
a path off is always accepted. A path that is off holds its pipeline stages instead of failing
them, so switching it back on resumes where it stopped.

### #1 — Map imagery

The map starts with imagery off, including previews of unsaved pins. Map controls and
Settings → Privacy → Map imagery offer Esri with attribution or a same-origin tile template.
The preference lives in this browser. Enabling Esri shares the viewed area and zoom for each
tile. A same-origin template may still proxy an external source, so check the tile server as well.
There is no automatic switch to Esri when private tiles fail. Place lookups are independent.

### #2 — Geocoding: Portal by default, Google by opt-in

`config.geocoding.provider` (`GEOCODING_PROVIDER`) selects the bound provider, and it defaults to
**`portal`** (the `geocoding` block of `backend/apps/api/config/default.json`).
[`selectGeocodeProviderClass`](../../backend/apps/api/src/domains/geocode/index.ts) binds
`PortalGeocodeProvider` unless the value is exactly `google` or `photon`. All three classes are
registered so any can be selected without a module rebuild.

That closes the *original* finding — which was that
[`GoogleGeocodeProvider`](../../backend/apps/api/src/domains/geocode/services/GoogleGeocodeProvider.ts)
was the only provider bound to `GEOCODE_PROVIDER`, with no way to pick another, and that a missing
key merely warned rather than refused, making the geocoder *accidentally* opt-in: off because a key
was absent, not because anyone consented.

What it does **not** close is the egress. An appliance with a Portal device key posts to CI-Portal
by default (`POST /api/geocode`, `POST /api/geocode/reverse` under `config.geocoding.portalBaseUrl`, by
default the Portal the appliance is paired with, `https://hub.ci.computer` when it names none) in batches of up to 100 items, each address truncated at 512 characters
to mirror Portal's own ceiling. The strings are still **derived from user records**; what changed is
who receives them and that the appliance no longer has to hold a provider key. State it that way in
any disclosure: where the appliance has a Portal device key, geocoding leaves the box by default,
to a first-party service.

That includes where a person's phone has been. Three paths send an exact position from a phone:

- **Use my location** on the add-place sheet sends the one it reads, at once.
- A photo or video with a time but no GPS is described with the position recorded nearest to it, which
  is looked up unless one of the person's own places is close by (`CaptureContextService.test.ts`).
- `enrich.position_reverse` runs once a day and sends one position for each ~11 m cell with a stay:
  fixes in at least five different minutes, all within an hour of one of them
  (`PositionReverseStage.integration.spec.ts`). The phone apps pause while the phone is still, so an
  ordinary stop rarely gets there. Somebody who keeps moving around one place can, and so can an
  imported track.

Portal may pass a position on to an outside geocoding service. The location dialogs, the add-place
sheet, the iPhone prompts and Settings → Privacy tell people this and have to change with it
(`LocationSection.test.tsx`, `CurrentLocationField.test.tsx`,
`nativeAppConfig.node.test.ts`, `PrivacySection.test.tsx`). With **Place lookups** off, a lookup that was
already queued is not sent either (`PipelineSliceListener.spec.ts`, `GeocodeBatchListener.test.ts`,
`PortalGeocodeProvider.test.ts`).

Esri sends where you are looking; the geocoder is sent what your records say.

### The map's route lines — Google Directions (**removed** 2026-12-24)

The original finding, for the record: this page did not list it. With a Google Maps key configured,
which a Hub paired with Portal supplies, the browser sent places from your map to Google: up to the
50 most recent matching its filters at a time, one Directions request for each consecutive pair.
**Place lookups** did not cover it. Releases before v2026.12.17 could send them as soon as the map
was opened; v2026.12.17 through at least v2026.12.23.1 send them when routes are turned on.

The line is now drawn in the browser, straight from one place to the next
([`RouteLayer.tsx`](../../frontend/apps/web/src/components/Map/RouteLayer.tsx)).
`GET /api/config/maps`, which the web app used to fetch the key, is gone, and the gateway's
Content-Security-Policy no longer allows Google Maps scripts or connections.

This covers the map only. Places can still reach Google through place lookups (#2), which go to
CI-Portal by default, where an outside geocoder may be asked, or straight to Google with
`GEOCODING_PROVIDER=google`; and through link previews (#6), which fetch Google Maps links found
in your content.

## Operating guidance

Settings → Privacy shows the configured geocoder and its origin. The appliance-wide place lookup
switch defaults to enabled. A self-hosted Photon endpoint can be selected independently of
imagery. It does not change link previews, other apps or the fallback chain on Portal.
Use [the operator guide](../../infrastructure/photon/README.md) to verify coverage and routing.
Review any onward traffic from your chosen server before making claims about data residency.
