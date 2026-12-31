# Reviewed room visits

A person can bring two reviewed visits from Companion Scan into their own Memory. These are a separate publication from capture events. The new routes never fetch a model, photo, recording or link. They store approved labels, positions and opaque references. Saving a pair makes both visits available to the person's authorized history clients. Open a private review in the Scan editor to discuss them with a guide.

## Setup

Apply the normal API migrations, including `20261227190000_reviewed_spatial_visits.sql`. The gateway forwards `/api/v1/spatial` to `/v1/spatial`. Use the signed-in Memory website to import and withdraw visits. Cross-origin web clients need an explicit origin in `CORS_ALLOWED_ORIGINS`. Use HTTPS outside local development.

Every request needs a bearer credential. Supported credentials are a signed-in Memory session and a Portal token addressed to this Memory. A device history grant can read published visits. An addressed capture grant can publish, but cannot read visits or withdraw them. Only a full session can withdraw. Server API keys, service tokens and unaddressed grants cannot access these routes.

Keep the Portal clients distinct. Compass, Avatar and Atlas use the existing history grants. The Scan server's own `companion-unity-scan` token has a different intended recipient. Do not add it to Memory's accepted clients or reuse the Hub's installed app key. Transfer a reviewed pair to the signed-in Memory site, or use a separately registered Memory capture client with an addressed grant and the required Portal signature policy.

## Compare visits in Memory

If a room name ends with the exact suffix ` · upload times`, the displayed dates refer to uploads. They cannot establish the dates or order of the scans. When either visit carries this marker, Memory labels the pair **Record A** and **Record B**. Use **Ask about an object** for local evidence. The free-form question box stays hidden because its model cannot distinguish upload order from scan order.

Open **Places → Room visits from Scan** on the signed-in Memory website. Use **More visits** to include older records. Choose a room and two visits, then select **Compare visits**. The picker groups visits by place and room IDs and requires different timestamps. A comparison shows local capture times unless the dates are marked as uploads. It also shows source revisions, measured distances and which objects appear in only one record. Use **Refresh visits** after a change on another device.

On a Hub-protected website, the browser sends the Hub session cookie only to its own origin. Memory still requires the signed-in bearer and checks the selected account. Redirects and shared API keys are disabled for these requests.

After comparing, choose **Download both visits** to save `companion-visits.json`. Memory checks both records again and stops if access or evidence changed. This private file contains the two reviewed visits, including any saved GPS coordinates. It excludes credentials, photos, questions and calculated movement claims. Anyone with the file can read it. Withdrawing a visit cannot recall existing copies.

Check the room assignment and timestamps in Scan before the first import. Renaming a room is fine. Moving the same scan into another room, changing its timestamp or changing its calibration frame before assigning a room can conflict with the existing visit. A conflict leaves both saved visits unchanged. Refresh and export the latest revisions using the original room and times. Withdrawing a visit prevents future imports of that ID, even from a newer file. Deleting the original scan or a downloaded copy does not withdraw a visit in Memory.

For a private review, select **Open visit workspace** and **Open Scan editor**. To resume a conversation, first enable **Save conversations with my guides in Memory** and choose Oscar, June or Iris. Confirm the Memory origin in the editor and keep the Memory tab open. The editor receives a local comparison over a private message port. Without that opt-in it receives neither the saved conversation nor attached plans. Closing the review keeps saved data in Memory.

On older servers, **Open in Compass** and **Open in Atlas** open the corresponding Companion websites. The URL fragment contains the two opaque visit IDs. The receiving app needs independent access to the same Memory account. Anyone with the link can read those IDs, so keep it private. Following it does not grant access or publish the room.

Account archives omit reviewed visits and withdrawals. Importing an account archive leaves them unchanged, including when restoring an older archive. Use Scan's private pair files or the signed-in spatial API to transfer visits. Treat any previously downloaded archive as private. Account erasure removes both the reviewed data and the withdrawal records. Whole-appliance recovery snapshots back up the database and need the same protection as the server.

## Protocol

1. Call `GET /session`. Check `version: 1`, the required permission (`canRead` or `canWrite`) and `accountId`. Pin the chosen server and account before asking the person to approve a transfer. Send that ID as `X-Spatial-Account` on every subsequent call. A changed account or a denied operation returns 403.
2. `POST /visits` stores one visit. `POST /pair` takes `{schema:"companion.visits.v1", visits:[earlier, later]}` atomically. The visits must be distinct, in chronological order and in the same place and room. The response is a receipt with `visitId` and `revision` or a `visits` array with two such receipts in order. Verify both fields before acknowledging a save. A lost response can be retried with the identical body. A 409 means stale data, a conflicting payload, changed identity or withdrawal. Do not generate a new ID to retry it.
3. `GET /visits` returns the latest approved revision of each visible visit, newest first, with an optional `placeId`, `roomId`, `limit` (1 to 50, default 20) and `cursor`. Pass back `nextCursor` until it is null. `GET /visits/:visit` returns one visit. A missing or withdrawn visit returns 404.
4. `GET /compare?before=…&after=…` reads both from the same database snapshot and returns `before`, `after` and one change per object ID. See the contract below.
5. `DELETE /visits/:visit?revision=…` withdraws the exact revision. This clears the snapshot and observation time, keeping an account-scoped tombstone to reject late submissions. The same withdrawal can be retried. No change is made to Scan originals, capture events or separately exported copies. Account erasure covers the tombstone too. Discard cached visits and outstanding requests on sign-out or loss of access.

### Visit pickers

When `GET /session` returns both `canRead: true` and `canSummarize: true`, request `GET /visits?summary=1` for the picker. Each row contains only `visitId`, `revision`, `observedAt`, `placeId`, `placeName`, `roomId`, `roomName` and `objectCount` (0 to 200). The response envelope, ordering, filters and cursor work exactly as for full visits. Position, alignment and object records are omitted. Keep these summaries private too.

Older servers omit the capability. Continue using the original `GET /visits` on those servers. Omitting the query flag still requests full visits on every version. After selection use `GET /compare` for the full evidence and check both revisions against the selection. Refresh the picker if a revision changed.

### Shared guide conversation

Apply `20261229003800_spatial_dialogues.sql` before enabling dialogue. A signed-in owner sees `canDialogue: true` on `GET /session`. A history or capture permission cannot read, write or clear the conversation. The text belongs to the account and those two exact visit revisions. All three guides share the most recent 24 question and answer pairs. A second device signs in to the same Memory and opens its own approved review to resume.

1. After explicit consent, the Memory tab opens `POST /review` with `viewer: "oscar"`, `dialogue: true`, `before`, `after`, `beforeRevision` and `afterRevision`. All three guides use the existing `oscar` viewer value for these grants. The Memory workspace opens only `https://scan.ci.computer/editor` for these reviews. The URL includes only the Memory origin in the fragment and the optional `voiceReview=1` flag. The editor receives no visit IDs in the URL. Memory checks the exact popup, origin and single reply port before requesting a review. A standard review cannot acquire this permission through renewal. Keep the handle and bearer inside Memory.
2. Send the four pair fields and `grant` as JSON to `POST /dialogue/read`. All dialogue routes return the version and turns, oldest first, with optional floor plans. The initial version is zero. Closing or expiring the review ends access without deleting the stored conversation.
3. For `POST /dialogue/append`, also send the current `version` and one `turn`. Each turn includes a UUID `id`, `guide` (oscar, june or iris), `record` (a or b), a confirmed `objectId` or null, a `question` up to 500 characters and an `answer` up to 2,000. Only text and these fields are stored. The transcript is private user content and may contain errors. Never use a prior reply as proof of a change in the room.
4. To forget the conversation, call `POST /dialogue/clear` with the pair, handle and current `version`. Clearing keeps a version counter so a delayed send cannot restore old text. Retry a lost receipt with the same payload. On HTTP 409 reread and ask before retrying against a changed version. On HTTP 404 stop the review and fetch the current visits.

With separate approval, `POST /dialogue/plans` attaches a pair of floor plans. Send the same pair fields, grant and current version, plus `plans` containing two plans in visit order. Each plan contains one to twelve `outlines` of 3–128 two-dimensional vertices each, up to 256 `walls` and up to 128 `openings`. Each wall or opening has four numbers for its start and end. All coordinates are local metres in the range −500 to 500. A plan is independent by default. Only after the owner verifies the same origin, horizontal axes and metre scale as the corresponding visit may Scan include the visit’s 32-hex `frameId` on that plan. Memory rejects mismatches and unaligned visits carrying a plan frame. An aligned visit alone cannot establish that the plan matches it. The server verifies identity and alignment flags. It cannot inspect the physical calibration. Plans cannot establish movement or a geographic position. They contain no textures, photos or source links.

Replacing a plan requires a current dialogue version. The visit transaction refuses a changed record with a dependent plan placement, including one saved after the editor checked. A saved design also blocks replacement. A room with an independent mesh remains separate. Explicit removal of both plans invalidates derived placements.

All dialogue responses include `plans` only when attached. A new turn or a clear leaves the plans intact. Use `plans: null` on the plans route to remove both without losing the conversation. Withdrawing or revising either visit removes both the conversation and the plans atomically. Account erasure removes them too. Account archives omit this table, and importing an archive cannot restore or replace its contents. Whole-appliance backups may still contain earlier data. See the dialogue cases in `SpatialVisit.integration.spec.ts`, `AccountPurgeService.integration.spec.ts` and `UserDataPortabilityService.integration.spec.ts`.

### Save a What if layout and compare it in Compass

Apply the spatial dialogue and private spatial design migrations, including `20261231163100_private_spatial_designs.sql`. Each attached plan has a private generation ID and an independent edit version. Saved layouts use the existing JSON columns. Visits, published Things and geographic positions keep their observed values.

1. In the visit workspace, enable conversations and **Save What if layouts in Memory**. Open the Scan editor and attach the pair of plans. Confirm each shared coordinate frame only after checking the actual calibration. Open a fresh review after attaching plans, then save a layout in What if. The selected alternative on each visit is the one Compass can preview. Enable the additional room permission only if you want Scan to save private floor registration marks.
2. Return to the workspace and end the Scan review. Select **Visit A** or **Visit B**. Check **Show this visit’s What if layout in Compass** and open Compass. Keep Memory open. The selected layout needs a plan with the same verified frame as the visit. Independent plans remain usable for separate layout drafts in Scan. They cannot link observations or appear as an overlay in Compass.
3. Toggle **Observed** and **Proposed** in Compass. Compass receives the selected local plan, door settings and proposed furniture. Private notes, alternative layouts, floor registration, edit history, grant handles and credentials stay in Memory. A visit or selection change requires fresh permission.

For writes, the owner’s Scan session requests `dialogue: true` and `design: true` together. `POST /dialogue/design-read` and `POST /dialogue/design-save` use the same pair fields and handle as the dialogue routes plus `record` (`a` or `b`). A save includes the read scope and version. The database stores at most three layouts with 24 items and 12 door settings each. An optional `observedId` must resolve to a confirmed positioned object from this visit. A door refers to an opening index in this generation’s plan, with a minimum opening length of 0.1 m. A saved proposal must be cleared before the corresponding plan can be replaced. A plan change invalidates the old design review. Attempts to attach a missing observation or degenerate opening fail before any write. Changes to registration require room and design permissions on the same session.

A separate owner review can request `viewer: "compass"` and `preview: "a"` or `"b"`. It may only read the projection. Memory binds lease renewal to the exact visits, plan generation, selected layout and saved version. A change or withdrawal prevents renewal. The viewer clears the comparison on closure, account change, expiry or loss of visibility. Each grant remains scoped to its original viewer.

[Design validation tests](../../backend/apps/api/src/domains/memory/__tests__/spatialDesign.test.ts), [review lease tests](../../backend/apps/api/src/domains/memory/__tests__/spatialReview.test.ts), [database integration tests](../../backend/apps/api/src/integration-tests/SpatialVisit.integration.spec.ts) and [handoff consent tests](../../frontend/apps/web/src/pages/PlacesPage/visitHandoff.test.ts) cover the contract.

### Model questions

Treat `GET /session` as an extensible response. Only an owner session has `canAsk: true`. This flag describes permission. Memory checks model availability separately. Capture and history grants remain unchanged. If the field is absent or false, keep local evidence, comparison and private download available to the signed-in owner without offering a model question.

For v1, the exact, case-sensitive suffix ` · upload times` on either stored `roomName` rules out model questions. A matching place name, singular spelling or text inside a name is insufficient. The rule applies to mixed pairs as well as two uploads. The server checks both records after ownership and revision checks and before resolving the model.

An authorized `POST /ask` includes `before`, `after`, `beforeRevision`, `afterRevision` and `question`. As on the other spatial routes, send the account from the selected session in `X-Spatial-Account`. An upload-marked pair returns HTTP 400. A missing, withdrawn or stale selection returns HTTP 404. A capture or history grant returns HTTP 403. The separate event-based room replay API is unchanged.

## Data and interpretation

The API validates an exact allowlist in `backend/apps/api/src/domains/memory/spatialVisit.ts`. A visit includes opaque lowercase 32-hex `visitId`, `placeId`, `roomId` and nullable `frameId`, plus place and room names, a UTC `observedAt` ending in Z with up to three fractional digits, positive 32-bit source `revision`, `aligned`, and at most 200 objects. Each includes a unique `objectId`, label, identity confirmation flag `confirmed`, nullable XYZ `positionM`, nullable error radius `accuracyM`, nullable `evidenceId` and optional positioning in a nullable `earth` block with `lat`, `lng`, `accuracyM` and `approximate`. Missing measurements are explicit nulls. An Earth position with unknown accuracy must be approximate.

A visit keeps its timestamp, room and place as edits arrive. Higher source revisions supersede earlier ones. For comparisons both visits must use the same verified frame and both sightings must have confirmed identity, metric position and accuracy. Otherwise `unverified` has no distance. Separation of at least 0.15 m exceeding the sum of the two error radii is `moved`. Smaller separations are `within_error`. A single sighting is `only_before` or `only_after`, never inferred removal or arrival. Distances describe recorded endpoints. These checks cannot verify a user's physical calibration.

## Tests

With an isolated migrated PostgreSQL test database, run `CI_REQUIRE_DB=1 yarn workspace @ci/be-api test --runInBand SpatialVisit`. The HTTP tests exercise the Nest guard, controller and repository using synthetic JWT users, simulated Portal principals and real PostgreSQL writes.
