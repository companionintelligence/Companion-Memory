# Companion Memory Desktop (macOS / Windows / Linux)

A native desktop app (Tauri) that brings up CI-Server's own Docker Compose
stack **locally** and shows it — a local orchestrator, not a thin client.

This is architecturally different from [`frontend/apps/ios`](../ios) and
[`frontend/apps/android`](../android): those wrap the built web app and point
it at a **remote**, already-running CI-Server appliance. This app manages its
**own local** backend: it starts CI-Server's containers on your machine, waits
for them to become healthy, then shows the real web UI.

## How it works

1. On launch, the app copies its bundled compose files
   (`docker-compose.yml`, `docker-compose.production.yml`, and a desktop-only
   overlay, `docker-compose.desktop.yml`) into an OS-appropriate app-data
   directory, and writes a `.env` alongside them (none of Memory's own
   secrets — see below).
2. It runs `docker compose --profile production up -d` against those files.
3. A splash page (`bootstrap/`) polls a Rust-backed health check
   (`gateway`'s `/api/health`, which proxies to `api`'s own health endpoint)
   every second. It sets no time limit on a start that is still under way: the
   first one downloads the images and often a local model, which can take hours
   on a slow connection. After a few minutes it says so. It reports a failure
   when the app does, or when the start is over and Memory has not answered for
   about 5 minutes.
4. Once healthy, the window navigates (`window.location.replace()`) to
   `http://127.0.0.1:8642/` — from that point on it's the real CI-Server web
   app, served by the `gateway` container, on a normal same-origin browser
   session (standard cookie auth — no CORS/CSRF wiring needed for this app).
5. A tray icon lets you show/hide the window, manually start/stop the stack,
   and view the desktop log, without quitting. Quit leaves the containers
   running, as closing the window does. When the app itself serves their
   model (its own Ollama, the relay in front of one or the Apple bridge), the
   model stops with it. The app keeps `compose/desktop-app/presence.json` up
   to date while it runs (`src-tauri/src/presence.rs`) and the overlay mounts
   that folder into `api`, so the web app and MCP can say that Memory Desktop
   is closed and that opening it brings chat, search and summaries back.

Images are pulled from `ghcr.io/companionintelligence/companion/*` (see
`../../../scripts/publish/images.sh`) at a version tag resolved at build time
by `scripts/sync-compose-resources.cjs` — **never `:latest`** (a stale
`companion/*:latest` tag orphaned once before; see that script's comments).
A released app adds the digest its release signed to each of them, so a tag
that is moved later changes nothing ([SELF-UPDATE.md](SELF-UPDATE.md), "The
server images"). A local build runs the tag as it is.

**None of Memory's own secrets is generated or touched by this app.** `generate-secrets`
(`ci/setup-secrets` → `companion/setup-secrets`) creates every auth/DB secret
into a Docker-managed volume on first boot, exactly as it does for
`make production` — see `../../../infrastructure/setup-secrets/entrypoint.sh`.
The app makes one key of its own (`gateway-proof-key` in its data folder) and
gives it to the `api` container alone. Before it sends the signed-in device's
key to `127.0.0.1:8642`, whatever answers there must prove it has that key, and
the app's own gateway container must be holding the port (`src-tauri/src/device_key.rs`,
test `device_key::tests::sends_nothing_to_a_program_that_cannot_prove_it_is_this_apps_memory`).

## Setup

Prerequisites:

- [Rust](https://rustup.rs) (stable)
- [Docker](https://www.docker.com/products/docker-desktop/) (Compose CLI ≥
  2.24.4, see the note on `!override` below)
- Platform Tauri build dependencies:
  - **macOS**: Xcode Command Line Tools (`xcode-select --install`)
  - **Linux** (Ubuntu/Debian): `build-essential pkg-config curl wget file
    libssl-dev libwebkit2gtk-4.1-dev libgtk-3-dev
    libayatana-appindicator3-dev librsvg2-dev patchelf`, plus `rpm` and
    `libfuse2`/`xdg-utils` if you also want to build/run an AppImage locally
  - **Windows**: WebView2 Runtime (preinstalled on modern Windows), Visual
    Studio Build Tools ("Desktop development with C++")

```bash
cd frontend/apps/desktop
yarn install    # installs @tauri-apps/cli only — this is a standalone project,
                # not part of the root Yarn workspace; see .yarnrc.yml
```

## Run in development

```bash
yarn dev
```

This syncs the compose resources (`scripts/sync-compose-resources.cjs`) —
which resolves `CI_SERVER_IMAGE_TAG` from your current git checkout the same
way `scripts/publish/publish.sh` does — then runs `cargo tauri dev`. That
resolved tag must actually exist under
`ghcr.io/companionintelligence/companion/*`; if you're not on a published
release tag, export one explicitly:

```bash
CI_SERVER_IMAGE_TAG=<a tag publish.yml has pushed> yarn dev
```

The bundled `docker-compose.yml` / `docker-compose.production.yml` come from
that same release (`git show v<tag>:…`), **not your working tree**, unless HEAD
is that release or the script fell back to `dev-<sha>`: a compose change can
depend on images only a newer release has, so compose and images are always
taken from one release. The sync log says which (`synced … from v<tag>`).

Docker must be running (`docker info` should succeed) before launch.

## Build

```bash
yarn build
```

Produces the platform's native bundle(s) via `cargo tauri build` (dmg/app on
macOS, msi/nsis on Windows, deb/rpm on Linux locally — AppImage is added only
in CI where `linuxdeploy` is installed, via `-b deb,rpm,appimage`).

## Updates

Memory Desktop updates itself. It asks `https://dl.ci.computer/memory/latest.json`
when it starts and every 4 hours. When a newer version is ready it says so in
Settings > App updates, in a reminder when the app opens and in the tray menu
("Update to <version>"). It installs nothing until you click.

An update first downloads the new version's server images with Docker while
Memory keeps running on the current ones. Then it downloads the installer,
checks its signature and checksum, installs it (Linux asks for your password)
and restarts into the new version, which recreates the containers in seconds.
Your memories, sources and settings stay in their Docker volumes. If anything
fails before the install, the version you have keeps running.

No backup is made first, and the new version may change the database in place.
You can export your data in Settings > Your data before you update, but that file
goes back only into the same account of the same installation. What it covers:
[Memory Desktop](../../../docs/operations/backup-and-recovery.md#memory-desktop).

A version's server images take about 10 GB of disk. The app keeps those of the
previous version and removes older ones once the new version has stayed up. An
update that Docker has no room for stops before it downloads anything and says
how much space it needs.

**Installs from before the first release with the updater need one manual
update.** Download the newest `desktop-v*` release from
[GitHub](https://github.com/companionintelligence/Companion-Memory/releases) and
install it over the old one. Updates after that come through the app.

How it works, what it trusts, the release side and how to test it:
[SELF-UPDATE.md](SELF-UPDATE.md).

## Icon

`src-tauri/icons/app-icon-source.png` is the Companion Memory store icon (2048×2048) as a
transparent squircle: Tauri applies no platform mask, so a square source would render as a
hard square in the macOS Dock and on Windows. The artwork is the same opaque 1024² icon the
App Store and Play listings show, scaled up and masked with the squircle's alpha. Every other
file in `src-tauri/icons/` is generated from it via `yarn icons` (`tauri icon`) — re-run that
after replacing the source, don't hand-edit the generated sizes.

## Local model (chat + embeddings) without a separate Ollama install

CI-Server's `api` service already treats its chat backend as swappable
(`LLM_API_BASE`/`LLM_API_KEY` override the default `OLLAMA_HOST` fallback —
see `backend/apps/api/src/domains/llm/services/LlmEndpointService.ts`). This
app uses that same mechanism so a first-time user doesn't have to separately
install Ollama and pull a large model just to get chat + RAG embeddings
working. Resolved once per launch, cheapest option first:

1. **You already run Ollama** (something answers `127.0.0.1:11434`) — used
   as-is. Options 2 and 3 are skipped. Nothing is pulled into it unasked.
   When it has the default chat model (`gemma4:e4b`, see option 3), Memory uses
   it wherever it sits in Ollama's list. When it lacks it, Memory uses the
   first local chat model it lists for chat and background work instead
   (Ollama Cloud models are skipped). Settings > Model in the app's window then
   offers "Download recommended model": the app pulls the models of option 3
   that are missing (`nomic-embed-text` for search too) into that Ollama,
   showing progress and any failure, then points Memory at `gemma4:e4b` and
   recreates the containers that read it, as the next launch would.
   `desktop.log` says which model Memory runs on and how to get the default,
   by that button or `ollama pull`. On Linux, one part of option 3
   still applies: when it answers on `127.0.0.1` only (how Ollama's own service
   binds unless you set `OLLAMA_HOST`), the containers cannot reach it, so the
   app puts the same bridge relay described under option 3 in front of it while
   the app runs. The relay holds port 11434 on the bridge gateway address. If
   you restart your Ollama with `OLLAMA_HOST=0.0.0.0` while the app is running,
   Ollama fails with "address already in use"; quit the app first.
2. **Apple on-device (macOS only)** — if Apple Intelligence is available
   (Apple Silicon, macOS 26+, enabled in System Settings), chat is served by
   Apple's on-device `FoundationModels` framework via a small bundled Swift
   CLI (`apple-bridge/`, compiled by `build.rs`), reached through a tiny local
   HTTP shim (`src-tauri/src/local_model/apple_bridge.rs`) that speaks just
   enough of the OpenAI chat-completions protocol for `OpenAiCompatChatDriver`
   to work against it. FoundationModels has no embeddings API, so embeddings
   still come from option 3 below in this configuration — just a much smaller
   download, since no chat-model weights are needed.
3. **Bundled Ollama** — otherwise, this app finds (`ollama` already on PATH)
   or downloads (Ollama's own official release archive, checksum-verified,
   into this app's data directory) a copy of Ollama, runs it on port 11434,
   and pulls two ungated models: `gemma4:e4b` for chat (skipped in
   configuration 2) and `nomic-embed-text` for embeddings. The chat tag must
   equal `DEFAULT_CHAT_MODEL` in `backend/apps/api/src/configuration.ts`, which
   is the source of truth — the sidecar also writes it into the generated
   `.env` as `LLM_DEFAULT_CHAT_MODEL` so the API cannot ask for a model that
   was never pulled. It is the efficient `e4b` tier, not a 1B model: a tag too
   small to hold a JSON schema silently disables the schema-bound features
   (titles, task breakdown, summaries), which is why the earlier `gemma3:1b`
   default was retired.

   The sidecar binds **`127.0.0.1` on every platform**. On macOS and Windows
   that is all it needs: Docker Desktop's VM tunnels `host.docker.internal`
   back to the host's loopback.

   On **Linux** the containers reach the host through
   `host.docker.internal:host-gateway`, which on native Docker Engine is the
   docker bridge gateway rather than the host's loopback — so loopback alone
   would leave `api`/`hbpe-service` unable to call the model while the stack
   still reported healthy. `local_model::bridge_relay` closes that gap: it
   discovers the bridge gateway from the daemon (`docker network inspect
   bridge`) and runs a plain TCP relay bound to **that one address**, forwarding
   to the loopback sidecar.

   This replaced a `0.0.0.0` bind, which was too wide for a reason worth
   recording: Ollama has no server-side authentication on any route, and
   binding non-loopback additionally disables its own host-header guard. Any
   LAN peer could run inference on your GPU and — more seriously — delete and
   recreate models, which the API's "use whatever model is served" fallback
   turns into a persistent model-substitution foothold.

   A single-address bind does not keep the LAN out by itself: Linux delivers a
   packet for the bridge gateway address that arrives on a real network
   interface, and every container on the machine can reach it. So the relay also
   checks each connection's source address and serves only the subnets of the
   appliance's own compose networks (`docker network inspect`, filtered on the
   `com.docker.compose.project` label). Anything else is dropped and logged in
   `desktop.log`.

   A firewall on the host can still drop the containers' connections. The
   app cannot see that from the host: its own request to the gateway
   address goes over loopback, which a firewall always lets through. So once
   Memory is up, the app runs `curl` inside the `api` container against
   `host.docker.internal:11434` (`local_model::container_reach`) and logs the
   outcome in `desktop.log`. A connection that never comes about within five
   seconds means they are being dropped. With ufw on (its default incoming
   policy drops them), the warning names the rule to add, usually
   `sudo ufw allow from 172.16.0.0/12 to 172.17.0.1 port 11434 proto tcp`:
   Docker's address pool as the source and the bridge gateway, the one
   address the containers call, as the destination. It doesn't open the port
   on this computer's LAN address, even on a LAN that also uses
   172.16.0.0/12. The app never changes the firewall itself. This applies to
   your own Ollama in option 1 as well, including one bound to `0.0.0.0`.

   > **Under rootless Docker** no bridge gateway is discoverable (the
   > `host-gateway` alias resolves inside RootlessKit's namespace, moby#47684).
   > The relay is then simply not started and the sidecar stays loopback-only —
   > which is also the arrangement most likely to work there, since slirp4netns
   > forwards from the host's own namespace. It is not silent: `desktop.log`
   > carries a warning naming `docker network inspect bridge`. If the appliance
   > reports model errors on a rootless host, that line is the place to start.

See `src-tauri/src/local_model/mod.rs` for the exact resolution logic and
`ollama_sidecar.rs`/`apple_bridge.rs` for each backend. Known v1 limitations:

- **No tool-calling** on either the Apple bridge or the bundled-Ollama path —
  CI-Server's Intent Catalog tool loop just never sees a `tool_calls` field,
  so it degrades to "answered without calling a tool" the same way any model
  handed tools it can't invoke would.
- The Apple bridge assembles a full SSE response before sending it, rather
  than delivering it token-by-token over the wire — a real but currently
  accepted latency-vs-complexity tradeoff (see that file's module doc
  comment).
- Building the Apple bridge needs **Xcode 26+ with the macOS 26 SDK**
  specifically (`FoundationModels` isn't in older SDKs) — `build.rs` degrades
  to a warning, not a build failure, on anything older, and the app falls
  back to bundled Ollama.
- Windows/Linux installer size grows meaningfully (~1.3–1.5GB) the first time
  the bundled-Ollama fallback actually downloads its own copy, since Ollama's
  official release archives for those platforms bundle CUDA/ROCm; macOS's is
  much smaller (~150MB) since Metal is part of the OS. This only happens for
  users who reach configuration 3 above — most won't.

## "Sign in with CI-Portal"

Works out of the box against production Portal (`https://hub.ci.computer`).
Set `CI_PORTAL_URL` before `yarn dev` / launching the packaged app to point at
a different Portal instead (e.g. `https://hub.companionintelligence.com`, the
dev environment) — `stack_manager.rs` writes it into the generated `.env` as
`OIDC_ISSUER_URL`.

This needed two things neither `docker-compose.yml` nor
`docker-compose.production.yml` set on their own, both added to
`docker-compose.desktop.yml`'s `api` service:

- `OIDC_ISSUER_URL` — unset (the default everywhere else), the "Sign in"
  button redirects nowhere and just fails.
- `APP_BASE_URL` — unset, CI-Server derives the OIDC callback URL from the
  inbound request's `Host` header, but `gateway`'s nginx config forwards
  `Host: $host`, and nginx's `$host` strips the port. That would compute
  `http://127.0.0.1` (port 80, nothing listening) instead of
  `http://127.0.0.1:8642`, and the callback would never arrive. Setting
  `APP_BASE_URL` explicitly skips that derivation.

The browser hands the result back through the `companion://` scheme
(`companion://oidc/callback?code=...`), and the OS passes that URL to the app
as a launch argument. On Linux that only works if the installed launcher's
`Exec` line ends in `%u`, and Tauri's default launcher doesn't. So the deb and
rpm use our own template, `src-tauri/linux/companion-memory.desktop`. Without
it the browser's "Open Companion Memory" starts the app with no URL and sign-in
never finishes. A test in `src/main.rs` checks both the template and the config
that points at it.

## Web apps at another address

Compass at `https://xr.ci.computer` can read a Scanned Place with the key you
create for it. Nothing has to be set. To let a Compass that you host yourself,
or another web app, call this Memory, set `CORS_ALLOWED_ORIGINS` to its exact
address before `yarn dev` / launching the packaged app. Separate several with
commas. `docker compose` reads it from the app's environment. A line in the
generated `.env` does not last, because the app writes that file anew at each
start.

## Connecting Google, Microsoft and other services

Signing in with CI-Portal does not connect these. Their shared sign-in needs the
CI Portal credentials that a paired Hub gives Memory (`HUB_DEVICE_ID`,
`HUB_API_KEY`), and this app has none. Google, Microsoft, Meta, Spotify, GitHub,
Slack, Reddit and Dropbox therefore connect only through a developer app that
the person creates with that service. First-run setup and Sources > Services
mark them "Needs your own developer app". Choosing one shows the steps, and its
details are saved in Settings > OAuth credentials. Importing files needs no such
app.

## A note on the `!override` compose tag

`docker-compose.desktop.yml` uses the Compose Specification's `!override` tag
to replace the gateway's `8642:8642` mapping from `docker-compose.production.yml`
with `127.0.0.1:8642:8642`, so the appliance answers on this machine only.
Compose merges list-valued keys across `-f` files by *concatenation*, so a plain
`ports:` entry would add the loopback mapping beside the all-interfaces one
instead of replacing it. `!override` first shipped in Docker Compose 2.24.4.
Older CLIs ignore the tag and concatenate anyway, so the app checks the version
before it starts the stack and asks you to update Docker/Compose below 2.24.4.

## Deferred for v1

The following exist in CI-Hub's own Tauri desktop app
(`CI-Hub/packages/desktop`) but are deliberately **not** implemented here yet.
Not silently missing — just out of scope for this first pass:

- Docker / GPU-driver **auto-installers** — this app detects Docker's absence
  and links to the download page; it doesn't install Docker or GPU drivers
  for you. (Ollama itself is handled — see "Local model" above — but that's a
  narrower, self-contained download scoped to this app, not a system-wide
  Ollama install the way Docker Desktop would be.)
- GPU host-hardware auto-detection or Docker Desktop VM resource tuning.
- GPU-variant (CUDA/ROCm) image selection — always pulls the CPU-built
  `hbpe-service` image, with GPU device passthrough explicitly disabled (see
  above).
- A watchdog that auto-restarts a crashed stack — the tray shows live status
  and offers manual Start/Stop only.
- mDNS discovery of other appliances on the LAN (not applicable — this app
  only ever manages its own local stack).
- Deep-link pairing like the Hub's (not applicable, for the same reason). The
  `companion://` scheme itself is used, for sign-in; see above.
- Sentry crash reporting for the desktop shell itself.
- ARM Linux and Windows-ARM releases. `desktop-build.yml` builds them on
  request (`-f arm=true`, experimental); `desktop-release.yml` releases
  x86_64 Linux and Windows and the universal macOS app only.
- Persisted window geometry across relaunches.

## CI

- **`desktop-build.yml`** — `workflow_dispatch` only, unsigned. Produces
  downloadable dmg/deb/rpm/appimage/msi artifacts for verification.
  `-f arm=true` adds Linux ARM64 (deb, rpm) and Windows ARM64 (NSIS) legs;
  they are experimental, and a failure there leaves the run green.
- **`desktop-release.yml`** — `workflow_dispatch` only; a `desktop-v*` tag only
  names the version. Every dispatch is a **dry run** unless it passes
  `dry_run=false`: it builds macOS, Windows and Linux, keeps them as run
  artifacts and publishes no GitHub Release, tag or update feed. macOS and
  Windows are signed only on a release or with `sign=true`. A platform with
  none of its signing secrets builds unsigned, says why and is left out of the
  release; a partial configuration fails a run that signs. The workflow's
  header comment names the secrets. The Linux packages are always unsigned (no
  signing convention exists for `.deb`/`.rpm` in this repo).
  A release needs a green `desktop-build.yml` run for the same commit.
  `update-manifest` signs the list of installers and server images before the
  GitHub Release, and `update-feed` puts the release on the update feed after it
  (see [SELF-UPDATE.md](SELF-UPDATE.md)). Without
  `MEMORY_DESKTOP_UPDATE_SIGNING_KEY` and `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA`
  nothing is released, because the app starts only the images on a signed list.
  Without `CF_R2_DL_API_TOKEN` and `CF_ACCOUNT_ID`, `update-feed` skips with a
  warning.
