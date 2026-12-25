# Third-party egress from Companion Memory

Companion Memory's central claim is that your records stay on hardware you own. This document
records where that is *not* currently true, so the claim can be stated accurately and the gaps
closed deliberately.

This is **not an exhaustive audit.** It is what a targeted sweep of `backend/apps/api/src` and
`frontend/apps/web/src` turned up while correcting the product video's narration (see
[`video/README.md`](../../video/README.md)). User-initiated OAuth connectors — Google, Microsoft —
are out of scope: the user explicitly connects those and the data flow is the point of the feature.

> **Status 2026-11-27.** This page matches Companion Memory v2026.11.26, the latest
> release, and `main`; the files named below are the same in both. Since the first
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
| 1 | **Esri** `server.arcgisonline.com` | Every map render | **None** | Tile coordinates — i.e. which part of the world your memories are in, at what zoom |
| 2 | **CI-Portal** `hub.ci.computer` (default), or **Google** `maps.googleapis.com` (`GEOCODING_PROVIDER=google`), or your own **Photon** server (`GEOCODING_PROVIDER=photon`, nothing sent to a third party) | Forward/reverse geocode, run by pipeline stages and on demand | Settings → Privacy → **Place lookups** (on by default); provider choice; Portal needs the appliance's device key (`HUB_API_KEY`, empty by default; a Hub paired with Portal supplies it); Google needs `GEOCODING_API_KEY` / `GOOGLE_MAPS_KEY`; Photon needs `GEOCODING_PHOTON_BASE_URL` | Free-text location strings and coordinates **derived from user records** |
| 3 | **unpkg.com** | Opening `/api/graphiql` | None (route is unauthenticated-by-route, developer-facing) | Nothing user-specific; pulls React + GraphiQL from a CDN |
| 4 | **TMDB** `api.themoviedb.org` | `media.streamingAvailability` (`GetStreamingAvailabilityTool`) | `TMDB_API_KEY` | Media titles / queries |
| 5 | **Google Fonts** `fonts.googleapis.com`, `fonts.gstatic.com` (added 2026-11-23) | Every page load of the web app | **None** | The browser's own request for the Manrope stylesheet and font files, so Google sees the visitor's address and browser details. Nothing from your records. |
| 6 | **Hosts named in your own links** (added 2026-11-23): provider oEmbed endpoints (YouTube, Spotify, Vimeo, SoundCloud, Dailymotion, X), Wikidata and Wikipedia for film and show titles, and, when `UNFURL_OPEN_GRAPH` is on (default), any public web page a link points to, other than the Google links in #6 below | The daily `enrich.unfurl` pipeline stage (scheduled runs stay inside the 01:00 to 06:00 enrichment window) and on-demand sweeps | Settings → Privacy → **Link previews** (on by default); `UNFURL_ENABLED=false` turns it off for the whole appliance | The link URL, with the fixed user agent `CI-Server/1.0 (+https://ci.computer; link preview)`, no cookies. At most 2 requests per second per host by default. Google Maps, Maps short links and Google Search queries are refused, at the first request or after a redirect. |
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

### #1 — Esri basemap, and the attribution (**fixed**)

[`frontend/apps/web/src/components/Map/Map.tsx`](../../frontend/apps/web/src/components/Map/Map.tsx)
hardcodes Esri's World Imagery tile service (`server.arcgisonline.com/ArcGIS/rest/services/World_Imagery`). It now carries
`attribution={MAP_IMAGERY_ATTRIBUTION}`, the string "Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community", and the
`attributionControl` prop on the `MapContainer` defaults to `true`, so Leaflet renders
`.leaflet-control-attribution` again. The source carries a comment pointing back at this document
explaining why it stays on.

The original finding, for the record: the control was switched off and the `<TileLayer>` carried no
`attribution` prop, so the product displayed **no basemap attribution at all**. That was two
problems at once — a **disclosure** one (the one place the UI would name a third party was off, so
a user had no way to learn the imagery is Esri's or that rendering it contacts Esri) and a **terms**
one (Esri's World Imagery service requires the credit; suppressing it is a licensing problem, not a
styling choice).

> This is also why removing the `.leaflet-control-attribution` mask from
> [`video/storyboard.json`](../../video/storyboard.json) changed no pixels at the time: the mask was
> hiding an element that did not then exist. Now that the control renders, a re-shot
> `memory-map-view` would show it — see the note under Recommendation 1.

The egress itself is unchanged: rendering the map still contacts Esri on every tile.

A Google Maps link stored in your records is a different path from the basemap. Link previews used to
request such links from Google; see #6 below.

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
by default (`POST /api/geocode`, `POST /api/geocode/reverse` under `config.geocoding.portalBaseUrl`, default
`https://hub.ci.computer`) in batches of up to 100 items, each address truncated at 512 characters
to mirror Portal's own ceiling. The strings are still **derived from user records**; what changed is
who receives them and that the appliance no longer has to hold a provider key. State it that way in
any disclosure: where the appliance has a Portal device key, geocoding leaves the box by default,
to a first-party service.

Esri sends where you are looking; the geocoder is sent what your records say.

### #6 — Google Maps and Search links in your records (**fixed**)

Link previews used to fetch Google's links like any other, and records are full of ones that name a
place: a Takeout Maps review or saved place is a `google.com/maps/…` or `maps.google.com/?q=<address>`
link, a chat location pin is `maps.google.com/?q=<lat>,<lng>` or a `maps.app.goo.gl` short link, and a
browsing history holds every search. Fetching one for its title sent the place id, the coordinates or the
search text to Google from the appliance, with nobody clicking anything.

Added 2026-12-25, in no release when written. These are never requested
([`placeToGoogle.ts`](../../backend/apps/api/src/domains/embed/placeToGoogle.ts)):

- Google Maps, Earth, local and travel pages on every Google country domain, and the Maps API and tile
  hosts;
- the short links that stand for a place, such as `maps.app.goo.gl`, `goo.gl/maps`, `g.page`, `g.co/kgs`
  and `plus.codes`;
- Google Search links with a query, and Google addresses that pass one of these along (`/url`, a consent
  or sign-in `continue`).

The check is in `UnfurlFetcher`, before each request, so it also covers a redirect from another site, an
oEmbed address a page advertises and the copy of a page's preview picture. Without a local copy the
browser loads that picture itself, so a Google map image is not handed to the browser either, and for a
preview stored before this nothing more is requested. Every other link is previewed as before, Google
Docs, Drive, Photos and Play included.

**Still requested:** Google Calendar "add event" links, which can carry a `location`; Google Photos
searches, which put the search in the path; Waze links; and `share.google` and `search.app` short links,
whose target is unknown without asking (a redirect from one into the list above is still refused).

## Recommendation

**1. ~~Restore attribution~~ — done.** The `TileLayer` carries its `attribution` string and the
control renders. Nothing presentational is left to do here: the committed `memory-map-view` pair
predated the restored control, and it was deleted on 2026-09-17 rather than re-shot — it was taken
against a real personal corpus and no scene has used it since the narrative re-cut
(`video/README.md` § "What is committed"). A scene that brings the map back shoots it in both
viewports against the real-corpus stage (`video/stage.real-corpus.sh`), with the control in frame.

**2. Self-host the basemap (the real answer for #1).** Still open. An appliance that ships its own
tiles is the only version of this product where "opens on hardware you own" is unqualified.
Protomaps/PMTiles is the natural fit: a single-file archive served by the appliance, no tile server
to operate, and a planet-scale basemap is ~100 GB with far smaller regional extracts. On a 2 TB NVMe
box that is affordable; the storyboard's own hardware line (128 GB RAM / 2 TB NVMe) says so. Keep
Esri as an explicit, labelled fallback for users who want satellite imagery and accept the egress.

**3. Make geocoding consented, and give it a local option (partly done).**

- **A choice of provider — done.** `GEOCODING_PROVIDER` selects between Portal and Google, and
  Portal is the default, so the appliance no longer needs a Google key at all.
- **Consent, not config — partly done.** Settings → Privacy → **Place lookups** now states that
  "Place names and coordinates go through CI Portal, or to the place server set up by whoever runs this
  appliance", and the user can switch it off. The switch is on
  by default, and the provider itself (Portal, Google or Photon) is still a config value that the page
  does not show. Choosing a default is not the same as obtaining consent.
- **A local provider — available, off by default.** `GEOCODING_PROVIDER=photon` sends lookups to a
  Photon server you run ([`infrastructure/photon`](../../infrastructure/photon/README.md)), on the
  appliance or on another machine you control. Portal stays the default because the planet database
  is too large for most appliances.

Until 2 and the open halves of 3 land, "your records never leave it" is not a claim the product can
carry, which is why the video no longer makes it. The Privacy settings screen words it as "The few
things that can leave this appliance".

<!-- sources: memory-rel:frontend/apps/web/src/components/Map/Map.tsx:22-28,92-128; memory-rel:frontend/apps/web/index.html:17-19; memory-rel:frontend/apps/web/src/pages/SettingsPage/sections/PrivacySection.tsx:19-45,100-106; memory-rel:backend/apps/api/src/common/outbound/types.ts:14-34; memory-rel:backend/apps/api/src/common/outbound/locks.ts:28-70; memory-rel:backend/apps/api/src/domains/privacy/controllers/OutboundPolicyController.ts:35-55; memory-rel:backend/apps/api/src/domains/pipeline/outboundHolds.ts; memory-rel:backend/apps/api/src/domains/embed/services/UnfurlFetcher.ts:28-44; memory-rel:backend/apps/api/src/domains/embed/placeToGoogle.ts; memory-rel:backend/apps/api/src/domains/graphql/loaders/UnfurlLoader.ts; memory-rel:backend/apps/api/src/domains/embed/resolvers/OEmbedResolver.ts:19-24; memory-rel:backend/apps/api/src/configuration.ts:1535-1560,1824-1833; memory-rel:backend/apps/api/config/default.json (unfurl, geocoding); memory-rel:.env.default (HUB_API_KEY); memory-rel:backend/apps/api/src/instrument.ts; memory-rel:frontend/apps/web/src/lib/telemetry.ts:276-300; memory-rel:docker-compose.production.yml:68; memory-rel:docker-compose.yml:73-76,153-156; memory-rel:backend/apps/hbpe/src/ci/hbpe/api.py:43; memory-rel:backend/apps/summary/src/ci/summary/api.py:28; memory-rel:backend/packages/telemetry/src/ci/telemetry/__init__.py:90-100; memory-rel:backend/apps/api/src/domains/geocode/services/PortalGeocodeProvider.ts:22,31,188-202; memory-rel:backend/apps/hbpe/src/ci/hbpe/config.py:95-126; hub-rel:packages/backend/src/modules/app-lifecycle/device-key-refresh.service.ts:12-19; the Memory files are the same in memory -->
