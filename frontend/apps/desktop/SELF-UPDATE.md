# Memory Desktop updates

How Memory Desktop updates itself, how a release reaches it and how to test it.

Installs from before the first release with the updater can't update themselves. Their owners
install one release by hand from
[GitHub](https://github.com/companionintelligence/Companion-Memory/releases) (the `desktop-v*`
releases). From then on updates come through the app.

## The feed

The updater is Companion Hub's (`packages/desktop/src-tauri/src/updater.rs` and
`docs/DESKTOP-AUTO-UPDATE.md` in Companion-Hub), copied into `src-tauri/src/updater/` and changed
where Memory differs. Both apps share the download buckets, so Memory keeps to a folder of its own:

```text
dl.ci.computer/memory/latest.json                    {"version":"2026.11.26","date":"..."}
dl.ci.computer/memory/v<version>/manifest.json       installers (url, size, sha256) and server images
dl.ci.computer/memory/v<version>/manifest.json.sig   Ed25519 signature of manifest.json
dl.ci.computer/memory/v<version>/manifest.json.slh-dsa.sig   SLH-DSA-SHA2-128s signature of manifest.json
dl.ci.computer/memory/v<version>/macos/universal/    Companion.Memory_<version>_universal.dmg
dl.ci.computer/memory/v<version>/windows/x64/        the .msi and the -setup.exe
dl.ci.computer/memory/v<version>/linux/deb/x64/      the .deb
dl.ci.computer/memory/v<version>/linux/rpm/x64/      the .rpm
```

| Build | Feed | Bucket | Signing key secrets |
| --- | --- | --- | --- |
| production (`update_feed=production`, what `release.yml` runs) | `https://dl.ci.computer/memory` | `dl-prod` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY`, `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA` |
| dev (`update_feed=dev`) | `https://dl-dev.ci.computer/memory` | `dl-dev` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_DEV`, `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA_DEV` |
| local (`yarn build`, `yarn dev`) | the dev feed | | |

`CI_MEMORY_ENVIRONMENT=production` at build time picks the production feed and keys. Anything else
reads the dev feed and trusts only the dev keys (test: `updater::tests::the_feed_is_the_memory_folder_on_the_download_hosts`).

The manifest is signed twice, and the app installs nothing unless both signatures verify
(`src-tauri/src/update_signature.rs`; the decision is Companion Hub's
`docs/adr/003-post-quantum-update-signing.md`):

- Ed25519 over `companion-memory desktop update manifest v1\n` followed by the manifest's exact bytes.
  Installs from before the second signature read only this one.
- SLH-DSA-SHA2-128s, a post-quantum signature whose security rests on SHA-256 alone, over
  `companion-memory desktop update manifest slh-dsa-sha2-128s v1\n` followed by the manifest's exact
  bytes. It still holds if Ed25519 is broken, by a quantum computer or otherwise.

Either one alone is refused (`update_signature::tests::refuses_either_signature_alone_or_the_two_swapped`,
`updater::tests::an_update_is_refused_when_the_manifest_is_unsigned_or_signed_by_another_key`). The
prefixes are Memory's own, so a manifest signed for Companion Hub never verifies here
(`update_signature::tests::refuses_an_slh_dsa_signature_without_its_own_prefix`).

Test names below are the Rust tests in `src-tauri` (`cargo test <name>`), the script tests in
`scripts/desktop-update-manifest.test.ts` and the web tests in `frontend/apps/web`.

## When it looks and what it offers

The app asks `latest.json` 20 seconds after it starts and every 4 hours after that (test:
`app_update::tests::the_first_check_waits_20_seconds_and_the_rest_come_every_four_hours`). It also
asks when you press Check now (`AppUpdatesSection.test.tsx`, "checks now and says what the check
failed with"). A newer version shows up three ways:

- Settings > App updates, a page the web app shows only inside Memory Desktop (`settingsNav.test.ts`,
  "offers App updates in Memory Desktop only, right after System status"). It has the version, the
  sizes, "What's new" (the GitHub release) and Update and restart (`AppUpdatesSection.test.tsx`,
  "offers a ready update with its sizes, what is new and Update and restart").
- A reminder toast with Later and Update now, once per version, when the app opens
  (`DesktopUpdateReminder.test.tsx`, "reminds once per version and Later puts it away").
- "Update to <version>" in the tray menu (test: `app_update::tests::the_status_describes_a_ready_update`).
  Choosing it opens App updates (`DesktopUpdateReminder.test.tsx`, "opens Settings > App updates when
  the tray's Update to asks").

The reminder and the tray item follow "Tell me when an update is ready" on the same page. The app
keeps that setting in its data folder (`update-reminders-off`), so the tray knows it too (tests:
`app_update::tests::the_reminder_setting_is_kept_on_this_computer`,
`app_update::tests::the_tray_offers_an_update_only_when_it_can_install_and_reminders_are_on` and
`DesktopUpdateReminder.test.tsx`, "stays quiet when reminders are off, when it cannot install and
over Settings > App updates").

Nothing installs without a click. The checks only look. The commands the page may call take no URL,
version or file (`nativeBridgeTauri.test.ts`, "calls the four update commands, none of which
lets the page choose what is installed").

## What an update does

1. It checks the release again: it reads `latest.json` and the version's manifest and verifies
   the signature (below). What it installs comes from that manifest, never from the page (test:
   `updater::tests::an_update_is_refused_when_the_manifest_is_unsigned_or_signed_by_another_key`).
2. It pulls the new server images. The manifest lists every image the new version's compose files
   name, with its download size per platform (`desktop-update-manifest.test.ts`, "reads the compose
   files the desktop app starts the stack with"; test:
   `updater::tests::an_update_whose_manifest_names_no_server_images_is_refused`). Memory keeps
   running on the old images meanwhile. Images already here are skipped, so a second try resumes, and
   the progress counts the layers as `docker pull` finishes them (test:
   `updater::images::tests::pulls_only_the_missing_images_and_counts_finished_layers`). The pulls use
   the same `docker` and daemon the stack runs on (`stack_manager::docker_command`; no test covers
   this). First it checks that Docker has room for about four times the download and 2 GB for Memory
   itself, which keeps saving meanwhile. On Windows the room left on the computer's drive counts too.
   On a Mac only the size that Docker Desktop allows its disk counts. When space is short, the images
   of all earlier versions go first. If that isn't enough, the update stops here and says what it
   needs and what to do. It goes on when the sizes or the free space can't be told. Tests:
   `updater::images::tests::an_update_docker_has_no_room_for_is_refused_with_what_it_needs`,
   `updater::images::tests::only_a_mac_is_told_to_give_docker_a_larger_disk`,
   `updater::images::tests::older_versions_make_room_for_an_update_only_when_it_is_short`.
3. It downloads the installer for this computer, in the format it was installed from: the `.dmg`
   on macOS, the `.msi` when the app is under Program Files and the NSIS `-setup.exe` otherwise on
   Windows. On Linux it's the `.deb` or `.rpm`, whichever package owns the running program
   (`dpkg-query -S`, `rpm -qf`, then `/etc/os-release`). Tests:
   `updater::tests::windows_updates_with_the_installer_it_was_installed_with`,
   `updater::tests::linux_updates_with_the_package_that_installed_it`,
   `updater::tests::only_complete_installers_on_the_feed_are_offered`. It stops a download that runs
   past the size in the manifest and checks the size and SHA-256 (tests:
   `updater::tests::end_to_end_check_download_and_verify_against_a_local_feed`,
   `updater::install::tests::verify_download_refuses_a_wrong_size_or_sha256`).
4. It installs it. macOS: mounts the DMG, checks the app's code signature, copies it beside the old
   one and swaps them, after clearing any copy an interrupted update left there (tests:
   `updater::install::tests::the_app_bundle_is_swapped_in_without_ever_leaving_no_app`,
   `updater::install::tests::only_this_apps_staging_folders_count_as_leftovers`). Linux:
   `pkexec dpkg -i` or `pkexec rpm -U --replacepkgs`, so the computer asks for a password (test:
   `updater::install::tests::linux_packages_install_through_pkexec_and_never_wait_for_sudo`).
   Windows: checks the Authenticode signature, then a helper script waits for the app to exit, runs
   the installer (`msiexec /passive` for the MSI, which needs Windows' elevation prompt, or `/S` for
   the NSIS installer) and opens the new version (test:
   `updater::install::tests::windows_update_script_builds_msi_and_nsis_variants`).
5. It starts the new version and closes, the way Quit does: the containers keep running and the
   model processes this app started stop. The new version's `compose up` recreates the containers
   whose image changed, from the images step 2 pulled. Your data is in Docker volumes that keep
   their names across versions. The order of the steps is
   `updater::install::tests::pulls_the_images_before_it_downloads_or_installs_anything`.

If anything in steps 1 to 4 fails, nothing is installed and the old version keeps running (test:
`updater::install::tests::a_failure_before_the_install_installs_nothing`). The page says what went
wrong and links to the release to install by hand (`AppUpdatesSection.test.tsx`, "says plainly when
an update failed, with the download to install by hand and Try again"). When only step 5 fails, the
new version is installed and the page says to open the app again
(`updater::install::tests::a_failed_relaunch_says_the_update_is_installed`;
`AppUpdatesSection.test.tsx`, "says the update is installed, without Try again, when only the restart
failed"). Images pulled before a failure stay and the next try reuses them.

No backup is made before an update. The new version may change the database in place when it starts,
and the app never goes back to an older one. Settings > App updates says that no backup is made with
every update it offers, and so does the reminder (`AppUpdatesSection.test.tsx`, "says that an update
makes no backup and what an export can do instead"; `DesktopUpdateReminder.test.tsx`, "reminds once per
version and Later puts it away"). What the export covers:
[Memory Desktop](../../../docs/operations/backup-and-recovery.md#memory-desktop).

A release's server images take about 10 GB and carry a tag of their own. Once the installed version's
server has been up at two looks in a row, 10 minutes apart, the app removes the images of versions
before the previous one. An image that a container uses stays, also one of Companion Hub's, and so
does everything that isn't a release of Memory's server. Tests:
`updater::images::tests::removes_the_images_of_versions_before_the_previous_one`,
`updater::images::tests::an_old_image_a_container_uses_stays`,
`updater::images::tests::old_images_stay_until_the_new_version_has_stayed_up`.

There is no "update listener" as Companion Hub has, since no browser tab needs to update Memory
Desktop from outside its window.

## What the app trusts

- The signature. `manifest.json` comes from the same bucket as the installers, written with the
  same token, so its hashes alone prove nothing. The release workflow signs it in a job that has the
  signing key and no R2 token. The app accepts it only when one of the public keys in
  `src/update_signature.rs` signed it (test: `update_signature::tests::accepts_a_manifest_a_listed_key_signed`).
  The signed message starts with `companion-memory desktop update manifest v1\n`. Companion Hub's
  prefix is different, so a Hub manifest never passes as a Memory one, whatever key signed it (test:
  `update_signature::tests::refuses_a_signature_made_with_the_companion_hub_prefix`).
- The URL: the feed host only, over https, under `/memory/`, with no `..` in any form. A redirect
  that leaves that folder is not followed. Tests:
  `updater::tests::trusts_only_the_memory_folder_on_its_host_over_https`,
  `updater::tests::refuses_a_path_that_climbs_out_of_the_memory_folder`,
  `updater::tests::a_redirect_is_followed_only_within_the_memory_folder`.
- The installer: its size and SHA-256 from the signed manifest. On macOS the app bundle must be
  signed by Developer ID team `68U45V853Y` as `computer.ci.app.server`. On Windows the Authenticode
  signature must be valid and by `CN=Lifescope Inc, O=Lifescope Inc`. Both were read off the
  2026.11.26 installers (tests:
  `installer_signature::tests::the_macos_requirement_pins_apple_this_app_and_this_team`,
  `installer_signature::tests::refuses_a_valid_signature_by_anyone_else`).
- The date. Each build carries `CI_MEMORY_BUILD_DATE`. A manifest dated earlier is a replayed
  older release and is refused (test: `updater::tests::a_manifest_dated_before_this_build_is_refused`).
- The images: each must be a plain reference with its digest. See "The server images" below.

## The server images

The compose files name each server image by tag, and a tag can be pointed at another image after the
release. So the manifest lists every image as `<name>:<tag>@sha256:<digest>`
(`desktop-update-manifest.test.ts`, "lists each image by the digest its tag names, and reads its
sizes from that digest"). The digest is the multi-platform index's, the same on every computer. The
app refuses a manifest with a bare tag in it (test:
`updater::images::tests::a_reference_without_its_whole_digest_is_refused`).

An update pulls those exact images (step 2 above). The app also starts them, on a first install and
every time after (`src-tauri/src/image_pins.rs`):

1. Before `compose up` it takes its own version's signed manifest: the copy in its data folder
   (`release-manifest/`), else the feed's, else, in a production build, the one on the version's
   GitHub Release. Both signatures and the version are checked each time, the kept copy's too
   (test: `updater::tests::a_versions_server_images_come_from_its_signed_manifest_and_are_kept`).
2. It writes `docker-compose.image-pins.json`, which gives every service its image with the digest,
   and passes it after the other compose files (tests:
   `image_pins::tests::every_service_gets_the_digest_its_release_signed`,
   `stack_manager::tests::the_compose_invocation_and_up_args_are_pinned`). Docker then runs that
   image or none.

A service whose image the manifest doesn't list stops the start (test:
`image_pins::tests::a_service_whose_image_the_release_did_not_sign_stops_the_start`), and so does
having no manifest. The first start of a version therefore needs the internet, which it needs for the
images anyway unless an update pulled them. Later starts don't.

The digests can't be in the build itself: the apps are built while the server images still are.

A build that is no release has no signed manifest and runs its image tag as it is. That is a local
build, which has no stamped version, and a dry run of `desktop-release.yml`, which stamps
`CI_MEMORY_UNRELEASED_BUILD` (`scripts/desktop-gates.test.ts`, "only a dry run's builds are marked
as no release").

## Versions

Memory Desktop carries the server's calendar version: `2026.11.26`, or `2026.11.26.1` for a re-cut.
Tauri builds a re-cut as `2026.11.26` (three numbers at most; `scripts/release/release-plan.mjs`), so
the release workflow stamps the full version into `CI_MEMORY_BUILD_VERSION` and the app compares on
that. The rules are `compareVersions` in `release-plan.mjs`: numbers compare as numbers, a missing part
is 0, a pre-release is older than its release (tests:
`updater::version::tests::a_recut_is_newer_than_the_release_it_recuts`,
`updater::version::tests::agrees_with_the_release_plan_script`,
`updater::version::tests::a_prerelease_is_older_than_its_release`). A local build has no stamp and is
its Cargo version, `0.1.0`, so every release counts as newer (test:
`updater::tests::the_version_is_the_stamped_release_version`).

## The release side

`desktop-release.yml` stamps `CI_MEMORY_ENVIRONMENT`, `CI_MEMORY_BUILD_VERSION` and
`CI_MEMORY_BUILD_DATE` into all three builds. A dispatch is a dry run unless it passes
`dry_run=false`; a dry run keeps its builds as run artifacts and publishes no release or feed.
With `dry_run=false`:

- On the production feed (`update_feed=production`, what `release.yml` runs) the `release` job
  publishes the GitHub Release `desktop-v<version>`, with the signed manifest beside the installers.
  `update-manifest` below runs before it and `update-feed` after it.
- On the dev feed (`update_feed=dev`) there is no GitHub Release. Dev installers follow dl-dev and
  trust only the dev key, so they must never land on `desktop-v<version>`, where they could replace
  the production installers. Testers download them from
  `https://dl-dev.ci.computer/memory/v<version>/`. The feed jobs run once the builds pass.

`release` needs `update-manifest` to have succeeded, because the installed app starts nothing without
the manifest (`scripts/desktop-gates.test.ts`, "nothing is released without its signed manifest").

The two feed jobs:

- `update-manifest` syncs the compose files at the bundled image tag, lists their images
  (`scripts/release/desktop-server-images.mjs`), writes `manifest.json` (`build-desktop-manifest.mjs`)
  and signs it twice (`sign-desktop-manifest.mjs`, on Node 26: older Node cannot make SLH-DSA
  signatures). A release whose images aren't all in their registry
  stops here (`desktop-update-manifest.test.ts`, "fails when an image isn't in its registry or has no digest, so the
  release does not go out"). The signer refuses a key `update_signature.rs` doesn't list for that
  feed, so a release can't ship a manifest its own app would refuse ("refuses a key the environment's
  list lacks, for either signature, and writes neither file").
- `update-feed` uploads it all with `upload-desktop-r2.sh`. It writes under `memory/` only and
  deletes nothing ("writes nothing outside memory/ and deletes nothing, whatever the manifest says").
  `memory/latest.json` goes last ("writes under memory/ only: installers, then the signatures, the
  manifest and latest.json last"), once every server image is in its registry ("leaves latest.json
  alone when a server image isn't in its registry"). On production it also waits for all four
  platform keys (`darwin-aarch64`, `darwin-x86_64`, `windows-x86_64`, `linux-x86_64`), so a run that
  skipped a lane leaves the feed on the previous version ("moves production latest.json only when
  every platform is in the manifest").

The upload reads the live `latest.json` first:

- When it names this very version, the run stops before uploading anything. Installed apps may be
  downloading those files. A re-cut gets a new version (`2026.11.26.1`) instead. A version that isn't
  live, from a run that stopped part way, can be uploaded again ("uploads nothing over the version
  that is live").
- When it names a newer version, the version's files go up but `latest.json` stays where it is, so
  the feed never moves backward by accident. Dispatching with `allow_feed_rollback` moves it back on
  purpose. Apps already on the newer version keep it either way: they only ever update to a newer one
  ("never moves latest.json backward unless the rollback is asked for").
- Any answer other than a version or a 404 (no feed yet) stops the run ("uploads nothing when the
  live feed answers anything but the version or a 404").

Secrets live on GitHub Environments, laid out as Companion-Hub's are, so a run only ever reaches
its own feed's key and bucket:

| Environment | Secret | What |
| --- | --- | --- |
| `production-update-signing` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY` | Ed25519 private key, PKCS#8 PEM, for the production feed |
| `production-update-signing` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA` | SLH-DSA-SHA2-128s private key, PKCS#8 PEM, for the production feed |
| `dev-update-signing` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_DEV` | the Ed25519 one for the dev feed |
| `dev-update-signing` | `MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA_DEV` | the SLH-DSA one for the dev feed |
| `production` | `CF_R2_DL_API_TOKEN` | Cloudflare R2 API token, Object Read & Write on `dl-prod` only |
| `dev` | `CF_R2_DL_API_TOKEN` | the same on `dl-dev` only |
| `production` and `dev` | `CF_ACCOUNT_ID` | the Cloudflare account that owns the buckets |

Without the signing keys `update-manifest` fails and nothing is released. Without the `CF_*` two,
`update-feed` skips with a warning on the run page and the GitHub Release stands: new installs read
the manifest from it, and installed apps aren't offered the version. The lists in `update_signature.rs` are different: a build with an empty
list for its feed could never update, so the `version` job fails the whole run before any build
when either list is empty.

To make a key, on a trusted machine with Node 26 or newer:

```bash
node scripts/release/new-desktop-update-key.mjs slh-dsa production production-slh-dsa.pem
```

The first argument is `ed25519` or `slh-dsa`, the second `production` or `dev`. It writes the private
key, readable only by you and never over an existing file, and prints the secret to store it in and
the public key to add to `update_signature.rs` (`PRODUCTION_UPDATE_KEYS`, `DEV_UPDATE_KEYS`,
`PRODUCTION_UPDATE_KEYS_SLH_DSA` or `DEV_UPDATE_KEYS_SLH_DSA`). Keep an offline backup and delete the
local copy. Memory's keys are its own: never reuse a Companion Hub key.

To rotate one: add the new public key to the list in `update_signature.rs` and release. Only then
sign with the new key. Every install that took that release accepts either. Drop the old key a
release later. Each of the four keys rotates on its own.

Installs from before the SLH-DSA signature check only the Ed25519 one. They update to the first
release signed with both, and need both from then on.

## Testing

From the repository root:

```bash
(cd frontend/apps/desktop/src-tauri && cargo test)        # updater, signature, images, versions
yarn node --import tsx --test scripts/desktop-update-manifest.test.ts
# The signer's SLH-DSA tests: Node 26 or newer, without Yarn
node --test scripts/release/sign-desktop-manifest.test.mjs
(cd frontend/apps/web && yarn vitest run src/pages/SettingsPage src/components/DesktopUpdate)
```

The Rust tests include a local feed end to end (check, manifest, signature, download, checksum) and
the order of the update's steps with stand-ins for Docker and the installer.

A local feed works in debug builds only. Release builds ignore the three variables below. Signing
needs Node 26 or newer.

```bash
# Throwaway keys the debug build accepts and a keys file that lists them for the signer
node scripts/release/new-desktop-update-key.mjs ed25519 dev /tmp/feed.key
node scripts/release/new-desktop-update-key.mjs slh-dsa dev /tmp/feed-slh-dsa.key
pub() { node --input-type=module -e "import fs from 'node:fs'; import crypto from 'node:crypto'; import { publicKeyHex } from './scripts/release/sign-desktop-manifest.mjs'; console.log(publicKeyHex(crypto.createPrivateKey(fs.readFileSync(process.argv[1]))))" "$1"; }
PUB=$(pub /tmp/feed.key); PUB_SLH_DSA=$(pub /tmp/feed-slh-dsa.key)
printf 'const PRODUCTION_UPDATE_KEYS: &[&str] = &[];\nconst DEV_UPDATE_KEYS: &[&str] = &["%s"];\nconst PRODUCTION_UPDATE_KEYS_SLH_DSA: &[&str] = &[];\nconst DEV_UPDATE_KEYS_SLH_DSA: &[&str] = &["%s"];\n' "$PUB" "$PUB_SLH_DSA" > /tmp/feed-keys.rs

# artifacts/release-linux/deb/<a .deb built with yarn build>, then:
node scripts/release/desktop-server-images.mjs frontend/apps/desktop/src-tauri/resources "$(cat frontend/apps/desktop/src-tauri/resources/image-tag.txt)" /tmp/server-images.json
RELEASE_VERSION=2026.12.1 DOWNLOAD_BASE_URL=http://127.0.0.1:8765/memory \
  node scripts/release/build-desktop-manifest.mjs artifacts /tmp/server-images.json /tmp/manifest.json
MEMORY_DESKTOP_UPDATE_SIGNING_KEY="$(cat /tmp/feed.key)" \
MEMORY_DESKTOP_UPDATE_SIGNING_KEY_SLH_DSA="$(cat /tmp/feed-slh-dsa.key)" \
  node scripts/release/sign-desktop-manifest.mjs /tmp/manifest.json dev /tmp/feed-keys.rs

# Lay out /tmp/feed/memory/ as the table at the top, with latest.json naming 2026.12.1, then
python3 -m http.server 8765 -d /tmp/feed &
CI_MEMORY_UPDATE_BASE_URL=http://127.0.0.1:8765/memory CI_MEMORY_UPDATE_PUBLIC_KEY=$PUB \
  CI_MEMORY_UPDATE_PUBLIC_KEY_SLH_DSA=$PUB_SLH_DSA yarn dev
```

A dev app uses the same data folder and compose project (`ci-server-desktop`) as an installed
Memory Desktop, so do this on a computer whose Memory you can restart.

Before a release goes to production, run it on the dev feed first: dispatch `desktop-release.yml`
with `-f update_feed=dev -f dry_run=false`, then update a dev build of the previous version on Linux
(`.deb` and `.rpm`), macOS and Windows. Afterwards your memories, sources and settings should all be
there. A broken download or a bad signature should leave the old version running.
