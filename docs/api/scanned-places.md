# Scanned Places

Memory is the canonical store for published Places, revision order, answers and access. Scan owns the original captures, GLBs, and uncommitted edits. Publishing is an explicit operation by a Scan owner. Memory never needs to call a Scan host to answer a question. A second owner-level user of Scan can publish to the same configured Hub account, so configure that account deliberately.

## Connect

1. Migrate the Memory database through `20261215061000_scan_spaces.sql` using the normal migration runner. Run the matching Memory backend and web app behind the normal gateway.
2. Use the existing Hub integration in Scan. Set `CI_SERVER_URL` to the Memory API base including `/api` and `CI_SERVER_TOKEN` to the owner's capture key with write capability. Keep the key server-side. Use a trusted internal network for the Hub or HTTPS for a remote connection. Publication refuses redirects.
3. Open a Place in Scan's spatial editor. Confirm the objects. Choose **Spatial authoring → Publish to Memory**. Publication sends the reviewed set and any retained Quest frame detections. It excludes photos, overlays, unreviewed positions, stale objects and temporary scene identities. A repeat of an identical payload returns the same revision.
4. Open **Scanned Places** in Memory. The Scan shell resolves Memory through the existing CI-Portal app directory for the selected appliance. A browser can also go to `/spaces` using its own Memory session. No access token is passed through the link.
5. Choose the question and an optional exact label. Owners can compare the latest published set with any earlier revision. A missing item describes what was reviewed. It cannot prove that an object left a room. A position change above 5 cm is only an estimate and requires comparable frames.

## Grant access

- People exchange the account ID under **My Memory account ID** and sign in on the same Memory server. A recipient can ask about the latest revision. Counts include a page of matching object IDs and one source observation per object. The totals apply to the full result, even when there are more pages. Only the owner can grant, revoke, compare revisions or remove the Place. IDs are Memory user UUIDs resolved by the authenticated session. No email or Portal subject is accepted as an identity override.
- For another server, first exchange a signed invitation in Memory. Choose **Linked Memory** and the intended recipient under Share. They use **View linked Memories → Check shared Places** on their own server. Both instances must have Ask enabled. An active link made with a current invite code (a `ck1:` key set) is required. A link from before key sets must be made again. A link alone grants no access.
- Create a named MCP key per client and Place. Select **Facts** by default, or **Spatial** when the client needs coordinates and frame references. Use **Client setup** for Hermes, OpenClaw, OpenCode v2 or Claude Code. Use Streamable HTTP at `/api/spaces/mcp` with an Authorization Bearer header. Keep keys out of URLs, command history and shared configuration. The available tools are `list_places`, `find_object`, `list_objects`, `count_objects` and `search_sightings`. The MCP client supplies the conversational model.
- Choose **Compass** to issue a dedicated spatial key. In Compass open **Categories → Imported → Connect Companion Scan → Companion Memory**. Confirm the trusted origin and paste that key. Browser deployments must list the precise Compass origin in Memory's existing `CORS_ALLOWED_ORIGINS`. The gateway must allow preflight, the Authorization header and direct API responses without an interactive redirect.
- For a mapped result in your own Place, **Show in Compass** opens the Companion Compass web app. The fragment identifies one object in one revision by digest. It includes no coordinates or credentials. In Compass open Categories and connect the Place with its separate Compass key. After a republish, ask again to get a current link.
- All grants include future published revisions. Expiry is 1–90 days. Only the digest of a machine key is stored. Revocation takes effect on the next read. Visible Compass sessions refresh every minute. A client may already have copied its results. Deleting a published Place removes its revisions and grants, independently of the files on Scan. Deleting or moving source data in Scan alone does not erase earlier Memory revisions. Republish to change the current set, or delete it in Memory for complete removal from these tables. Scan will refuse to silently recreate a deleted publication.

## API through the gateway

| Method and route | Authority | Result |
| --- | --- | --- |
| POST `/api/spaces/publish` | Capture write key or authorized account | Source key, expected revision and strict snapshot produce a receipt. Conflicting updates return 409. |
| GET `/api/spaces` | Interactive Memory or eligible Portal session | Own and shared Places plus own recipient ID |
| POST `/api/spaces/:id/ask` | Owner or current recipient | Modes list, find, count, sightings or changes. Pass revision on paginated reads. |
| POST `/api/spaces/:id/compare` | Owner | Specify mode changes, current revision and earlier since number. Returns review counts, date and paged differences. |
| GET `/api/spaces/peers` | Signed-in account | Active signed Memory links for this account |
| POST `/api/spaces/peers/query` | Signed-in account | Select peerId and request a catalog or an answer at a specified revision. |
| POST `/api/spaces/:id/share` | Owner | Purpose person, compass, agent or peer. For a peer specify peerId. Specify label, scope, days and recipientId for a person. |
| GET `/api/spaces/:id/grants` | Owner | Active and past grants, expiry, revocation and latest read time |
| DELETE `/api/spaces/:id/grants/:grant` | Owner | Revoke one grant |
| DELETE `/api/spaces/:id/:revision` | Owner | Remove at the expected revision |
| GET `/api/spaces/compass` | Compass key | GeoJSON with stable Thing IDs and available position accuracy |
| POST `/api/spaces/mcp` | Agent key | Stateless read-only MCP for exactly one Place |

Cross-server queries use the existing peer directory, per-person signing key, outbound URL policy and signed `POST /agent/v1/scanned-places` endpoint. The receiving Memory checks the exact signed bytes, replay protection, active link and current Place grant. A changed key, revoked link or expired grant stops access. Linked accounts cannot query history, issue keys or re-share a Place. Answers are fetched on demand. Existing interpersonal Asks, Scan viewer links and the original Scan MCP service have separate permissions. Revoke any older links explicitly when migrating.

## Checks

The root CI job runs `scripts/scanned-places/check.sh`. You can run it from a Memory checkout with Node 22.15+ and npm. It installs test dependencies in a temporary folder and applies the migration to a disposable PGlite database. It exercises three accounts, scope restrictions, deletion, expiry, stale writes, and the HTTP MCP client. To test Scan too, set `SCAN_SOURCE` to the absolute Scan checkout and `SCAN_FIXTURES` to the absolute output folder from `node scripts/test-simulation.mjs --server --out <folder>` in Scan. Each environment must contain scan.glb and metadata.json. No production credentials are needed. Run the Memory controller suite through the standard backend Jest command for the Portal guard tests.

Before deployment, test the gateway and both allowed and denied sessions with real accounts on a private candidate. Exercise cross-origin Compass refresh and revocation, model inference under load, and a measured physical walk. Synthetic HDRI depth cannot certify positioning accuracy on real hardware.

### PostgreSQL restore rehearsal

Run `PGUSER=local_test_owner SPACES_TEST_SOCKET=/path/to/private/socket bash scripts/scanned-places/check.sh` with a local test server. The role needs permission to create a database. The script creates a random scratch database, installs minimal identity and link fixtures and runs the production migration. It compares a consistent logical snapshot of all three Place tables before and after rollback, reapplication and restore. It checks recipient and stranger access before dropping the scratch database. Set `SCAN_SOURCE` and `SCAN_FIXTURES` as in the cross-project check for all 15 environments. With no socket the default test uses PGlite.

For an actual rollout take and verify a full Memory backup first. The scratch test assumes that the original user and signed peer records still exist. Restore those relationships and the key material through the normal appliance recovery procedure. Check revoked access again before reconnecting clients. A snapshot predating revocation can contain a grant that should now be withdrawn.
