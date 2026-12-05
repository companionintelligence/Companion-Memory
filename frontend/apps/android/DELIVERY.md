# Companion Android — App Store / Play Store Delivery & Roadmap

>
> Delivery readiness + forward roadmap for the Capacitor app (`@ci/fe-android`,
> Android Play id `com.ci.memory`, iOS bundle `com.companionintelligence.app`).
> Companion to [`README.md`](./README.md), which
> covers how the shell is built and run. This file is the **submission checklist** and
> **phased roadmap**. Derived from a multi-dimension audit (2026-07-15); re-verify
> store policies at submission time — they move.
>
> **Reading device-native data (health, calendar, contacts, photos, location, motion,
> app usage…) into the appliance?** See
> [`DEVICE_DATA_COMPLIANCE.md`](./DEVICE_DATA_COMPLIANCE.md) — per-source permission
> matrix, which sources are unshippable via the public stores, the phased declaration
> sequence, and the exact Data Safety / nutrition-label answers. It also flags two
> **🔴 P0 gaps in this file**: the Play *Health apps declaration* is required of every
> published app (even with zero health features), and app-wide `usesCleartextTraffic`
> becomes a User Data policy violation once sensitive data flows.
>
> **On that first one:** [`GOOGLE_HEALTH_DECLARATION.md`](./GOOGLE_HEALTH_DECLARATION.md) re-verifies it against primary sources (2026-08-13) — the rule is real, but it binds only *published* apps, so for us it is a **gate on the first Play upload, not an overdue violation**; it also carries the fill-in-the-form plan and the Phase-3 re-declaration sequencing.

---

## 0. TL;DR

The app is a **thin Capacitor client** for the user's self-hosted CI-Server appliance.
Engineering-wise it's close, but a first-party memory app that talks to a *user-owned*
backend has an unusual submission profile: the load-bearing unlock is a **seeded,
HTTPS-only demo server** the reviewer can actually use — every review-based channel
needs it. Nothing ships to either store until the 🔴 P0 items below are done.

> **Demo access, as of 2026-08-13.** The demo **account** exists —
> **`demo@ci.computer`** on **`hub.ci.computer`** (Portal, which is the OIDC IdP the
> app's "Sign in with CI Portal" already targets; password lives in the store review
> notes, never in this repo). The demo **server instance does not** — this is a
> self-hosted platform, so a reviewer-reachable CI-Server has to be stood up. §1b records
> which existing hosts were checked and why neither can be used. **Treat "we have a
> backend" and "a reviewer can reach a backend" as two different facts** — that
> distinction is the single most likely cause of a first-submission rejection here.

**Landed so far (in-repo, no accounts needed):**

| Fix | Where |
|---|---|
| ✅ Apple **Privacy Manifest** (`PrivacyInfo.xcprivacy`) authored + wired into the Xcode target | `ios/App/App/PrivacyInfo.xcprivacy` (+ `project.pbxproj`) |
| ⚠️ Export-compliance key `ITSAppUsesNonExemptEncryption=false` — **declared, but its stated basis is stale now that SQLCipher ships; see §1a** | `ios/App/App/Info.plist` |
| ✅ `UIRequiredDeviceCapabilities` `armv7` → `arm64` (stale 32-bit template value) | `ios/App/App/Info.plist` |
| ✅ Android `allowBackup="false"` (keep the private-memory app's local state out of cloud/adb backup) | `android/app/src/main/AndroidManifest.xml` |
| ✅ **In-app account deletion, end to end** — `DELETE /account` (access revoked immediately) + Settings → Account, **and** the background purge that destroys the data 30 days later | `backend/.../auth/controllers/AccountController.ts`, `backend/.../user/services/AccountPurgeService.ts`, `frontend/apps/web/src/pages/SettingsPage/sections/AccountSection.tsx` |
| ✅ **Version 1.0.7 delivered to tester tracks** — run 41202396610 from release SHA eb6505b uploaded Android build code 1020 to Play internal and uploaded iOS build 1020 to TestFlight. Companion Memory also has a public Google Play listing; the Android workflow upload is internal-track only. The iOS build is not a public App Store release. | .github/workflows/mobile-release.yml, android/app/build.gradle |

The backend/frontend work is green on PR CI.

> ### ✅ 2026-10-31 — current mobile QA and distribution status
> This update supersedes older release-lane claims below where they conflict.
>
> - Android's exact-eb6505b debug APK from Mobile Build run 41198428441 installed
>   and rendered the login and Advanced screens on a clean Android 36.1 Play emulator.
>   No account sign-in was attempted. Mobile Release run 41202396610 then built version
>   1.0.7, code 1020, and completed its signed upload to the Play internal track from
>   the same release SHA. The public Companion Memory listing is also live on Google
>   Play at https://play.google.com/store/apps/details?id=com.ci.memory. The internal
>   upload does not promote that build to the public production track.
> - The exact-eb6505b iOS simulator app from Mobile Build run 41198428441 rendered
>   login and Advanced screens on an iOS 27 iPhone 17e simulator and opened the Companion
>   sign-in page. No credentials were entered. Its Safari extension was recognized by
>   Safari, enabled, and granted one-day access to the public Companion Hub page. The
>   extension popup still showed its loading skeleton after 10 seconds on a fresh
>   simulator, so Safari popup startup is a failed QA check. Mobile Release run 41202396610
>   uploaded signed version 1.0.7, build 1020, to TestFlight successfully. App Store Connect
>   processing and tester availability were not verified; there is no public App Store
>   listing or physical-device test.
> - Follow-up: WebKit logs tied the 1.6.1 startup failure to the missing
>   `webNavigation.onHistoryStateUpdated` event. The guard fix is merged in
>   [CI-Browser-Extension PR #122](https://github.com/companionintelligence/CI-Browser-Extension/pull/122)
>   as v1.6.2. All six 1.6.2 release archives built; the Safari mobile bundle opened
>   the signed-out welcome screen on the clean simulator. This fix is not in the
>   current mobile store build. Release is blocked by missing Chrome/Edge publishing
>   secrets and AMO credentials for the listing owner.
> - All seven required release gates passed on eb6505b8d1496b45c1f3d5321ed12b638dd3cc41.
>   Release tag v2026.10.31.2 is pushed. Publish run 41202389990 completed: all nine
>   server images have linux/amd64 and linux/arm64 manifests, and the production
>   CI-Portal catalog reports 2026.10.31.2. Desktop appliance E2E run 41204722844
>   passed all six checks. Desktop Release run 41205230913 published
>   [desktop-v0.1.6](https://github.com/companionintelligence/Companion-Memory/releases/tag/desktop-v0.1.6).
>   The macOS universal DMG passed stapler validation and Gatekeeper assessment; the
>   Windows signing job succeeded; Linux DEB and RPM assets are unsigned by design.
> ### ⚠️ 2026-08-13 — correction to the line that used to sit here
> This file previously said *"both native builds (iOS + Android) were verified green on a
> `mobile-v*` tag."* That was true of the **Android** job and misleading about **iOS**.
> The green iOS job predates the Local Hub / speech plugins; once those landed, `cap sync
> ios` could not `pod install` at all, so the iOS lane had been failing rather than
> passing. On the first real Mac build of this branch:
>
> - **iOS did not compile.** The `@ci/*` podspecs were named `CapacitorLocalHub` /
>   `CapacitorSpeech`, but `cap sync` regenerates the Podfile and derives
>   `CiCapacitorLocalHub` / `CiCapacitorSpeech` from the package names — CocoaPods failed
>   with "No podspec found". Plus two Swift access-level errors in `SpeechPlugin`.
> - **Once it compiled, it crashed.** `LocalHub.start()` hit `abort()` inside
>   `+[GCDWebServer initialize]`, which asserts `[NSThread isMainThread]`; the server was
>   being constructed on a private serial queue. **Every Debug build died on the first
>   Local Hub call** — i.e. every developer build and every Xcode-run TestFlight build.
>
> All four are fixed, and iOS is now verified the way Android was: clean build from an
> empty DerivedData (Xcode 27 / iOS 27 sim), app launches and stays up, and the outbox
> database is created for real in the app container — `sqlite_sequence` present in the
> live file (which is what proves `AUTOINCREMENT` is actually in effect) and
> `journal_mode=wal`. **Still unverified on iOS:** anything needing real hardware —
> transcription accuracy, on-device `SFSpeechRecognizer` availability (the simulator
> reports `supportsOnDeviceRecognition` differently from a device), and reboot durability.

> ### ⚠️ 2026-09-07 — the release lane has still never produced an artifact
> Several items below are ticked `[x]` on the strength of the **code being written**, which
> is fair, but the wording let them read as *"a build has shipped."* None has. Checked
> against the live repo and Actions history on 2026-09-07:
>
> - **`mobile-release.yml` has run exactly twice, and produced nothing either time.** The
>   2026-08-13 run (`31747207062`) is marked *success* but finished in **24 seconds**: it
>   took the documented "skip rather than fail when secrets are absent" path and skipped
>   every build step from `Node.js + Corepack` onward. The 2026-08-27 run
>   (`33049609481`) **failed** in the `Resolve version` job before either platform started.
>   **No `.aab` and no `.ipa` has ever come out of CI.**
> - **Zero `ios-v*`, `android-v*`, or `mobile-release-v*` tags exist** — so the release
>   lane's tag-push path (the one that *always submits*) has never fired. The only mobile
>   tag in the repo is `mobile-v0.1.0-appstoreprep-97ae319e`, which belongs to the naming
>   scheme of the **unsigned** lane, `mobile-build.yml` — and even that triggers nothing
>   today: that workflow's `on:` block is `workflow_dispatch` only, its `mobile-v*` trigger
>   having been removed (see its "GATED TO MANUAL" header). Pushing a `mobile-v*` tag
>   builds nothing at all.
> - **This is not a criticism of the lanes.** `mobile-build.yml` genuinely works and has
>   produced artifacts on several green runs (debug APK + Simulator `.app`), and the release
>   workflow is carefully built — the skip-on-missing-secrets behaviour above is *by design*
>   and is why the 24s run is green rather than red. What is unproven is only the end of the
>   pipe: signing, export, and store upload have never executed. **Step 4 of §1e (a
>   `dry_run: true` run) is still the first real test of them,** and per §1a it now also
>   needs the target-API-36 blocker cleared before any upload can be accepted.

---

## 1. Pre-submission checklist

Severity: 🔴 **P0** = blocks submission/approval · 🟠 **P1** = should fix before launch · 🟢 **P2** = polish.
Owner: **[code]** = doable in-repo · **[acct]** = needs an Apple/Google/Sentry account, a secret, or a hosted asset · **[both]**.

### 1a. Code / config (in-repo)

- [x] 🔴 **[code]** iOS Privacy Manifest — *done.*
- [ ] 🟠 **[code]** `ITSAppUsesNonExemptEncryption`, `arm64`, Android `allowBackup=false` — *`arm64` and `allowBackup=false` are done; the export-compliance key is **re-opened**.* ⚠️ It was ticked on the basis that the app used “only exempt standard cryptography (HTTPS/TLS via the OS, Keychain)”. Bundling SQLCipher for outbox encryption at rest makes that stated basis untrue — the app now performs AES-256 of its own, not merely via an OS service. The likely determination is still *exempt* (mass-market, standard algorithm, published open-source implementation, applied to the app's own data at rest), **but that is a different exemption argument and it needs counsel's confirmation** — including whether an annual self-classification report is owed. `Info.plist` still declares `false` and now carries the full reasoning inline; flip it to `true` if counsel prefers answering the App Store Connect questionnaire per upload.
- [x] 🔴 **[code]** **In-app account deletion** (Apple 5.1.1(v) + Google Play Data Deletion) — *done: `DELETE /account` + Settings → Account, both CI-green.* **Not exempt** — `SignupPage.tsx` is a real in-app registration flow, so the *initiation* path must live in the app even though data resides on the user's appliance.
  - ⚠️ **What this uncovered:** a hard delete is impossible today. `DELETE FROM ci.users` raises a foreign-key violation for any account with data — `UserService.remove()` has always had this bug and survives only because nothing calls it. Several user-scoped tables are also TimescaleDB hypertables, so even with cascades a synchronous delete would lock for a long time.
    - 📌 **Corrected 2026-08-13, against the live schema at HEAD** (the earlier "33 tables with no `ON DELETE` clause" was wrong in both directions). Reading `pg_constraint`: **18** constraints reference `users(id)` with **`NO ACTION`** (`actions`, `capture_events`, `connections`, `content`, `notes`, `pairings`, `provider_keys`, `questions.is_private_to`, `saved_searches`, `sessions`, `users.created_by`, and seven `hbpe.*`), **28** already **`CASCADE`** (`events`, `files`, `threads`, `messages`, `answers`, `communications`, `position`, …), and **9** are **`SET NULL`**. `embeddings` and `tags` were listed as blockers but do not reference `users` at all — which is the bigger finding: **14 user-scoped tables have no foreign key to `ci.users` whatsoever**, including `ci_search.embeddings`, `ci_search.vectors`, `ci_search.tags`, `ci.browser_activity`, `ci.file_chunks` and `ci.agent_memories`. A cascade-based delete would have reported success and left the vector form of every memory in place.
  - **Chosen strategy: soft-delete + background purge.** `deleted_at` is a TypeORM `@DeleteDateColumn`, so every read on the user repository skips the row — all three auth entry points (`findById` for JWT *and* API-key, `validatePassword`, `findByEmail`) inherit the gate for free and no future auth path can forget it. `purge_after` is pinned at request time so config changes can't rewrite a promise already made.
  - [x] 🔴 **[code]** **The background purge job — *done*.** `AccountPurgeService` + `AccountPurgeCron` (hourly) consume `purge_after`: batched (`ctid IN (… LIMIT n)`), resumable (each batch commits), idempotent (every statement scoped by "belongs to this account"), and hypertable-aware (chunk-by-chunk, because `ctid` is only unique within one physical table). The plan is **derived from the live catalog on every run** rather than from a committed table list, so a new user-scoped table is covered the run after it lands — see [`docs/architecture/account-deletion.md`](../../../docs/architecture/account-deletion.md) for why that beat `ON DELETE CASCADE`. Covers 68 tables, deletes the uploaded objects from the object store too (nothing in the repo had ever deleted one), and records every purge in `ci.account_purges`. Verified end to end against a throwaway database with all migrations applied.
  - [ ] 🔴 **[acct]** **Remaining: the public web deletion URL** Google requires (in addition to the in-app path) — reachable **without installing the app**, and it must say what is deleted and what is retained. The copy for it is now writable: `docs/architecture/account-deletion.md` §"What is true afterwards" is the source of truth, including the three residues the page must not paper over (nulled attributions on other accounts' rows, the retained purge-audit uuid, and backups).
- [x] 🔴 **[code]** **Signed release CI lanes** — *delivered on 2026-10-31; see the QA snapshot above.* The verified workflow uploads Android builds to Play **internal** and iOS builds to TestFlight. These are tester-track submissions; they do not establish public production rollout or App Store availability.
  - A dispatch of [`mobile-release.yml`](../../../.github/workflows/mobile-release.yml) is a dry run unless it passes `dry_run=false`. A dry run sends nothing to either store and keeps both builds as run artifacts. It receives the signing secrets only with `sign=true`, and iOS then also validates with App Store Connect when its API key is configured. (Changed 2026-12-04: before that, the Android dry run uploaded a Play draft, which spent the version code.)
  - In a run that would sign (`sign=true`, or `dry_run=false`), a lane with none of its signing or store secrets (`APPLE_TEAM_ID`, which the desktop lane reads too, doesn't count) still builds, unsigned (iOS) or signed with a throwaway key (Android), and warns, with `dry_run=false` as well, so such a run can pass having uploaded nothing. In such a run a lane with some of those secrets but not every signing secret, or with only part of its store secrets, fails the first job, which names what is missing. A lane with every signing secret and no store secret signs in a dry run and fails with `dry_run=false`. The successful 2026-10-31 run exercised both signed lanes, before this change.
  - `./gradlew bundleRelease` fails at configuration time when no keystore is configured, instead of producing an unsigned bundle for Play to reject later.
- [ ] 🟠 **[code]** **Scope Android cleartext** — replace app-wide `usesCleartextTraffic="true"` with an `android:networkSecurityConfig`. ⚠️ **Deferred deliberately:** the appliance can be *any* user-entered LAN/tailnet http host, so a scoped config still has to permit cleartext broadly; changing it risks regressing the hard-won LAN-http connectivity. Do this only with an on-device Android retest. Keep the iOS `NSAllowsArbitraryLoadsInWebContent` scoping as the model. Reconcile with the Data Safety "encrypted in transit" answer (see C3 below). ℹ️ **The iOS ATS decision that used to be copied here verbatim has been removed** — it is iOS-only, it drifted (the Android copy kept an "Applied now" claim the iOS copy had already corrected), and Android has no `Info.plist` at all. It lives in [`../ios/DELIVERY.md`](../ios/DELIVERY.md) §1a, referenced rather than duplicated, the same way the iPad item below is.
- [x] 🟠 **[code]** **Version/build automation** — *exercised end to end on 2026-10-31.* Mobile Release run 41202396610 resolved version 1.0.7 and build 1020 for both native apps, then uploaded the Android AAB to Play internal and the iOS IPA to TestFlight. The app version is derived from the release tag or manual input; the build number is monotonically assigned by the workflow. iOS uses `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION` xcodebuild overrides; Android reads `ANDROID_VERSION_NAME` / `ANDROID_VERSION_CODE` in `build.gradle`. *(A web build id is still unstamped — 🟢, it does not gate a store upload.)*
- [x] 🟠 **[code]** **iPad — not an Android concern; settled on the iOS side.** Decided 2026-08-19: ship **iPhone-only** (`TARGETED_DEVICE_FAMILY = 1`). Full rationale in [`../ios/DELIVERY.md`](../ios/DELIVERY.md) §1a — this file inherited the item because the iOS/Android split copied the delivery doc verbatim.
  - ⚠️ **The Android-side analogue is real and still open.** The shared `@ci/fe-web` layout has no tablet tier — one `MOBILE_BREAKPOINT = 896` boolean in `@ci/common`, no `isTablet`, no split-view handling. Play delivers to **tablets and Chromebooks by default** and there is no `TARGETED_DEVICE_FAMILY` equivalent to opt out with, so Android large screens get that layout whether or not anyone designed for it. Not a submission gate (unlike iPad review), but it is the one place where the iOS decision does **not** cover Android. Tracked in §3 Later.
- [x] 🟢 **[code]** `CODE_SIGN_IDENTITY = "iPhone Developer"` (the pre-Xcode-9 name) and `CODE_SIGN_STYLE = Automatic` with no `DEVELOPMENT_TEAM` — *handled, deliberately without touching the pbxproj.* Automatic signing cannot work on a runner with no Apple ID session, so the release job overrides `CODE_SIGN_STYLE=Manual`, `CODE_SIGN_IDENTITY='Apple Distribution'`, `DEVELOPMENT_TEAM`, and `PROVISIONING_PROFILE_SPECIFIER` on the `xcodebuild` command line. Opening the project in Xcode locally therefore behaves exactly as before. If you later prefer the settings baked in, change them in Xcode and drop the overrides — but *not* both half-done.
- [x] 🔴 **[code]** **Target API 36** — *done 2026-09-09 for the Play upload gate.* `compileSdkVersion` / `targetSdkVersion` are **36**, AGP is **8.10.0** (the first AGP that accepts API 36). Still on Capacitor 7: `@capacitor/android` reads those values from `variables.gradle`, which is what Play inspects. A Capacitor 8 migration remains a follow-up (blocked on `@capacitor-community/background-geolocation`). The historical "do not just bump it" notes below are kept as the Capacitor-8 plan, not as a reason to stay on 35.
  - ⚠️ **Do not "just bump it" — and two numbers an earlier revision of this file gave were wrong.** Re-verified against primary sources on **2026-09-07**:
    - **Capacitor 7 cannot target 36 at all**, at any AGP version. [Capacitor's own docs](https://capacitorjs.com/docs/android/setting-target-sdk): *"Capacitor Android does not support custom target SDK versions. Each version of Capacitor Android requires a specific target SDK version and support is only provided for that matching version."* Its matrix is **7.x → 35, 8.x → 36**. This, not AGP, is the real gate.
    - The AGP floor is **8.10.0, not 8.9.1**. [AGP 8.9 release notes](https://developer.android.com/build/releases/past-releases/agp-8-9-0-release-notes) state *"Maximum API Level: API level 35"*; [8.10.0](https://developer.android.com/build/releases/agp-8-10-0-release-notes) is the first with *"Maximum API Level Supported: API level 36"*.
    - **"The wrapper is already sufficient at 8.11.1" was also wrong** for the path we would actually take: Capacitor 8 ships **AGP 8.13.0** and moves the wrapper to **Gradle 8.14.3** (read from the published `@capacitor/android` 8.5.1 tarball, `capacitor/build.gradle`).
  - **What Capacitor 8 costs beyond the SDK pin:** Kotlin **2.2.20**, google-services **4.4.4**, Java **21**, Node **22+**, `cordovaAndroidVersion` **10.1.1 → 14.0.1**, an androidx sweep (activity 1.11.0, appcompat 1.7.1, core 1.17.0, fragment 1.8.9, webkit 1.14.0, espresso 3.7.0, androidx-junit 1.3.0), and minSdk 24. That one is already done: minSdk went to 24 on 2026-10-14 because Play's automatic protection refuses a bundle below 24, which dropped Android 6.0/6.0.1.
  - ✅ **Unblocked 2026-10-26:** `@capacitor-community/background-geolocation` was removed from both shells. `@ci/capacitor-local-hub`'s motion-gated tracker owns Android background location and the foreground-service `location` type; iOS uses the plugin's significant-change monitoring. The entry below is kept as the record of why the migration waited.
  - 🚧 **The blocker upstream of all of it (historical):** [`@capacitor-community/background-geolocation`](https://github.com/capacitor-community/background-geolocation) has **no Capacitor 8 release** and is effectively unmaintained (its own `android/build.gradle` still pins AGP 8.0.0 / compileSdk 33). It is what provides this app's **background location** *and* its **foreground-service `location` type** — precisely the two features whose Play declarations already gate the first upload (§1c). **Migrating to Capacitor 8 therefore starts with replacing, forking or vendoring that plugin**, and that decision should be made before any version numbers move.
  - **Unblock sequence:** (1) ~~decide the background-geolocation plugin's future~~ — replaced 2026-10-26; (2) migrate to Capacitor 8 per its [upgrade guide](https://capacitorjs.com/docs/updating/8-0), taking AGP 8.13.0 + Gradle 8.14.3 + Kotlin 2.2.20 with it; (3) nothing for minSdk, which is already 24; (4) bump both values in `variables.gradle`; (5) change `sdkmanager` to `"platforms;android-36" "build-tools;36.0.0"` in **both** [`mobile-build.yml`](../../../.github/workflows/mobile-build.yml) *and* [`mobile-release.yml`](../../../.github/workflows/mobile-release.yml) — the release lane compiles against whatever it installed, so missing it there breaks the only lane that matters; (6) re-run the edge-to-edge and 16 KB checks below, because both are targetSdk-sensitive and a target bump is exactly the event that regresses them.
  - 🔁 **This recurs every year — treat it as a standing checklist item, not a one-off.** Google raises the required target API annually with a **31 August** cutover (35 in 2025, 36 in 2026), and it binds *updates* as well as new apps, so an app already on the store stops being updatable. **Each year by ~Q2: confirm the new required level, and budget for the AGP/Capacitor upgrade it implies** — as this entry shows, the toolchain, not the one-line SDK pin, is the long pole. Re-verify at the Play Console Help link above rather than trusting this paragraph's numbers.
- [ ] 🟠 **[code]** Verify Android 15 **edge-to-edge** (targetSdk 35 forces it; re-verify at 36 — see the target-API item above) + **16 KB page size** on an API-35 device. ⚠️ **No longer a no-op — the “no native libs” premise is wrong.** The app ships native libraries from two sources: `@ci/capacitor-local-llm` pulls `com.google.ai.edge.litertlm:litertlm-android` (`libLiteRt.so`, `libLiteRtClGlAccelerator.so`, `liblitertlm_jni.so`), and `@ci/capacitor-local-hub` now pulls `net.zetetic:sqlcipher-android` (`libsqlcipher.so`) for outbox encryption at rest. *Checked on the current debug APK:* every packaged `.so` reports ELF `p_align = 0x4000` and every `lib/**` zip entry is stored uncompressed at a 16 KB-aligned offset, so the build is compliant today — but this is now a real check that can regress on any native-dependency bump, not a formality. Raised 🟢→🟠 for that reason.
  - **The static half is now a CI gate (2026-11-23).** [`scripts/check-android-16kb.mjs`](../../../scripts/check-android-16kb.mjs) reads a built `.apk` or `.aab` with Node alone (no `zipalign`, no `readelf`) and fails when any `arm64-v8a` or `x86_64` library has an ELF `PT_LOAD` `p_align` below `0x4000`, has writable data on the 16 KB page where its `PT_GNU_RELRO` ends (added 2026-12-04; a RELRO followed only by padding is a warning), or, in an APK, is stored uncompressed off a 16 KB boundary (what `zipalign -c -P 16 4` verifies). It also fails when it finds no library to check, so a wrong path or an ABI filter cannot pass it. [`mobile-build.yml`](../../../.github/workflows/mobile-build.yml) runs it on the debug APK straight after `assembleDebug`, then the SDK's `zipalign -c -P 16 -v 4` on the same file; [`mobile-release.yml`](../../../.github/workflows/mobile-release.yml) runs it on the `.aab` straight after `bundleRelease`, then fails unless a pinned `bundletool dump config` shows `PAGE_ALIGNMENT_16K` in the bundle's `BundleConfig.pb`. Both run these before anything is uploaded or sent to Play. An `.aab` gets no zip-offset rule: Play cuts the installable APKs from it, so the bundle's own zip offsets prove nothing. 32-bit ABIs are not checked by default (`--abi all` includes them; today the `armeabi-v7a` and `x86` copies of `libbarhopper_v3.so` and `libpowersync.so` are 4 KB-aligned, which Play's 64-bit rule does not look at). Locally: `node scripts/check-android-16kb.mjs <file>`; `yarn test` runs its suite.
  - **Still open on this item:** the script only reads files and never starts a device. Loading the build on a 16 KB-page image (`google_apis_ps16k`) and the edge-to-edge pass above stay manual, so the box stays unticked.

### 1b. Signing & store accounts

- [ ] 🔴 **[acct]** **iOS distribution signing** — Apple Developer Program membership; set `DEVELOPMENT_TEAM`; Apple Distribution cert + App Store provisioning profile for `com.companionintelligence.app`; App Store Connect app record.
- [ ] 🔴 **[acct]** **Android release signing** — generate an upload keystore, enroll in **Play App Signing**, wire `signingConfigs.release` from `ANDROID_KEYSTORE_BASE64/PASSWORD/KEY_ALIAS/KEY_PASSWORD` (names already referenced in `README.md`).
- [ ] 🔴 **[acct]** **Demo server + demo account** for App Review / Play pre-launch. A self-hosted client with no reviewer-reachable backend is a well-known automatic rejection. **Partly satisfied — one half done, one half still to build:**
  - [x] **Identity.** A Portal test account exists: **`demo@ci.computer`** on **`hub.ci.computer`**. That is the right half to have, because Portal is the OIDC IdP the app's "Sign in with CI Portal" (`companion://` callback) already targets — so the reviewer's *login* path is real. Put the password in App Store Connect review notes and the Play Console, **never in this repo.**
  - [ ] 🔴 **The reviewer-facing CI-Server origin.** Companion Intelligence is a **self-hosted platform**, so an instance has to be stood up for review — the backend software existing is not the same as a reviewer being able to reach one. Requirements: public DNS, valid TLS, **seeded with realistic memory data**, and **not behind an access gate**.
  - ⚠️ **Neither existing host works for this, verified 2026-08-13 — do not point App Review at either:**

    | Host | What it actually is | Why it fails review |
    |---|---|---|
    | `hub.ci.computer` | Companion Hub / CI Portal — the app store + OIDC IdP + OAuth proxy. Valid TLS (GTS, SAN covers `hub.ci.computer`), `/api/health` → 200 | **`POST /api/graphql` → 404.** The mobile app's `CompanionAPI` talks to `/api/graphql` and `/api/llm/generate`; this host serves neither. It is the identity endpoint, not the memory backend |
    | `app.ci.computer` | A CI-Server instance | **Behind Cloudflare Access.** Every path answers 401/404 *from Cloudflare's edge*, not the app — the 401 body is a Cloudflare "Unauthorized" page. A reviewer hits a zero-trust login wall and never reaches the product. This is the sharpest form of the trap: the box is up and still unreviewable |

  - **Serve it over TLS** so the reviewer path needs no cleartext — that is what keeps the Data-Safety "encrypted in transit" answer truthful for the flow a reviewer actually exercises (LAN http remains separately disclosed; see C3 below).
  - Consider an in-app one-tap **"Try the demo"** that pre-fills the origin, so the reviewer never has to type a hostname into the `/server` screen — typing it wrong is itself a rejection path.

### 1c. Store presence, privacy & legal

- [ ] 🔴 **[acct]** **Hosted Privacy Policy URL** — covers camera/mic/notifications + the personal memory data sent to the user's own server; no third-party sharing; no tracking/ads. Required by both stores + linked in-app.
- [ ] 🔴 **[acct]** **Apple App Privacy nutrition label** + **Google Data Safety form** — because data is transmitted off-device it counts as *collected*: declare User Content / Photos / Audio / Messages / Location as applicable, **Linked to identity**, **Not used for tracking**, **Not shared**. Explain the self-hosted architecture in review notes.
  - ✅ **The deletion answers are now truthful.** Both forms ask whether users can request their data be deleted, not just their account deactivated. Since 2026-08-13 the answer is yes: rows across 68 tables and the uploaded objects are destroyed, no later than `purge_after`, and the purge is recorded. **Write the answers from** [`docs/architecture/account-deletion.md`](../../../docs/architecture/account-deletion.md) — its "What is true afterwards" section also lists the three things the forms must not overstate (attributions on other accounts' rows are nulled not deleted; a purge-audit uuid is retained as proof; backups are out of scope).
  - **C2 is no longer conditional.** It used to read "*if* the Lifescope demo server is stood up…" — but §1b now commits to standing one up, and the Portal account `demo@ci.computer` on `hub.ci.computer` is already a Lifescope-operated identity. So data flowing to Lifescope-operated infrastructure **is** developer-accessible, and the label must say so. "The user hosts it themselves" is true of the product and **not** true of the demo path a reviewer will exercise — answering as though only the self-hosted case exists would be a false declaration on the very flow Apple and Google actually test.
  - **C3:** cleartext means you **cannot** claim "encrypted in transit = Yes" for LAN flows — disclose accurately. The demo instance being HTTPS keeps that answer truthful *for the reviewer path* but does not retroactively make it true for a user pointing the app at `http://` on their tailnet.
  - **C2 is no longer conditional.** It used to read "*if* the Lifescope demo server is stood up…" — but §1b now commits to standing one up, and the Portal account `demo@ci.computer` on `hub.ci.computer` is already a Lifescope-operated identity. So data flowing to Lifescope-operated infrastructure **is** developer-accessible, and the label must say so. "The user hosts it themselves" is true of the product and **not** true of the demo path a reviewer will exercise — answering as though only the self-hosted case exists would be a false declaration on the very flow Apple and Google actually test.
  - **C3:** cleartext means you **cannot** claim "encrypted in transit = Yes" for LAN flows — disclose accurately. The demo instance being HTTPS keeps that answer truthful *for the reviewer path* but does not retroactively make it true for a user pointing the app at `http://` on their tailnet.
- [ ] 🔴 **[acct]** **Play background-location declaration + demo video, AND the foreground-service `location` declaration + its own video.** Since 2026-10-26 `ACCESS_BACKGROUND_LOCATION` is declared again: the "Always" mode is `@ci/capacitor-local-hub`'s motion-gated tracker, and the exit geofence that restarts its `location` foreground service from the background cannot be registered without that grant (see [`DEVICE_DATA_COMPLIANCE.md`](./DEVICE_DATA_COMPLIANCE.md) §3.4/§7). The app was approved in October 2026 without the permission; this build is the resubmission that asks for it, so both declarations must be filed with it, and the video must show the Settings → Location → Always disclosure, the `Allow all the time` prompt, and the map with places recorded while the app was closed. Play checks every active release on every track, so the permission-free builds of 2026-10-14 to 2026-10-26 keep only the FGS declaration required until this one replaces them.
- [ ] 🔴 **[acct]** **EU trader status** (App Store Connect + Play Console, DSA) — a hard submission gate for EU distribution since 2024. Verify Lifescope's trader identity.
- [ ] 🟠 **[acct]** **EULA / Terms of Use** — distinct from the privacy policy; both stores expect one for account apps (Apple's standard EULA is fine). Link in-app next to Privacy + Delete-account.
- [ ] 🟠 **[acct]** **Age rating** — Apple Age Rating + Google IARC. UGC + open LLM chat push this to a mature tier; recommend an **adults-only (17+/"Not directed to children")** posture to avoid COPPA / Play Families data restrictions.
- [ ] 🟠 **[acct]** **Screenshots + listing metadata** — **Android phone** screenshots, description, keywords, support URL, category. Both stores block submission without the minimum set. Android **tablet/large-screen** captures are *not* a Play submission gate, but Play does surface a large-screen quality signal — optional listing polish, tied to the large-screen note in §1a. (iOS sets are covered in [`../ios/DELIVERY.md`](../ios/DELIVERY.md) §1c: iPhone-only, no iPad set.)
- [ ] 🟢 **[acct]** **App name "Companion" trademark/availability** — extremely crowded on both stores; the *display name* may collide even though the bundle id is unique. Clear it and have a fallback ready ("Companion Intelligence" / "CI Companion").

### 1d. Things that explicitly DON'T apply (don't waste cycles)

- **"Sign in with Apple" (4.8)** — N/A. The only federated login is first-party OIDC to your own CI-Portal; there's no Google/Apple/Facebook button and no `ASAuthorization`. Be ready to tell a reviewer CI-Portal is *your* IdP, not a covered third party.
- **UGC report/block/filter machinery (1.2)** — largely N/A: single-user, self-hosted memory app with no user-to-user surface. State that explicitly as the defense (a reviewer seeing "AI chat + capture" may ask).
- **Google Photo & Video Permissions policy** — sidestepped today because capture is `getUserMedia`, not `READ_MEDIA_IMAGES`. Do **not** add broad-storage/media-read permissions without the Play declaration (and note only the Photo-Library *Add* usage string exists on iOS — a future in-app library picker needs the *read* string too).

---

## 1e. The ASAP critical path (added 2026-08-13)

The checklist above is the full picture; this is the **ordered** version — what actually
gates the next store upload, and what can run in parallel. The honest summary: **the
remaining blockers are mostly `[acct]`, not `[code]` — with one hard `[code]` exception.**
Accounts, hosted assets, and legal copy carry most of the date. ⚠️ **Revised 2026-09-07:**
this used to read *"almost entirely `[acct]`"* with the implication that engineering could
no longer pull the date in. That is no longer true — **target API 36 (§1a) is a `[code]`
blocker that now gates every Play upload**, its deadline has already passed, and clearing
it means an AGP upgrade rather than a one-line edit. Start it in parallel with enrollment.

**Sequence — the long pole is Apple enrollment, so start it today.**

| # | Do this | Owner | Blocks | Can start now? |
|---|---|---|---|---|
| 1 | **Apple Developer Program enrollment** + App Store Connect app record for `com.companionintelligence.app` | [acct] | *everything* on iOS | ✅ yes — org verification alone can take days |
| 2 | **Google Play Console** account + app record; enroll in **Play App Signing**; generate the upload keystore | [acct] | everything on Android | ✅ yes |
| 3 | Create the **App Store Connect API key**, **Apple Distribution cert**, **App Store provisioning profile**; add all 11 secrets from §2 to the repo | [acct] | first TestFlight build | after 1 |
| ~~3.5~~ | ~~**Land `mobile-release.yml` on `main`**~~ — **done; this row was stale.** The workflow *is* on the default branch (confirmed 2026-09-07), so the `HTTP 404: workflow not found on the default branch` described here no longer happens and no cherry-pick is needed — it has in fact been dispatched from `main` twice since. ⚠️ Being dispatchable is **not** the same as having built anything: both runs ended without an artifact (see the 2026-09-07 correction in §0) | [code] | ~~step 4~~ | — |
| 4 | Run **Mobile Release with `sign=true`** (still a dry run unless `dry_run=false`) — proves signing, export, and App Store Connect validation without consuming a build number. Without `sign=true` a dry run builds unsigned. Signed uploads ran on 2026-10-31 (§1a), before the workflow changed on 2026-12-04 | [code] | first real upload | after 3 (3.5 is already done) |
| ~~4.5~~ | ~~**Raise target API to 36**~~ — **done 2026-09-09** via `variables.gradle` + AGP 8.10.0 while staying on Capacitor 7. A Capacitor 8 migration is still a follow-up (no longer blocked by background-geolocation since 2026-10-26). | [code] | ~~any Play upload~~ | — |
| 5 | **Stand up the reviewer-facing CI-Server** — seeded, public DNS, valid TLS, **no Cloudflare Access in front**. The demo *account* (`demo@ci.computer` at `hub.ci.computer`) already exists; the *instance* does not, and this is a self-hosted platform so someone has to build it | [acct] | *review approval on both stores* | ✅ **yes, and it is the true long pole after enrollment** |
| 6 | **Privacy policy URL, EULA, public account-deletion URL** | [acct] | submission forms | ✅ yes |
| 7 | **Nutrition label / Data Safety answers, EU trader status, age rating, screenshots** | [acct] | submission forms | ✅ yes — Android phone set; tablet shots optional |
| ~~8~~ | ~~**Background purge job** consuming `purge_after`~~ — **done 2026-08-13**; 6/7 can now claim deletion, within the limits in `docs/architecture/account-deletion.md` | [code] | ~~truthful deletion claims in 6/7~~ | — |
| 9 | ~~**iPad layout pass**~~ — iOS-only; resolved 2026-08-19 as iPhone-only (see [`../ios/DELIVERY.md`](../ios/DELIVERY.md) §1a). **Android large screens remain unaddressed** and have no opt-out | [code] | large-screen quality on Play | not a submission gate |
| 10 | **On-device Android + iOS pass** — cleartext/LAN, edge-to-edge, and the three things the simulator cannot prove (see below) | [both] | launch confidence | after 1–3 |

**Current release route:** Android is already publicly listed on Google Play. The
current CI build was uploaded to the Play internal track only; that does not change
the public production release. On iOS, items 1–4 put a signed build in TestFlight
internal; public App Store availability still requires the iOS review path below.

**The two things most likely to slip the date, ranked:**

1. **The demo server (5).** A self-hosted client with no reviewer-reachable backend is a
   well-known automatic rejection, and it gates *every* review-based channel on *both*
   stores. It is not an engineering afterthought — treat it as the launch dependency.
   The demo *account* is done; the *instance* is not, and on a self-hosted platform that
   instance is real infrastructure work. Two traps, both already observed on live hosts:
   pointing review at the **Portal** (which has no `/api/graphql`) and putting the
   instance behind **Cloudflare Access** (which makes an otherwise healthy box
   indistinguishable, to a reviewer, from a dead one).
2. ~~**iPad (9).**~~ **Not an Android risk, and resolved on iOS** 2026-08-19 as iPhone-only
   — see [`../ios/DELIVERY.md`](../ios/DELIVERY.md) §1a. What *does* carry over: Play ships
   to tablets and Chromebooks by default with no device-family opt-out, and the shared web
   layout has no tablet tier. That is a quality signal, not a submission blocker.

**Known-unfixed defects that should not ship, in severity order** *(all acknowledged in
the PR that added them — listing them here so they are visible from the delivery plan,
not only from a PR description)*:

- 🟠 **iOS API key was backup-migratory — now mitigated, not yet properly fixed.**
  `capacitor-secure-storage-plugin` writes with `kSecAttrAccessibleAfterFirstUnlock`, not
  `…ThisDeviceOnly`, so the appliance API key rode along in encrypted backups and
  **restored onto different hardware.** `ios/App/App/KeychainHardening.swift` now sweeps
  every `cap_sec` item to `…ThisDeviceOnly` at launch and on backgrounding; verified at
  runtime on an iOS 27 simulator (`ck` → `cku`, idempotent, secret preserved). The proper
  fix is still S0 in `SECURITY_ARCHITECTURE.md` — a native store that writes the right
  class in the first place. Downgraded 🔴→🟠, **not** cleared.
- 🔴 **Android Keystore silently degrades** to plain Base64 in SharedPreferences if
  Keystore init throws — logging an error while reporting success.
- 🟠 **The outbox *is* encrypted at rest — but the iOS ciphertext check has not been run.**
  Both platforms open the outbox as **SQLCipher (AES-256)**, keyed from the platform secure
  store as a raw key (`OutboxStore.kt`, `OutboxStore.swift`, `OutboxDatabaseKey`). ⚠️ This
  line previously read *"the outbox is not encrypted at rest (plaintext SQLite behind the
  app sandbox)"*, which was already untrue when written — see §1a, which correctly notes
  that shipping SQLCipher re-opens the export-compliance declaration. What remains open is
  narrower and specific to iOS: the Android suite asserts the file **does not** begin with
  `SQLite format 3`, and **no equivalent assertion has been reported on iOS**. Until it is,
  iOS encryption at rest is a property of the code, not an observed property of the file —
  and the failure mode is silent (`import SQLite3` instead of `import SQLCipher` compiles
  and runs cleanly against the OS's *unencrypted* SQLite). Do that check before any Data
  Safety answer leans on it.
- 🟠 **Android app-wide `usesCleartextTraffic="true"`** — the deferred item above, and a
  User Data policy violation once sensitive data flows.

---

## 2. Recommended ship path

**Maintain Android on Google Play; launch iOS on the App Store with a seeded HTTPS demo CI-Server and App Store review.**

1. Build the review-enabling assets first (all the 🔴 P0s): demo server + account, privacy policy + EULA + **in-app account deletion**, honest nutrition-label / Data-Safety answers (cleartext disclosed), signing lanes.
2. Stage Android updates on the Play internal track, and submit iOS through **TestFlight internal then external testing**.
3. Submit iOS for public App Store review, **iPhone-only** initially to minimize first-review surface. Promote Android updates from internal testing to Play production after confirming test results and policy declarations.

**Alternatives** (secondary, not primary): Apple Business Manager **Custom Apps** + Play **private/unlisted** are a good *parallel* channel for enterprise appliance buyers (still full review, capped reach). **Unlisted** distribution is a useful interim soft-launch. **Apple Developer Enterprise Program is off the table** unless the audience is strictly internal Lifescope staff — using it for a public/self-hosted product violates the agreement. The demo server is the load-bearing unlock for *every* review-based channel, so build it once.

---

## 3. Roadmap — "make the app work better"

Phased **Now** (next release train) / **Next** (following quarter) / **Later**. Effort S/M/L/XL.

### Now
| Item | Effort | Notes |
|---|---|---|
| **Sentry — web bundle** (`@sentry/react` in `@ci/fe-web`) | M | One init covers web **and** native (same bundle ships via `webDir`). Captures JS errors, unhandled rejections, React render errors. Needs a DSN + release/env tags. |
| **Sentry — native crashes** (`@sentry/capacitor`) | M | JS-only Sentry misses Swift/Kotlin crashes (App Intents, `UIScene`). Install into the standalone mobile project; upload dSYM/mapping. |
| **Unified version/release strategy** | M | Single source of truth → iOS build, Android `versionCode`, web build id, and the Sentry release tag. Prerequisite for symbolication + non-duplicate uploads. |
| **In-app deep-link router** (`companion://` + `https` → app routes) | M | Today only `companion://oidc` is handled. A generic router (`/memory/:id`, `/thread/:id`, `/search?q=`) is the shared foundation for universal links, Spotlight, widgets, share-in. |
| **QR server-pairing deep link** | S | Replace hand-typing the appliance URL on first run with a `companion://pair?origin=…(+one-time token)` QR the server/Hub renders. Builds on the router. |
| **Biometric app-lock** (Face ID / Touch ID / fingerprint) | M | **Done 2026-10-19** as `@ci/capacitor-app-lock` (native state + overlay, OS prompt with passcode fallback, `FLAG_SECURE` / iOS blur, Settings → App lock; default off). See `SECURITY_ARCHITECTURE.md` § 4.0. |
| **Reviewer demo mode** | M | See §2 — one-tap "Try the demo" against the hosted sample server; unblocks review *and* new-user onboarding. |

> **Not the same thing as the in-app camera scan already shipped.** The "Scan QR Code"
> button on the Memory Server URL screen (`ServerSettingsPage`, `scanQrCode()` in
> `@ci/common`'s native bridge) is a user-initiated camera scan of a plain `http(s)`
> origin — no deep link, no router, no OS-level handoff. The **QR server-pairing deep
> link** item above is a different mechanism: an *incoming* `companion://pair?origin=…`
> URL that the OS hands to the app (e.g. from tapping a QR result outside the app, or a
> notification), requiring the in-app deep-link router this table lists as a separate
> prerequisite. Building the camera-scan path does not close this item.

### Next
| Item | Effort | Notes |
|---|---|---|
| **Push notifications — backend device-token endpoint** | M | Prerequisite for all remote push. There's an existing `devices` domain to build on; no APNs/FCM code exists yet. |
| **Push — `@capacitor/push-notifications` client** | M | Reuse the `POST_NOTIFICATIONS` permission already declared; local notifications already wired. |
| **Push — APNs (iOS) + FCM (Android) senders** | L each | APNs `.p8` + Push entitlement (adds the first `App.entitlements`); FCM needs a Firebase project + `google-services.json` (build.gradle already conditionally applies the plugin). |
| **Notification fan-out** | M | Wire push to meaningful signals — new insights / anomalies / suggested actions, daily summary, HBPE forecast changes. ⚠️ The derivation layer is currently scaffolding with no producer ([[ai-insight-system-state]]), so there's nothing to notify *from* yet. |
| **Sentry — backend** (`@sentry/node` in NestJS `GlobalExceptionsFilter`) | M | Backend has only local pino logs today. Decide self-hosted vs SaaS given the confidential appliance posture. |
| **Source map + dSYM + mapping upload in CI** | M | Enable vite `build.sourcemap`, Android minify + `mapping.txt`, collect iOS dSYM; upload to Sentry per release. |
| **Deepen Apple App Intents** | M | Parameterized App Shortcuts via `AppEntity`/`AppEnum` (current free-text params can't interpolate into Siri phrases); more intents (Capture, Today's Summary, Forecast); CoreSpotlight indexing of memories. |
| **Android App Actions / dynamic Shortcuts** | L | Zero equivalent of the 4 iOS intents today. `ShortcutManager` + App Actions (Ask/Search/Remember/Capture) + a keystore config bridge (Android analogue of `CompanionConfig.swift`). |
| **Universal Links + Android App Links** | L | Real `https` links open specific memories/threads. `AppDelegate` already forwards `NSUserActivity`; needs an entitlements file + hosted AASA/`assetlinks.json` + the deep-link router. Also lets OIDC migrate off the hijackable custom scheme. |
| **Offline read cache** (interim before PowerSync) | M | Cache last-viewed memories so the app is usable when the appliance is unreachable — a real failure mode for a self-hosted backend. |
| **Accessibility pass** (VoiceOver/TalkBack, Dynamic Type, contrast) | M | Also an EU legal obligation — the **European Accessibility Act** (in force June 2025) reaches consumer apps sold into the EU, not just UX polish. |
| **Low-end Android WebGL / 3D-graph degradation** | L | The 3D knowledge-graph can stutter/crash the webview on low-GPU devices; detect tier and fall back to 2D / capped nodes. |

### Later
| Item | Effort | Notes |
|---|---|---|
| **PowerSync local-first client** | XL | The client is wired. After sign-in the app opens an on-device SQLite working set and asks `GET /api/powersync/token` for sync credentials, but it only syncs when the Memory server sets `POWERSYNC_URL` and `POWERSYNC_JWT_SECRET`. The Marketplace stack sets neither and ships no PowerSync service, so store installs keep no synced data on the phone: the app asks once per sign-in or app start, gets a 503 with `POWERSYNC_NOT_CONFIGURED` and stays on GraphQL. Turning PowerSync on for servers that store users reach puts their notes, messages and threads on the phone, so re-check both stores' privacy answers before that ships. |
| **Share extension / share target** | XL | Capture a photo/URL/text from any app into Companion. iOS Share Extension + App Group; Android `ACTION_SEND` intent-filter; ingest endpoint. |
| **Home-screen widgets** | L | WidgetKit + Android App Widget: recent memory + one-tap capture (App-Intent-backed). |
| **Notification preferences** (per-category opt-in + quiet hours) | M | Once multiple push categories exist, stored server-side against the device record. |
| **Automated store metadata + screenshot pipeline** (fastlane `deliver`/`supply`) | M | Reproducible listing/privacy updates in-repo instead of hand-entry. |
| **OTA web-bundle update model** | L | The app bundles the web build, so a web fix needs a full store re-release today. A Capacitor live-update layer helps — but respect Apple **2.5.2** limits on downloading executable code. |
| **Background capture (constrained)** | XL | Heavily restricted on iOS, battery-sensitive on Android. Spike the platform limits before committing. |
| **Tablet / large-screen adaptive layout** | L | Play delivers to tablets and Chromebooks by default and there is **no** `TARGETED_DEVICE_FAMILY`-style opt-out, so large screens get the phone/desktop layout as-is. Needs a real tablet tier in `@ci/fe-web` + `@ci/common`: a size-class layer replacing the `MOBILE_BREAKPOINT = 896` boolean — which is declared **twice**, in two unrelated packages (`frontend/packages/common/src/hooks/useDeviceLayout.ts:6` for `useDeviceLayout().isMobile` and `frontend/packages/shadcn/src/hooks/use-mobile.ts:3` for `useIsMobile()`), so both have to move together or the two halves of the layout will disagree about what "mobile" is; persistent labels on `SecondaryNavigation`'s icon rail under touch (hover-only `Tooltip`s never appear on a tablet); and no component-tree swap across the breakpoint (`ResponsiveLoader` remounts `MemoryPage`/`SearchPage` on rotate). Shared with the iOS iPad re-entry — see [`../ios/DELIVERY.md`](../ios/DELIVERY.md) §3. |

---

## 4. Legal / compliance artifacts (own these before EU launch)

Beyond "publish a privacy policy," a personal-data client needs: **controller/processor determination** (the user is arguably the controller for their own appliance; the demo server makes Lifescope a controller/processor for demo data), **GDPR Art. 13/14 disclosures + lawful basis + DPA/RoPA**, **CCPA/CPRA** notice-at-collection (no "sale" → no Do-Not-Sell mechanism, worth stating), **UK-GDPR**, **DSA trader identity**, a **EULA**, an **age/COPPA posture** (recommend 17+), and **EAA accessibility** for EU. Demo-server opsec: TLS-only, isolated/throwaway, rate-limited, residency-considered.

> **See also:** [`SECURITY_ARCHITECTURE.md`](./SECURITY_ARCHITECTURE.md) — encryption at rest, key management, biometric app-lock, remote revoke/wipe, egress accounting, transport, and third-party data minimization, with the hard gates on which device data source may not ship before which control exists.

---

_Audit basis: 5-dimension review + completeness critic, 2026-07-15, against the branch at
`frontend/apps/android`. Store policies change frequently — re-verify Apple App Review
Guidelines and Google Play policies at submission time._
