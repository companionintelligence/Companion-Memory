# @ci/capacitor-local-hub

Capacitor plugin for the **Local Hub**: an embedded, loopback-only HTTP server that runs
inside the CI-Server mobile app. Unlike `@ci/capacitor-local-llm` (Android-only), this
plugin ships native implementations for both Android and iOS.

## Design: three phases

The Local Hub is planned in three phases. **Phases 1 and 2 are implemented** (Phase 2
partially -- see its scope boundaries below). Phase 3 is documented so the shape of what
plugs in later is clear, but it is not built yet.

### Phase 1 -- skeleton (done)

- `start()` / `stop()` / `getStatus()` lifecycle for an embedded HTTP server bound to
  `127.0.0.1` on an OS-assigned ephemeral port.
- `GET /api/health`, gated by a per-launch bearer token.

This exists so the app can depend on "there is a local server at a known `baseUrl` with a
known bearer token", and so later features have a lifecycle and an auth model to plug into
rather than inventing their own.

### Phase 2 -- durable capture outbox (implemented; see scope boundaries)

An on-disk, SQLCipher-encrypted SQLite database local to the app, used as a durable
write-behind queue: the web
client (running inside the same WebView) writes captures to the Local Hub instead of
directly to CI-Server, the Local Hub commits them to disk *before* answering, and a flush
process replays them against CI-Server's REST API as connectivity allows. This is what lets
the client keep working -- and keep the user's intent durable -- through flaky or absent
connectivity, without the web app itself implementing retry/replay logic.

The full route contract, the capacity/attempt policy, and what is deliberately **not** in
this pass are in [Outbox contract](#outbox-contract-implemented) below.

### Phase 3 -- local inference + read mirrors (not yet built)

- An embedded `llama.cpp` runtime for local-only inference, as an alternative/complement
  to `@ci/capacitor-local-llm`'s LiteRT-LM path.
- Local mirrors of the read endpoints CI-Server's memory domain exposes today (e.g.
  `GET /api/memory/search`), served from the same Local Hub process so the client can read
  recent memory fully offline, backed by data synced down via the same
  outbox/sync machinery as Phase 2.

## Lifecycle contract (implemented)

```ts
interface LocalHubPlugin {
  start(): Promise<{ baseUrl: string; token: string }>;
  stop(): Promise<void>;
  getStatus(): Promise<{ running: boolean; baseUrl?: string }>;

  // Keystore-backed credential store. Not part of the HTTP surface -- these work whether
  // or not the server is running. See "Secure credential storage" below.
  secureGet(options: { key: string }): Promise<{ value: string | null }>;
  secureSet(options: { key: string; value: string }): Promise<void>;
  secureRemove(options: { key: string }): Promise<void>;
}
```

- **`start()`**: if not already running, binds an HTTP server to `127.0.0.1` (never
  `0.0.0.0`) on port `0` (OS-assigned free port), generates a fresh cryptographically
  random bearer token (32 bytes, base64url), and returns `{ baseUrl, token }`. The token
  is never persisted to disk and is regenerated every time a fresh server actually starts.
  If already running, returns the existing `baseUrl`/`token` without restarting or
  rotating the token.
- **`stop()`**: stops the server if running. No-op otherwise.
- **`getStatus()`**: current running state and `baseUrl` if running.
- **`GET /api/health`**: Requires `Authorization: Bearer <token>` with the exact token
  `start()` returned.
  - Valid token: `200 {"status":"ok","version":"0.2.0"}`
  - Missing/wrong token: `401` with a minimal JSON error body.
  - The `version` moved `0.1.0` -> `0.2.0` when the outbox routes landed; it tracks this
    package's phase markers, not the app version.

### Security posture

- The server binds explicitly to the loopback interface (`127.0.0.1`), so it is never
  reachable from the LAN or any other device, regardless of firewall/VPN state.
- Every route requires the current per-launch bearer token, so no other app on the same
  device can call it either, short of somehow obtaining a live token from this plugin's
  own `start()` response.
- The token is generated fresh per `start()` call from a CSPRNG (`SecureRandom` on
  Android) and is never written to disk, a log, or persistent storage.
- The bearer check runs *before* route dispatch, so an unauthenticated caller cannot even
  probe which routes exist -- every path answers `401`, not `404`.
- **CORS is load-bearing, not decoration.** The caller is the app's own WebView, but
  Capacitor loads it from a different origin (`https://localhost` on Android,
  `capacitor://localhost` on iOS), so the browser enforces CORS against this loopback
  server. Two rules follow, both learned from real device runs:
  1. *Every* response -- including `401`/`404`/`507` -- must carry
     `Access-Control-Allow-Origin`, or `fetch()` rejects it before JS can read it.
  2. `Access-Control-Allow-Headers` must list both `Authorization` **and** `Content-Type`.
     A JSON request body is itself a preflight trigger, so omitting `Content-Type` breaks
     every outbox write in exactly the way the missing `Access-Control-Allow-Origin`
     originally broke every read.

  The wildcard `Access-Control-Allow-Origin: *` does not weaken the boundary: the bearer
  token is what gates access, and the `OPTIONS` preflight is answered *unauthenticated* on
  purpose (browsers send it without credentials; a `401` there kills the real request
  before it is ever sent).

## Outbox contract (implemented)

The durable capture outbox lives at `/api/outbox` on the same server, behind the same
bearer token and the same CORS handling. The web client `POST`s a capture, gets an
immediate durable acknowledgement, and a flusher drains the queue against CI-Server when
connectivity allows.

### Routes

All routes require `Authorization: Bearer <token>` except the `OPTIONS` preflight.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/outbox` | Enqueue one item. `201`, or `507` when full. |
| `GET` | `/api/outbox` | List items oldest-first. Optional `?status=pending\|needs_attention\|all` (default `all`), `limit` and `after` (a `seq`) to page. |
| `DELETE` | `/api/outbox` | Remove every item. Sign-out only. `200 {"deleted": n}`. |
| `POST` | `/api/outbox/owner` | Re-stamp the rows of earlier owner stamps to the current one. `200 {"updated": n}`. |
| `POST` | `/api/outbox/delete` | Remove an uploaded batch, `{"ids": […]}` (1 to 500), in one commit. `200 {"deleted": n}`. |
| `GET` | `/api/outbox/{id}` | One item **including** `payload`. `404` if unknown. |
| `DELETE` | `/api/outbox/{id}` | Remove one item (successful flush, or deliberate user discard). `204` / `404`. |
| `POST` | `/api/outbox/{id}/attempt` | Record a flush outcome. `204` on success, `200` with the updated item on failure, `404` if unknown. |
| `POST` | `/api/outbox/{id}/retry` | Move an item back to `pending` with `attempts` reset to 0. `200` / `404`. |

**Enqueue** — `POST /api/outbox`

```jsonc
// request
{
  "kind": "note",                          // opaque to the sidecar ("note" | "capture" | …)
  "payload": { "text": "…" },              // opaque JSON object the flusher POSTs onward
  "capturedAt": "2026-08-13T10:00:00.000Z",// ISO-8601, CLIENT time at capture
  "idempotencyKey": "01J…",                // client-generated ULID/UUID
  "owner": "https://memory.example.com 1a2b…" // optional; opaque account + server stamp
}
// 201
{ "id": "…", "status": "pending", "capturedAt": "2026-08-13T10:00:00.000Z", "seq": 1 }
```

- `capturedAt` is stored **verbatim** and never replaced with server/device-receive time.
  An item that sits in the queue for a day still reaches CI-Server with the timestamp the
  user actually captured it at.
- `idempotencyKey` is unique: re-`POST`ing the same key returns the **original** row
  (same `id`, same `seq`, same `capturedAt`) with `201` again, and creates nothing. A
  differing `payload` on a replay is ignored -- first write wins. Answering `201` on a
  replay is deliberate: the caller retried because it never saw the first response, so it
  should not have to special-case the second one.
- `owner` names the account and Memory server the capture belongs to. The sidecar stores it
  and hands it back on every item; it never interprets it. The web flusher sends a row only
  under the session it was stamped for, so a capture queued by one person cannot upload
  into the next account signed in on the same phone. A row from a client that sent no
  `owner` (or from before the column existed) reads back as `"owner": null`.
- Missing/blank `kind`, `capturedAt`, or `idempotencyKey`, a `payload` that isn't a JSON
  object, or an `owner` that is present but not a non-empty string, are rejected
  `400 {"error":"invalid_request","detail":"…"}`.
- `507 {"error":"outbox_full","detail":"…"}` when the queue is at its cap (below).

**List** — `GET /api/outbox`

```jsonc
{
  "items": [
    { "id": "…", "kind": "note", "capturedAt": "…", "seq": 1,
      "status": "pending", "attempts": 0, "lastError": null, "owner": "…" }
  ],
  "counts":   { "pending": 1, "needsAttention": 0, "total": 1, "pendingByKind": { "note": 1 } },
  "capacity": { "max": 5000, "used": 1, "warnAt": 4000 },            // everything but fixes
  "positionCapacity": { "max": 100000, "used": 0, "warnAt": 80000 }  // kind "positions"
}
```

- **Ordering is strict FIFO by `seq`**, a monotonic autoincrement. It never depends on the
  wall clock -- device clocks move backwards (NTP correction, manual change) and replay
  order must not. `seq` is also never reused after a delete (SQLite `AUTOINCREMENT`),
  so a new item can't sort ahead of one already queued.
- **Page through a long queue** with `limit` and `after`, the last `seq` seen. `counts` and
  both capacities always cover the whole queue, so `?limit=1` is a cheap queue-depth read.
- **List responses deliberately omit `payload`** -- payloads can be large (media, long
  notes) and a queue-depth poll shouldn't stream them. Use `GET /api/outbox/{id}` for the
  full item.
- `lastError` is always present, `null` when there has been no failure. `owner` is always
  present too, `null` on a row queued without one.

**Attempt** — `POST /api/outbox/{id}/attempt`

```jsonc
{ "ok": true }                                            // -> 204, item deleted
{ "ok": false, "error": "…", "permanent": false }         // -> 200, updated item
```

- `{"ok":true}` is exactly equivalent to `DELETE`: a flushed item leaves the queue rather
  than accumulating a "done" state somebody would later have to garbage-collect.
- `{"ok":false}` increments `attempts` and stores `lastError`. The item becomes
  `needs_attention` if `permanent` is true **or** `attempts` reaches `MAX_ATTEMPTS`;
  otherwise it stays `pending`.
- The response is the list-shaped item (no `payload`).

**Re-stamp** — `POST /api/outbox/owner`

```jsonc
{ "from": ["https://memory.example.com 1a2b…"], "to": "https://memory.example.com 3c4d…" }
// -> 200 {"updated": 2}
```

- Every row whose `owner` is one of `from` gets `owner` = `to`, whatever its status. The
  web layer calls it when the phone signs in again as the same account on the same Memory:
  the new key is a new stamp, and rows queued under the old one would otherwise never send.
  Which stamps belong to the same account is decided by the web layer
  (`@ci/common`'s `outboxOwners.ts`); the sidecar never interprets stamps.
- `from` must be a non-empty array of at most 64 non-empty strings, and `to` a non-empty
  string, or `400`. Duplicates, and `to` itself, are ignored.

**Retry** — `POST /api/outbox/{id}/retry` sets `status` back to `pending` and `attempts` to
`0`. It applies to any existing item, not only `needs_attention` ones, so it is idempotent.
`lastError` is deliberately **kept** -- it is the only record of why the item stalled, and
the next failed attempt overwrites it anyway.

### Durability and policy

These are the point of the feature, not incidental:

- **Real on-disk SQLCipher in app-private storage.** Android:
  `/data/data/<pkg>/databases/ci_local_hub_outbox_enc.db` (via SQLCipher's
  `SQLiteOpenHelper`). iOS: `Library/Application Support/<bundle id>/ci-local-hub-outbox.sqlite3`
  inside the app container. Both are OS-isolated from other apps *and* encrypted at rest --
  see [Encryption at rest](#encryption-at-rest--what-is-and-is-not-protected) below for what
  that does and does not cover.
- **The write is committed before the response is returned** -- never buffered in memory
  and flushed later. A force-quit or reboot immediately after the `201` cannot lose the
  item. (iOS additionally sets `PRAGMA synchronous = FULL`.)
- **Capacity: hard caps of 100,000 location fixes and 5,000 of everything else, `warnAt` at
  80% of each.** A moving phone queues a fix about every 150 m, so when fixes shared the 5,000
  a trip out of reach of Memory filled it after some 750 km and the rest was refused. The web
  app shows a banner from `warnAt` on, and Android also posts a notification, because the
  recorder runs with the app closed. At the cap, enqueue returns
  `507` and the caller must surface it. The queue **never** silently drops or evicts user
  data to make room -- an older capture is also something nobody agreed to lose. Callers
  see pressure coming via the capacity blocks on `GET /api/outbox` before hitting the wall.
- **`MAX_ATTEMPTS = 5`** failed attempts before an item lands in `needs_attention`.
- **Nothing is ever discarded silently.** Every terminal state is either an explicit
  `DELETE` (successful flush or deliberate user discard) or a visible `needs_attention`
  row waiting for the user.

### Encryption at rest — what is and is not protected

The outbox database **is** encrypted at rest, with SQLCipher (AES-256). Be precise about what
that buys, because "encrypted" is easy to over-claim:

**Protected.** The database *file*. An attacker who obtains the bytes — a rooted or
jailbroken device, a forensic image, a recovered flash page, a filesystem snapshot, a stolen
powered-off phone — sees ciphertext. The file does not begin with SQLite's `SQLite format 3`
magic and cannot be opened by any SQLite tool without the key.

**Also protected: deletion.** The key lives in the OS keystore, never on disk in usable form
and never exportable. Destroying that one keystore entry renders every copy of the database
file permanently unopenable, however many copies exist. That is the property that makes a
future "erase this device" a real operation rather than a `File.delete()` on recoverable
pages.

**Not protected: a running app that has already opened the database.** The key is in the
process the moment the sidecar starts, which it does eagerly at launch. Anything with code
execution inside the app can read the rows, and the loopback HTTP surface still answers to
whoever holds the per-launch bearer token. Encryption at rest defends a *device at rest*; it
is not a defence against a compromised or unlocked running app. The app-lock that covers that
case is a separate, unbuilt control.

**Not protected: the plaintext file's historical bytes.** The migration below overwrites the
old plaintext database before unlinking it, but on wear-levelling flash the controller may
write that overwrite elsewhere and leave the original block intact. It is the right gesture,
not a guarantee — which is exactly why encryption, not deletion, is the control this design
leans on.

#### Keys

| | Android | iOS |
| --- | --- | --- |
| Wrapping key | AES-256-GCM in `AndroidKeyStore`, alias `…localhub.outbox_dek_v1`, StrongBox-backed when the device has it | Keychain item, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` + `kSecUseDataProtectionKeychain` |
| Database key | 32 bytes of `SecureRandom`, wrapped by the above, stored as `version‖iv‖ciphertext` in app-private SharedPreferences | 32 bytes of `SecRandomCopyBytes`, stored directly in the Keychain item |
| Form passed to SQLCipher | `x'<64 hex>'` — a **raw key**, so PBKDF2 is skipped entirely | same |
| Also on disk | — | DB file set to `.completeUntilFirstUserAuthentication` and excluded from backups |

Raw key rather than a passphrase because there is no passphrase in this design: native auth is
an API key, not something the user types at launch. PBKDF2 exists to stretch a *low-entropy*
secret; stretching 256 bits of CSPRNG output buys nothing and costs milliseconds on the
critical path of every cold start.

**The key is never biometric-gated.** No `setUserAuthenticationRequired` on Android, no
`SecAccessControl` biometry on iOS, and — a deliberate deviation from
`SECURITY_ARCHITECTURE.md` §2.4/§3.1 — no `setUnlockedDeviceRequired` either. That flag is the
Android twin of iOS's `kSecAttrAccessibleWhenUnlocked`, which §3.1 of that document rejects at
length because the sidecar must be able to write while the screen is locked; setting it would
break background ingest and make the two platforms inconsistent in the direction the document
argues against. `AfterFirstUnlock` semantics — available from the first unlock after boot until
power-off — are what a background ingest daemon needs, and are what both platforms use here.

**Fail closed.** If the keystore cannot produce the key, the store throws and `start()` rejects.
There is no unencrypted fallback anywhere in either implementation. This is deliberate and is
the specific defect being avoided: `capacitor-secure-storage-plugin` responds to a Keystore
failure by writing plain Base64 into the same SharedPreferences file and reporting success.

**When the key is lost but the database is not** (app data cleared out of order, a keystore
reset) the store raises `OutboxKeyLostException` rather than minting a replacement key. A fresh
key would surface as SQLCipher's generic "file is not a database", which reads like corruption
and hides the fact that user captures were lost. Deleting the file automatically is
**not** done: per `SECURITY_ARCHITECTURE.md` §3.4 that decision owes the user a warning naming
how many captures are about to go, and there is no UI for that yet. Until there is, this state
is a hard start-up failure — visible, which is the point.

### Migrating an install that predates encryption

The plaintext database (`ci_local_hub_outbox.db`) and the encrypted one
(`ci_local_hub_outbox_enc.db`) are **different files**, because the plain driver cannot open a
SQLCipher file and vice versa. On first open after the upgrade:

1. The encrypted database is created and its schema installed.
2. If a plaintext database exists, every row is copied across — `seq`, `id`, `kind`, `payload`,
   `captured_at`, `idempotency_key`, `status`, `attempts`, `last_error` — inside one
   transaction. `seq` values are preserved exactly, so FIFO replay order is unchanged.
3. Only after that transaction commits is the plaintext file overwritten and deleted, along
   with its `-journal` / `-wal` / `-shm` sidecars.

If anything in step 2 throws, the plaintext file is left untouched and the failure propagates
out of `start()`. The failure mode is a visible, retryable error — never a queue that came back
mysteriously empty. These rows have never reached any server; losing them would be precisely
what the outbox exists to prevent.

This is a file-level cutover, not a `SQLiteOpenHelper` version step. `DATABASE_VERSION` went
to `2` later, for the `owner` column alone: `onUpgrade` adds it to an existing table
(`NULL` on every row already queued) and still throws for any other step. The plaintext
import copies the v1 columns by name, so a predecessor file without `owner` still imports. (`SECURITY_ARCHITECTURE.md` §2.1 suggested bumping
it; against a brand-new file that would be a no-op, since `onCreate` runs and `onUpgrade` never
fires. The guard against destructive upgrades is worth more than the version number.)

iOS has nothing to migrate: no build containing `OutboxStore.swift` has ever run on a device,
so no plaintext predecessor exists in any app container.

### Secure credential storage

The plugin also exposes `secureGet` / `secureSet` / `secureRemove`, which are **not** part of
the HTTP surface — they work whether or not the server is running. They exist because the
appliance API key was held by `capacitor-secure-storage-plugin`, which has two defects:

- **iOS**: writes with `kSecAttrAccessibleAfterFirstUnlock` — *not* `…ThisDeviceOnly`. Items in
  that class are included in encrypted iTunes/Finder backups and restore onto new hardware, so
  the long-lived appliance credential silently migrates with a backup, with no
  re-authentication and no device record on the server learning about it. Android's half is
  covered by `allowBackup="false"`; iOS has no equivalent lever for that keychain class.
- **Android**: falls back from AndroidKeyStore RSA wrapping to **plain Base64 in the same
  `MODE_PRIVATE` SharedPreferences file** if Keystore init throws for any reason, with only a
  `Log.e`. The credential degrades to reversible storage on disk while the app reports success.

`CompanionSecureStore` replaces it for credentials, in the same two namespaces described above
(credentials and outbox keys are kept separate so either can be destroyed without the other).
`@ci/common`'s `secureStorage*` helpers route here, read through to the old plugin once, and
move any value they find — writing the new copy **before** removing the old one, so the failure
mode is "briefly stored twice", never "stored nowhere".

### Explicitly out of scope in this pass

These are deliberate follow-up slices, not oversights:

- **Background flushing of everything.** The web side flushes the whole queue while the app
  is in the foreground. Both phone apps also upload the tracker's location fixes with the app
  closed (see "Background upload of location fixes" below; iOS uncompiled); other kinds still
  wait for an app open.
- **Resumable large-media upload.** Payloads are ordinary JSON today; chunked/resumable
  media transfer is not implemented.
- **A recovery flow for a lost database key.** See `OutboxKeyLostException` above.
- **Remote wipe.** The crypto-shred primitives exist (`CompanionSecureStore.destroyKey()` on
  Android, `destroyAll()` on iOS) and are exercised by tests, but nothing calls them yet.

### Verification status

- **Android: 35 JVM tests, no device required.** These are the ones a human or a CI runner
  actually gets to run — `make test-android` from the repo root, or
  `./gradlew :ci-capacitor-local-hub:testDebugUnitTest` from `frontend/apps/android/android`
  — and `mobile-build.yml` runs them after the APK build. They cover the parts of
  `LocalHubServer` that are decisions rather than I/O, with a fake store standing in for
  SQLCipher:
  - `LocalHubServerAuthTest` (7) — the bearer check: header case-insensitivity, scheme
    matched case-**sensitively**, a prefix and a one-character-off token both rejected, a
    missing header answered `401` **with the CORS headers still attached**, the body drained
    even on a rejection, and preflight answered without a token for any URI.
  - `LocalHubServerRoutingTest` (7) — non-routes `404` before the store is touched, trailing
    and empty segments collapsing onto the same routes, the `507` cap and the capacity block
    echoing the store's own limits, a queue failure becoming a `500` that keeps CORS, and
    unknown ids reported `404` rather than pretended-successful.
  - `LocalHubServerJsonTest` (8) — the wire contract: a non-object body is `400` not a crash,
    blank strings rejected exactly like missing ones, `capturedAt` passed through verbatim,
    a replayed idempotency key answering identically, and the strict typing that a missing or
    non-boolean `ok`/`permanent` is refused rather than coerced.
  - `OutboxDatabaseKeyTest` (8) — key lifecycle: first run mints a raw key and hands SQLCipher
    the quoted 64-hex form, an existing key is reused verbatim, a key that does not read back
    is refused **before** anything is encrypted with it, and every way of losing the key over
    an existing database is *reported* rather than silently replacing the data.
  - `PlaintextShredderTest` (5) — the shredder overwrites in place (not by appending), scrubs
    past the end of its buffer, handles a missing or empty file, and scrubs every journal /
    WAL / shm sidecar before unlinking.

  Robolectric is load-bearing here rather than decorative: `LocalHubServer` speaks
  `org.json`, and AGP's mockable `android.jar` stubs every `org.json` method into a
  "not mocked" thrower. Robolectric supplies the real AOSP implementation — which matters
  precisely because the router's strict typing (`opt("ok") as? Boolean`) is where `org.json`
  implementations differ.

  **What these do not prove**: anything about encryption at rest, the keystore, or durability
  on a real filesystem. That is the instrumented suite below, and it is not a substitute.

- **Android: verified on-device.** **42 instrumented tests, 0 failures**, run against a real
  bound socket, a real on-disk SQLCipher database, and the real AndroidKeyStore on an
  API-35 emulator.
  ```
  cd frontend/apps/android/android
  ./gradlew :ci-capacitor-local-hub:connectedDebugAndroidTest
  ```
  - `LocalHubServerTest` (30) — enqueue/list/counts/capacity, FIFO ordering (including a
    backwards-moving `capturedAt` and seq-reuse-after-delete), idempotent replay, the attempt
    and retry state machine, the `507` cap, `401` on every outbox route, concurrent enqueues
    from multiple threads, survival across closing and reopening the store against the same
    database file, **plus**: the database file on disk does not carry SQLite's magic header and
    contains neither the payload text nor the idempotency key; a different key cannot open it;
    an unusable keystore produces no database at all rather than an unencrypted one; and a real
    plaintext outbox built with the framework driver migrates across with every row, `seq`,
    `status`, `attempts`, `lastError`, payload and idempotency key intact, after which the
    plaintext file is gone.
  - `CompanionSecureStoreTest` (12) — round-trip, namespace isolation, key generation on
    hardware without StrongBox (the emulator, so the fallback path runs for real), a fresh IV
    per write, and the fail-closed cases: an unusable keystore entry makes `set` **throw and
    write nothing** — asserted by decoding what landed in SharedPreferences and by scanning
    `shared_prefs`/`files`/`databases`/`no_backup` for the secret in both raw and Base64 form —
    a replaced key reports decryption failure rather than "no value", and `destroyKey()` makes
    even a restored ciphertext unrecoverable.

  **What the durability test does not prove**: an instrumented test lives in one process, so
  it cannot literally force-quit the app or reboot the device. It proves the rows are
  genuinely committed to the database file and survive a fresh store/server/token opened
  against that file. True force-quit/reboot survival still wants a manual check.

  **What no test here proves**: that SQLCipher actually *skipped* PBKDF2 for the raw key. The
  `x'…'` form is SQLCipher's documented raw-key syntax and reaches `sqlite3_key()` unchanged
  (verified by reading `SQLiteOpenHelper`/`SQLiteConnection` in the `sqlcipher-android` sources
  jar), but whether the native side took the raw-key branch is a *performance* property with no
  observable API. Getting it wrong would mean a slower cold start, not a weaker database.
- **iOS: builds, launches, and creates the outbox -- but the ciphertext assertion above has
  no iOS equivalent yet.** See the section below.

## Motion-gated background location (Android; implemented)

`startSignificantLocationUpdates` / `stopSignificantLocationUpdates` have an Android half
under `android/src/main/java/com/companionintelligence/localhub/location/`. iOS keeps
significant-change monitoring; the JS contract is one method on both.

**Why.** A location request that stays open for as long as Always is on keeps the GPS
receiver on around the clock, including the hours the phone spends sitting still.
`@capacitor-community/background-geolocation`'s once-per-second request measured at about a
quarter of the phone's daily drain; the always-on `LocationService` that replaced it (while
the background-location grant was off the table) idled better but still held a request all
day.

**What runs.** GPS only while moving, decided by signals that need nothing beyond the
location grants Always already holds. The activity-recognition API is deliberately not
used: it is its own "Physical activity" runtime permission, which reads as a different kind
of monitoring than location, and iOS's significant-change monitoring asks for nothing of
the sort.

| Signal | Source | Permission | Role |
|---|---|---|---|
| moving → still | the fixes: no 50 m of movement from where movement was last confirmed, for 5 minutes | location | stop `LocationService`, set a 100 m exit geofence at the resting spot |
| moving → still (sooner) | `TYPE_STATIONARY_DETECT` one-shot sensor (five seconds at rest); armed only while the service runs | none | never stops GPS by itself (a red light fires it too); shortens the fixes clock to 3 minutes |
| still → moving | the exit geofence, and nothing else | location + background location | evaluated by Android with cheap location, survives the process being frozen or killed, exempt for starting a location foreground service from the background |
| service refused | `startForegroundService` throws `ForegroundServiceStartNotAllowedException` | — | treated as "still": fence the fused provider's last known fix (then the last fix seen) and wait for the exit; with no location at all, stay "moving" and restart on the next resume |
| service missing on resume | state says moving, `LocationService.isRunning` is false | — | start it (allowed: the app is on screen); a running service, swiped notification or not, is never touched |
| reboot / app update | `TrackingRestoreReceiver` (`BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`) | `RECEIVE_BOOT_COMPLETED` (normal) | put the fence back, or restart the service mid-trip; `TrackingRestoreWorker` retries while Play Services comes up |
| background grant lapsed | the fence cannot be registered and `ACCESS_BACKGROUND_LOCATION` is no longer held | — | one notification asking for an app open, where the web side re-prompts; never posted while the app is on screen |

The geofence broadcast reaches `GeofenceReceiver` with no WebView, no plugin instance and no
JavaScript. `LocationService` (foreground service type `location`, with the notification
Android requires) runs in between and feeds every fix to `LocationTracker`.

**Why no sensor restarts sampling.** Since Android 9 an app in the background with no
foreground service receives no sensor events, one-shot triggers included. On a device, the
significant-motion trigger fired for the system's own listeners while this app's, registered
the same way, never heard it: the app had been frozen a minute after the stop. The
activity-recognition API is the OS-sanctioned route around that (Play Services delivers it
as a PendingIntent) and is exactly the permission this design declines. The stationary
sensor is unaffected, because it is only needed while the service is running, which keeps
the app eligible. The trade-off, stated plainly: the first stretch of every trip (the fence
radius plus Play Services' evaluation latency, typically a few hundred metres on foot and a
kilometre or two by car) is not sampled, and a trip shorter than the radius is not sampled
at all.

**When Android refuses the service.** A location foreground service may not be started from
the background, and "background" is wider than it sounds: an app launched behind the lock
screen (uid state `TOP_SLEEPING`, which is what `cap run`'s install-and-launch does to a locked
phone) or re-armed while another app is on screen is refused too. An earlier revision swallowed
that exception and recorded "moving" anyway: no GPS, no fence, and nothing that could ever
wake it. A phone sat in that state for three days (2026-10-09 15:52 to 10-12), and every trip in
between went unrecorded; `dumpsys activity services` showed the record with
`startForegroundCount=0`, `uidState: TPSL`, `code:DENIED`. Now `startSampling` reports the
refusal, and the tracker fences the phone's last known location and waits for the exit, the
one restart Android always allows. A second guard runs on every resume: if the state says
moving and the service is not alive in this process (refused with nothing to fence, or the
process died mid-trip before the sticky restart), it is started then, while the app is on
screen and the start is permitted. It is never restarted while running, so a swiped-away
notification stays away.

**What is recorded.** The tracker applies the web side's gate (150 m or 5 min, fixes looser
than 200 m dropped) and queues each accepted fix into the encrypted outbox from native code,
through the same `OutboxStore` the HTTP sidecar uses (`OutboxStores.shared`, one instance per
process so the idempotency check stays atomic). The record is `PositionRecordJson`, built
field for field like `buildPositionRecord` in `@ci/common` and pinned to the same fixture in
`PositionRecordJsonTest` and `deviceSourceLocation.test.ts`; the `source_id`
(`<deviceKey>:<epochMillis>`) is the outbox's idempotency key, so when the plugin is alive
and also hands the fix to JS as `significantLocation`, the web side's re-enqueue is a no-op.
Fixes are recorded whether or not the app is on screen: there is no second recorder.

**What JS hands over** (`SignificantLocationOptions` in `src/definitions.ts`): the device
key, provider, outbox owner stamp, the gate numbers, the geofence radius and the
notification copy — every value the web side owns, persisted in SharedPreferences so a
broadcast-started process builds exactly the record the web side would have. Nothing is
invented natively; a missing `deviceKey` rejects the call.

**Permissions.** `@CapacitorPlugin(permissions = …)` declares two aliases — `location`,
`backgroundLocation` — and `startSignificantLocationUpdates` walks them in the order
Android insists on (fine first; background on its own prompt, a Settings page from API 31).
Either refused → the call resolves, nothing is armed, and `significantLocationError`
`NOT_AUTHORIZED` fires, the iOS shape. No `ACTIVITY_RECOGNITION` anywhere in the manifest.

**State** lives in `SharedPreferencesTrackingStateStore` (config, moving/still, the last
queued fix for the gate, the last seen fix for the geofence centre, the still clock and the
stationary-sensor note) so a new process picks up mid-journey; a state saved by the
always-on predecessor (config + last queued fix only) reads as "moving", and the first fix
sets the rest. `LocationTrackerTest` drives the state machine through a fake platform and
the test support's `FakeOutbox`; `LocationSamplingGateTest` and `PositionRecordJsonTest` pin
the pure pieces.

**Verifying on a device.** `adb shell dumpsys location`: at rest, no `ProviderRequest`
with this app's uid. `adb shell dumpsys activity services <pkg>`: no `LocationService` at
rest, one while moving. `adb shell dumpsys activity service com.google.android.gms` →
"Geofencing:" lists the registered fence (empty = none). `adb shell dumpsys batterystats
--charged` after a day: the `gnss` line should cover the moving minutes, not the whole
period. Logcat tags: `LocationService`, `LocationPlatform`, `LocationGeofence`,
`LocationRestore`, `OutboxUpload`.

### Background upload of location fixes (Android; iOS uncompiled)

Without this, a trip recorded with the app closed sat in the outbox until the next app open,
and the appliance showed nothing of it. Now `upload/OutboxUploadWorker` (WorkManager, unique
work `ci-outbox-upload`, network required) sends the fixes on its own:

- **When.** The tracker asks for an upload after each queued fix (two-minute delay, so a
  drive's fixes go out in batches rather than one request each) and when the phone comes to
  rest (no delay). KEEP policy: one scheduled run at a time; a run re-lists the queue until
  it is empty, so fixes queued mid-run go out with it.
- **Where and as whom.** The origin is the `apiBaseUrl` the web side passes when it arms
  Always; the key is `ci.apiKey` from `CompanionSecureStore`, the one the app signs in with.
  A row goes out only when its owner stamp equals `OutboxOwnerStamp.of(origin, key)`, a port
  of `outboxOwnerStamp()` pinned to fixtures from the TypeScript, so nothing queued under one
  account is sent with another's key. Rows of other kinds are left to the web flusher.
- **Batches.** Up to 100 fixes to a request, on both platforms and in the web flusher. The
  appliance answers 201 even for records it did not store and lists them in `rejected`, so only
  rows absent from that list are deleted. Refused rows go again one at a time, and only a row
  refused on its own spends an attempt (or is parked, for a 4xx); three refused in a row end
  the run, since the appliance also answers this way while its database is away.
- **Failures.** `OutboxUploader` mirrors `flushOutbox`: an accepted row is deleted, a 4xx outside
  the retryable set parks it in `needs_attention`, anything else ends the run with
  `Result.retry()` (exponential backoff from one minute, up to ten attempts) without spending
  the row's attempts. Then `POST /api/v1/ingest/finish` with `reverse_position` and
  `estimate_locations`; the debt is persisted, so a finish that failed is retried by the next
  run even with nothing new to send.
- **The setting.** Settings -> Location -> "Upload in the background", on by default,
  stored natively (`ci_local_hub_upload` SharedPreferences) through `getBackgroundUpload` /
  `setBackgroundUpload`. Off cancels the pending run; on schedules one at once.
- **iOS (written 2026-10-30, UNCOMPILED -- build and test on a Mac first).** `OutboxUpload.swift`
  (owner stamp port, uploader; type-checked and exercised under Linux Swift 5.10 with a harness
  porting the Android tests, stamp fixtures included) and `OutboxBackgroundUpload.swift`
  (settings in UserDefaults, URLSession transport, `beginBackgroundTask`). It uploads right after
  the tracker queues a fix -- iOS relaunches the app in the background for each significant
  change, and significant changes are minutes apart, so there is nothing to batch -- and once
  more on every `ReplicaBackgroundSync` refresh, which catches fixes left when the network was
  down. The tracking config now carries `apiBaseUrl` on iOS too. Logs as `[OutboxUpload]`.

When the app is open as well, both sides can send the same row; the appliance drops a
position whose timestamp it already holds, so it is stored once.

## Background replica sync (Android; iOS uncompiled)

The PowerSync replica is synced by the web app's PowerSync client, which only runs while the app
is on screen. `replica/` keeps it current while the app is closed, so the copy (offline search
included) is fresh when the app opens rather than catching up then.

- **What runs.** `ReplicaSyncWorker` (WorkManager, unique periodic work `ci-replica-background-sync`,
  every 30 minutes, network + battery not low) runs `ReplicaSyncRunner`: fetch a token with the
  stored API key (`GET /api/powersync/token?cutoff=`), open the replica as the Capacitor SQLite
  plugin does (`AndroidReplicaCore`: SQLCipher, the passphrase under `secret` in that plugin's
  `sqlite_encrypted_shared_prefs`, `load_extension('libpowersync.so', ...)`), then drive
  PowerSync's core exactly as `@powersync/common`'s `rustSyncIteration` does -- `start` with the
  app's own start options, `POST <endpoint>/sync/stream`, `connection`/`established`, each line
  as `line_text` -- to the first `DidCompleteSync`, and `stop`. The core does all the bucket
  work; native code only moves bytes. Four-minute budget per run.
- **Never alongside the app.** `ReplicaSyncGate`: the app claims the replica before its client
  connects (`claimReplica` stops a run in progress by closing its stream, and waits for it), and
  releases it once disconnected on going to the background (`releaseReplica`) or when the
  activity is destroyed. A run starts only while the replica is released. In memory on purpose:
  a dead process took the WebView with it.
- **Skipped** with local writes waiting to upload (`ps_crud` non-empty): uploads are the app's
  job through its GraphQL connector, and the core holds checkpoints back over them anyway.
- **Config.** The web app's provider calls `configureBackgroundSync` on every connect with the
  Memory origin, the replica file, the working-set window and the start options
  (`frontend/apps/web/src/api/powersync/backgroundSync.ts`; its schema must be the app's).
  `clearBackgroundSync` on sign-out and on a Memory without sync.
- **Testing on a device (debug builds only):** `adb shell am broadcast -n
  com.ci.memory/com.companionintelligence.localhub.replica.ReplicaSyncNowReceiver -a
  com.companionintelligence.localhub.debug.REPLICA_SYNC_NOW`, then `adb logcat -s ReplicaSync`.
  The service logs the run under user agent `ci-replica-background-sync`.
- **iOS (written 2026-10-30, UNCOMPILED -- build and test on a Mac first).**
  `ReplicaSync.swift` (config, gate, runner; type-checked and exercised under Linux Swift 5.10
  with a harness porting the Android tests) and `ReplicaBackgroundSync.swift` (SQLCipher core,
  URLSession transport, `BGAppRefreshTask` `com.companionintelligence.localhub.replica-sync`;
  not compiled anywhere). PowerSync's core is registered natively through `CiPowerSyncCore.c`
  (the podspec now depends on `powersync-sqlite-core`), because a background launch runs no
  JavaScript. The app registers the task in `AppDelegate` and declares it in `Info.plist`
  (`BGTaskSchedulerPermittedIdentifiers`, background mode `fetch`). `Podfile.lock` was edited by
  hand for the new dependency; run `pod install` to refresh its checksum.
  Differences from Android: iOS decides when the task runs (no sooner than 30 minutes, often
  much later) and allows about 30 seconds (25 s budget here). The replica passphrase is a
  Keychain item the SQLite plugin writes with the default `WhenUnlocked`; `ReplicaKeychain`
  reseals it `AfterFirstUnlockThisDeviceOnly` (at launch and on every config handover) and
  excludes `Library/LocalDatabase` from backups, so a run can sync with the phone locked and
  a restored phone re-syncs instead of carrying the key over. Trigger a run from Xcode (app paused):
  `e -l objc -- (void)[[BGTaskScheduler sharedScheduler] _simulateLaunchForTaskWithIdentifier:@"com.companionintelligence.localhub.replica-sync"]`.

## Package layout

Modeled on `@ci/capacitor-local-llm` for consistency:

```
src/
  definitions.ts   # LocalHubPlugin TS interface (source of truth for native parity)
  index.ts         # registerPlugin('LocalHub', ...)
  web.ts           # no-op web fallback
android/
  build.gradle
  src/main/AndroidManifest.xml
  src/main/java/com/companionintelligence/localhub/
    LocalHubPlugin.kt        # @CapacitorPlugin(name = "LocalHub"): start/stop/getStatus + secure*
    LocalHubServer.kt        # NanoHTTPD subclass: loopback bind + bearer auth + routes
    OutboxStore.kt           # SQLCipher SQLiteOpenHelper-backed durable queue + plaintext migration
    OutboxDatabaseKey.kt     # 32-byte raw DB key: generate once, keep in CompanionSecureStore
    CompanionSecureStore.kt  # AndroidKeyStore AES-256-GCM value store; fails closed, never Base64
  src/androidTest/java/com/companionintelligence/localhub/
    LocalHubServerTest.kt        # on-device HTTP + SQLCipher + migration coverage
    CompanionSecureStoreTest.kt  # on-device AndroidKeyStore coverage, incl. the fail-closed paths
CiCapacitorLocalHub.podspec  # name DERIVED from the package name by `cap sync`; see below
ios/
  Sources/LocalHubPlugin/
    LocalHubPlugin.swift        # @objc CAPPlugin/CAPBridgedPlugin, jsName "LocalHub"
    LocalHubServer.swift        # GCDWebServer wrapper: loopback bind + bearer auth + routes
    OutboxStore.swift           # SQLCipher C-API durable queue; hand-kept in sync with OutboxStore.kt
    CompanionSecureStore.swift  # Keychain (…AfterFirstUnlockThisDeviceOnly) + the raw DB key
```

The Android and iOS stores share no code -- the schema, status vocabulary, `MAX_ATTEMPTS`,
and capacity policy are duplicated by hand and must be changed together.

> **Build gotcha:** the apps declare this package with Yarn's `portal:` protocol, which
> materializes `node_modules/@ci/capacitor-local-hub` as a **symlink** into this directory
> -- that is why the generated iOS Podfile lines point straight at
> `../../../../packages/capacitor-local-hub` and CocoaPods compiles the working tree.
> Where Yarn ends up **copying** instead, Gradle builds the copy: editing a file here does
> not reach the build until `yarn install` is re-run inside `frontend/apps/android`, and
> Gradle will still report `BUILD SUCCESSFUL` against the stale copy, so it looks like it
> worked. If you are unsure which you have, re-run `yarn install` after every edit to this
> package.

Consumed by `frontend/apps/ios` and `frontend/apps/android` via `"@ci/capacitor-local-hub": "portal:../../packages/capacitor-local-hub"`,
picked up by `npx cap sync` on the Android side (`capacitor.settings.gradle` /
`capacitor.build.gradle`, generated from that dependency). On iOS, `cap sync` does not
manage CocoaPods dependencies the way it manages Android Gradle modules -- but it does
**regenerate the Podfile**, emitting a `:path =>` entry whose pod name it *derives* from
the package name: `@ci/capacitor-local-hub` -> **`CiCapacitorLocalHub`**. So the podspec
filename is not a free choice, and hand-edits to the Podfile do not survive the next
`cap sync ios`. This podspec was originally named `CapacitorLocalHub.podspec`, which is
why CocoaPods failed with "No podspec found for `CiCapacitorLocalHub`" and **iOS did not
build at all**; it is now `CiCapacitorLocalHub.podspec`. Do not rename it back.

## iOS native implementation status -- built and run, with gaps

> **Corrected 2026-08-13.** This section used to say the iOS side was written with "no Mac,
> no Xcode, and no Swift compiler available" and that none of it had been compiled,
> `pod install`-ed, or run. All three are now false. Worse, while they were true they were
> load-bearing: they made a **genuine build failure and a launch-path crash** look like the
> already-acknowledged state of things, so nobody went looking.

The iOS side (`CiCapacitorLocalHub.podspec`, `ios/Sources/LocalHubPlugin/*.swift`) was
originally written by close reading of the `@capacitor/ios@7.6.7` source vendored in
`frontend/apps/ios/node_modules/@capacitor/ios` and of GCDWebServer's public headers.
It has since been built and run on a real Mac. **Reading the source got the API spelling
right and the runtime behaviour wrong** -- everything below that was found by building was
invisible to code review:

- **It did not compile.** The podspec name mismatch described above; CocoaPods could not
  resolve the pod at all.
- **Then it crashed -- `SIGABRT` on the first `LocalHub.start()`.**
  `+[GCDWebServer initialize]` calls `GCDWebServerInitializeFunctions()`, whose first
  statement is `GWS_DCHECK([NSThread isMainThread])`, and under `DEBUG` that macro is a
  bare `abort()`. The first message this plugin ever sends GCDWebServer is the constructor
  inside `start()`, which runs on `stateQueue` -- so **every Debug build died on the first
  Local Hub call**. `LocalHubServer` now warms the class initializer on the main thread,
  once. Confirmed on an iOS 27 simulator.
- **The server suspended itself on backgrounding and came back on a different port.**
  GCDWebServer defaults `AutomaticallySuspendInBackground` to `YES`; see the comment on
  that option in `LocalHubServer.swift` for the full mechanism (a suspended server reports
  `isRunning` with port 0, publishes `http://127.0.0.1:0`, and its unchecked rebind can
  leave it permanently dead while still claiming to run). A/B measured with `lsof`:
  `53077` -> gone -> `53092` on the default, versus a stable `52693` with it false.
  ⚠️ Restoring the default brings back both that and a UIKit-off-main-thread read.

**Now verified:** `pod install` resolves, GCDWebServer builds cleanly under this Podfile's
`use_frameworks!`, the app builds from an empty DerivedData, launches, stays up, and the
outbox database is **created for real in the app container** -- `sqlite_sequence` present
in the live file (which is what proves `AUTOINCREMENT` is in effect) and `journal_mode=wal`.

**Still unverified on iOS:** the `/api/health` request/response cycle end to end against a
real caller, `stop()`/restart behaviour across a full app lifecycle, and reboot durability
(a launch is one process). Plus the SQLCipher file-level check immediately below, which is
the most important one.
- **The SQLCipher module import is the single riskiest line in the iOS half.**
  `OutboxStore.swift` says `import SQLCipher`, relying on CocoaPods building the
  `SQLCipher` pod as a framework module under this Podfile's `use_frameworks!` (its
  podspec has no `module_name`, so the module name is inferred from the pod name). If
  that inference is wrong the file will not compile -- which is the *safe* failure. The
  dangerous one is the opposite mistake: `import SQLite3` would bind to the OS's
  unencrypted SQLite, compile cleanly, run cleanly, and produce a **plaintext** database
  that looks encrypted from the outside. `s.library = 'sqlite3'` was removed from the
  podspec for the same reason (SQLCipher's own podspec defines `_SQLITE3_H_=1` on the
  consuming target specifically to keep the system header out). **The compile half now
  passes** -- the module resolved and `OutboxStore.swift` builds -- but that only rules out
  the *safe* failure. 🔴 **The file-level assertion has still not been run on iOS**:
  enqueue an item, then check the database file does **not** begin with `SQLite format 3`,
  the same assertion `LocalHubServerTest.kt` makes on Android. Observing that the outbox DB
  exists and has `sqlite_sequence` does not settle it -- a plaintext database would show
  exactly the same thing. Until someone runs it, "encrypted at rest on iOS" is a property
  of the source, not of the artifact.
- **The `PRAGMA key` / raw-key path** and `verifyKeyAccepted()`'s forced read of
  `sqlite_master` are written from SQLCipher's documented behaviour, not observed. So are
  the `.completeUntilFirstUserAuthentication` protection class and
  `isExcludedFromBackup` on the database file.
- **`CompanionSecureStore.swift` has now run, at least on its happy path.** The outbox
  database could not have been created without it minting and returning a key, so the
  generate -> store -> retrieve round trip works on a simulator. Still reasoned from
  Apple's documentation rather than observed: the `SecItemAdd` -> `errSecDuplicateItem` ->
  `SecItemUpdate` branch, the `kSecUseDataProtectionKeychain` attribute appearing in *both*
  the write attributes and the lookup query, and the re-assertion of
  `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` on update. The behaviour that matters
  most -- that a restored encrypted backup does **not** carry the credential onto new
  hardware -- can only be verified with two real devices and a real backup/restore cycle.
  (Note this is a *different* store from the one `KeychainHardening.swift` sweeps: that one
  fixes `cap_sec`, written by `capacitor-secure-storage-plugin`. This one is ours and
  writes the right protection class to begin with.)
- **App Transport Security**: no `Info.plist` changes were made *for the sidecar*. Reasoning: the
  plugin's `baseUrl` is always a literal IP address (`http://127.0.0.1:<port>`), and
  ATS's cleartext-HTTP restrictions apply only to connections to hostnames, not literal
  IP addresses -- so no ATS exception should be needed regardless of whether the
  caller is JS in the WKWebView or native code. This reasoning is grounded in Apple's
  documented ATS behavior, not in having tested it against this exact loopback
  server. If a real device build shows an ATS block, the fix is almost certainly a
  narrow addition to `frontend/apps/ios/ios/App/App/Info.plist`'s existing
  `NSAppTransportSecurity` block, not a blanket exception.
- **GCDWebServer API surface confidence**: high for the specific symbols used
  (verified against the library's actual header files, not general/possibly-stale
  training knowledge) -- but "verified against source" is not the same as "verified by
  compiling." `GCDWebServerOption_BindToLocalhost`'s exact default-off behavior and the
  Swift throwing-initializer conversion for `startWithOptions:error:` are both
  documented/inferable from the fetched headers, but were not observed running.
- **Constant-time token comparison**: added on the iOS side to match the Android
  implementation's `constantTimeEquals` (avoiding a timing side-channel on the bearer
  check); this is a straightforward byte-array XOR loop with no exotic API surface, so
  it carries the same "should be correct, unverified" caveat as the rest of the file
  rather than any GCDWebServer-specific uncertainty.

### iOS Always location tracking -- relaunch handling (2026-10-20, uncompiled)

Until this change iOS Always was `SignificantLocationMonitor` started by JavaScript and
emitting to JavaScript: swiping the app away ended it, nothing restarted it on the
background relaunches iOS performs for a location event or after a reboot, and a fix with
no WebView to receive it was lost. It now mirrors the Android design one file at a time:

- `LocationTrackingConfig.swift`, `LocationSamplingGate.swift`, `PositionRecordJson.swift`
  are the Kotlin files of the same names, by hand. `PositionRecordJsonTest.kt` and the web
  side's `deviceSourceLocation.test.ts` pin the record shape; the Swift builder has no test
  of its own yet (no Mac in the environment this was written in) and must be checked against
  that fixture at the first Xcode build.
- `LocationTracking.swift` is the tracker: armed state in `UserDefaults`
  (`TrackingStateStore`), `arm` / `disarm` from the plugin, `onFix` running the gate and
  enqueueing into the encrypted outbox through `OutboxStore.shared()` -- one connection for
  the whole process, which `LocalHubServer` now uses too -- and `handleAppLaunch`, which
  `AppDelegate.application(_:didFinishLaunchingWithOptions:)` calls on every launch. With
  Always armed it restarts the monitor before the method returns, which is what makes iOS
  deliver the fix that caused a background relaunch.
- `SignificantLocationMonitor` additionally keeps one `CLCircularRegion` of
  `minDistanceMeters` around the last queued fix, exit-only, re-centred on each accepted
  fix. A region exit is the relaunch trigger iOS is most reliable about after a reboot; the
  fix Core Location already holds is used when at most two minutes old.
- A lapsed Always grant (the periodic reminder, or Settings) means a relaunch can start
  nothing: the tracker posts one local notification, "Location recording paused", and the
  next app open re-arms through the web side's two-step prompt. The plugin's `load()` and
  `didBecomeActive` also call `resumeIfArmed()`, so an open repairs it even without the tap.

Not covered, by design of the platform: an app the person force-quit from the switcher is
not relaunched by iOS for location events until it is next opened.

**Verify on the Mac before trusting any of it:** build; turn Always on; swipe the app
away; drive ~1 km; open the app and check `GET /api/outbox` lists `positions` rows captured
while it was gone. Then reboot with Always on and repeat. Expect the geofence to need the
`location` background mode that `Info.plist` already declares, and expect the record
fixture test to be the first thing to add once `swiftc` is at hand.

### Outbox on iOS -- additional unverified surface

`ios/Sources/LocalHubPlugin/OutboxStore.swift` and the outbox routes in
`LocalHubServer.swift` were written the same way: by reading APIs, not by compiling. On top
of the caveats above, these specifically have never been exercised:

- **The whole SQLite3 C-API layer.** `import SQLite3`, `sqlite3_open_v2`,
  `sqlite3_prepare_v2`/`bind`/`step`/`finalize`, the `SQLITE_TRANSIENT` `unsafeBitCast`
  idiom, and `String(cString:)` on `sqlite3_column_text` are all standard and used widely
  in Swift, but not one line has been run here. The Android side's identical schema *has*
  been verified on-device, so the SQL itself is sound; the Swift binding around it is not.
- **`s.library = 'sqlite3'` in the podspec** was added defensively -- whether autolinking
  alone would have sufficed under this Podfile's settings is unconfirmed.
- **Handler registration order.** The router relies on GCDWebServer matching handlers
  LIFO (last registered wins), with `addDefaultHandler` catch-alls registered first so
  every unmatched path still answers with CORS headers and auth-before-dispatch. That
  ordering rule comes from GCDWebServer's documentation, not from observing it.
- **Swift argument labels.** `addHandler(forMethod:path:request:processBlock:)` /
  `addDefaultHandler(forMethod:request:processBlock:)` assume the ObjC importer's
  omit-needless-words rule turns `requestClass:` into `request:` (the headers carry no
  `NS_SWIFT_NAME`). If that assumption is wrong, every registration call needs the same
  one-word fix.
- **Multi-statement closure return types** are annotated explicitly throughout
  (`{ () -> T in }`) precisely because no compiler was available to catch an inference
  failure.
- **`Library/Application Support/<bundle id>/` as the database location** is reasoned from
  Apple's guidance (app-private, backed up, not exposed via file sharing the way
  `Documents/` can be) but has not been observed on a device or simulator.

Building and `pod install` have happened; **on-device** testing has not. Treat the Android
implementation as the reference behavior and the iOS one as a port that now compiles, runs,
and has had its first three real defects removed -- not as one whose behavior has been
checked against Android's. The gap that should worry you most is the SQLCipher file-level
assertion above: Android proves its outbox is ciphertext, and iOS does not yet.
