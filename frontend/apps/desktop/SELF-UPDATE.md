# Memory Desktop updates

How Memory Desktop updates itself, how a release reaches it and how to test it.

Installs from before the first release with the updater can't update themselves. Their owners
install one release by hand from
[GitHub](https://github.com/companionintelligence/CI-Server/releases) (the `desktop-v*`
releases). From then on updates come through the app.

## The feed

The updater is Companion Hub's (`packages/desktop/src-tauri/src/updater.rs` and
`docs/DESKTOP-AUTO-UPDATE.md` in Companion-Hub), copied into `src-tauri/src/updater/` and changed
where Memory differs. Both apps share the download buckets, so Memory keeps to a folder of its own:

```text
dl.ci.computer/memory/latest.json                    {"version":"2026.11.26","date":"..."}
dl.ci.computer/memory/v<version>/manifest.json       installers (url, size, sha256) and server images
dl.ci.computer/memory/v<version>/manifest.json.sig   Ed25519 signature of manifest.json
dl.ci.computer/memory/v<version>/macos/universal/    Companion.Memory_<version>_universal.dmg
dl.ci.computer/memory/v<version>/windows/x64/        the .msi and the -setup.exe
dl.ci.computer/memory/v<version>/linux/deb/x64/      the .deb
dl.ci.computer/memory/v<version>/linux/rpm/x64/      the .rpm
```

| Build | Feed | Bucket | Signing key secret |
| --- | --- | --- | --- |
| production (`update_feed=production`, what `release.yml` runs) | `https://dl.ci.computer/memory` | `dl-prod` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY` |
| dev (`update_feed=dev`) | `https://dl-dev.ci.computer/memory` | `dl-dev` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_DEV` |
| local (`yarn build`, `yarn dev`) | the dev feed | | |

`CI_MEMORY_ENVIRONMENT=production` at build time picks the production feed and key. Anything else
reads the dev feed and trusts only the dev key.

## When it looks and what it offers

The app asks `latest.json` 20 seconds after it starts and every 4 hours after that
(`src/app_update.rs`). It also asks when you press Check now. A newer version shows up three ways:

- Settings > App updates, a page the web app shows only inside Memory Desktop. It has the version,
  the sizes, "What's new" (the GitHub release) and Update and restart.
- A reminder toast with Later and Update now, once per version, when the app opens.
- "Update to <version>" in the tray menu, right under Show.

The reminder and the tray item follow "Tell me when an update is ready" on the same page. The app
keeps that setting in its data folder (`update-reminders-off`), so the tray knows it too.

Nothing installs without a click. The checks only look.

## What an update does

1. It checks the release again: it reads `latest.json` and the version's manifest and verifies
   the signature (below). What it installs comes from that manifest, never from the page: the
   commands the page may call take no URL, version or file.
2. It pulls the new server images. The manifest lists every image the new version's compose files
   name, with its download size per platform. The app runs `docker pull` for each one with the same
   `docker` and daemon the stack runs on (`stack_manager::docker_command`). Memory keeps running on
   the old images meanwhile. Images already here are skipped, so a second try resumes. The progress
   counts the layers as `docker pull` finishes them, so the bar moves a layer at a time.
3. It downloads the installer for this computer, in the format it was installed from: the `.dmg`
   on macOS, the `.msi` when the app is under Program Files and the NSIS `-setup.exe` otherwise on
   Windows. On Linux it's the `.deb` or `.rpm`, whichever package owns the running program
   (`dpkg-query -S`, `rpm -qf`, then `/etc/os-release`). It checks the size and SHA-256 against the
   manifest.
4. It installs it. macOS: mounts the DMG, checks the app's code signature, copies it beside the old
   one and swaps them. Linux: `pkexec dpkg -i` or `pkexec rpm -U --replacepkgs`, so the computer asks
   for a password. Windows: checks the Authenticode signature, then a helper script runs the
   installer once the app has closed (`msiexec /passive` for the MSI, which needs Windows' elevation
   prompt, or `/S` for the NSIS installer) and opens the new version.
5. It starts the new version and closes, the way Quit does: the containers keep running and the
   model processes this app started stop. The new version's `compose up` recreates the containers
   whose image changed, from the images step 2 pulled, so the restart takes seconds. Your data is in
   Docker volumes that keep their names across versions.

If anything in steps 1 to 4 fails, nothing is installed and the old version keeps running. The page
says what went wrong and links to the release to install by hand. Images pulled before a failure
stay and the next try reuses them.

There is no "update listener" as Companion Hub has, since no browser tab needs to update Memory
Desktop from outside its window.

## What the app trusts

- The signature. `manifest.json` comes from the same bucket as the installers, written with the
  same token, so its hashes alone prove nothing. The release workflow signs it in a job that has the
  signing key and no R2 token. The app accepts it only when one of the public keys in
  `src/update_signature.rs` signed it. The signed message starts with
  `companion-memory desktop update manifest v1\n`. Companion Hub's prefix is different, so a Hub
  manifest never passes as a Memory one, whatever key signed it.
- The URL: the feed host only, over https, under `/memory/`, with no `..` in any form. A redirect
  that leaves that folder is not followed.
- The installer: its size and SHA-256 from the signed manifest. On macOS the app bundle must be
  signed by Developer ID team `68U45V853Y` as `computer.ci.app.server`. On Windows the Authenticode
  signature must be valid and by `CN=Lifescope Inc, O=Lifescope Inc`. Both were read off the
  2026.11.26 installers (`src/installer_signature.rs`).
- The date. Each build carries `CI_MEMORY_BUILD_DATE`. A manifest dated earlier is a replayed
  older release and is refused.
- The images: each must be a plain reference with a tag or digest (`src/updater/images.rs`).

## Versions

Memory Desktop carries the server's calendar version: `2026.11.26`, or `2026.11.26.1` for a re-cut.
Tauri builds a re-cut as `2026.11.26` (three numbers at most; `scripts/release/release-plan.mjs`), so
the release workflow stamps the full version into `CI_MEMORY_BUILD_VERSION` and the app compares on
that. The rules are `compareVersions` in `release-plan.mjs`: numbers compare as numbers, a missing part
is 0, a pre-release is older than its release. A local build has no stamp and is its Cargo version,
`0.1.0`, so every release counts as newer.

## The release side

`desktop-release.yml` stamps `CI_MEMORY_ENVIRONMENT`, `CI_MEMORY_BUILD_VERSION` and
`CI_MEMORY_BUILD_DATE` into all three builds. After the GitHub Release it runs two jobs:

- `update-manifest` syncs the compose files at the bundled image tag, lists their images
  (`scripts/release/desktop-server-images.mjs`, which fails when an image isn't in its registry),
  writes `manifest.json` (`build-desktop-manifest.mjs`) and signs it (`sign-desktop-manifest.mjs`).
  The signer refuses a key `update_signature.rs` doesn't list for that feed, so a release can't ship
  a manifest its own app would refuse.
- `update-feed` uploads it all with `upload-desktop-r2.sh`. It writes under `memory/` only and
  deletes nothing. `memory/latest.json` goes last, once every installer is up and every server
  image is in its registry. On production it also waits for all four platform keys
  (`darwin-aarch64`, `darwin-x86_64`, `windows-x86_64`, `linux-x86_64`), so a run that skipped a
  lane leaves the feed on the previous version.

Secrets, all repository secrets:

| Secret | What |
| --- | --- |
| `MEMORY_DESKTOP_UPDATE_SIGNING_KEY` | Ed25519 private key, PKCS#8 PEM, for the production feed |
| `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_DEV` | the same for the dev feed |
| `CF_R2_DL_API_TOKEN` | Cloudflare API token with object write on `dl-prod` and `dl-dev` (the Hub's) |
| `CF_ACCOUNT_ID` | the Cloudflare account that owns them (the Hub's) |

Without them the two jobs skip with a warning on the run page and the GitHub Release goes out as
before.

To make a key: `openssl genpkey -algorithm ed25519 -out production.key`. Its public half, for
`update_signature.rs`, is
`openssl pkey -in production.key -pubout -outform DER | tail -c 32 | xxd -p -c 64`.

To rotate one: add the new public key to the list in `update_signature.rs` and release. Only then
sign with the new key. Every install that took that release accepts either. Drop the old key a
release later.

## Testing

From the repository root:

```bash
(cd frontend/apps/desktop/src-tauri && cargo test)        # updater, signature, images, versions
yarn node --require ./scripts/pnp-tsx-compat.cjs --import tsx --test scripts/desktop-update-manifest.test.ts
(cd frontend/apps/web && yarn vitest run src/pages/SettingsPage src/components/DesktopUpdate)
```

The Rust tests include a local feed end to end (check, manifest, signature, download, checksum) and
the order of the update's steps with stand-ins for Docker and the installer.

A local feed works in debug builds only. Release builds ignore both variables below.

```bash
# A throwaway key the debug build accepts and a keys file that lists it for the signer
openssl genpkey -algorithm ed25519 -out /tmp/feed.key
PUB=$(openssl pkey -in /tmp/feed.key -pubout -outform DER | tail -c 32 | xxd -p -c 64)
printf 'const PRODUCTION_UPDATE_KEYS: &[&str] = &[];\nconst DEV_UPDATE_KEYS: &[&str] = &["%s"];\n' "$PUB" > /tmp/feed-keys.rs

# artifacts/release-linux/deb/<a .deb built with yarn build>, then:
node scripts/release/desktop-server-images.mjs frontend/apps/desktop/src-tauri/resources "$(cat frontend/apps/desktop/src-tauri/resources/image-tag.txt)" /tmp/server-images.json
RELEASE_VERSION=2026.12.1 DOWNLOAD_BASE_URL=http://127.0.0.1:8765/memory \
  node scripts/release/build-desktop-manifest.mjs artifacts /tmp/server-images.json /tmp/manifest.json
MEMORY_DESKTOP_UPDATE_SIGNING_KEY="$(cat /tmp/feed.key)" \
  node scripts/release/sign-desktop-manifest.mjs /tmp/manifest.json dev /tmp/feed-keys.rs

# Lay out /tmp/feed/memory/ as the table at the top, with latest.json naming 2026.12.1, then
python3 -m http.server 8765 -d /tmp/feed &
CI_MEMORY_UPDATE_BASE_URL=http://127.0.0.1:8765/memory CI_MEMORY_UPDATE_PUBLIC_KEY=$PUB yarn dev
```

A dev app uses the same data folder and compose project (`ci-server-desktop`) as an installed
Memory Desktop, so do this on a computer whose Memory you can restart.

Before a release goes to production, run it on the dev feed first: dispatch `desktop-release.yml`
with `update_feed=dev`, then update a dev build of the previous version on Linux (`.deb` and `.rpm`),
macOS and Windows. Afterwards your memories, sources and settings should all be there. A broken
download or a bad signature should leave the old version running.
