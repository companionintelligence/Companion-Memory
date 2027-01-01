# Continue a private activity

A signed-in Memory user can keep a Plan task such as “Return the library book”, optionally link one reviewed sighting and open that observation in a trusted viewer. Packed and Done are separate actions. Switching viewers does not complete a task.

## Deployment

Build the API and web client from the same revision. Apply the database migrations with the regular Memory migrator, including `20270101210000_spatial_activities.sql`. The API listens at `/v1/spatial`. The Memory gateway exposes it at `/api/v1/spatial`. Open the **Continue** screen on Memory itself.

- Keep `planning.enabled` on for activities. The API reads the existing `ENABLE_PLANNING` setting. If this capability is absent, use the usual reviewed-visit workflow.
- Set `CI_ACTIVITY_SCAN_ORIGIN`, `CI_ACTIVITY_AVATAR_ORIGIN` and `CI_ACTIVITY_COMPASS_ORIGIN` in the **API process** for the viewers you trust. Use exactly the corresponding origin of a verified installation, such as `https://compass.example.org`. Do not supply a path, credentials, query or fragment. Plain HTTP is accepted only for loopback development. Leave an origin unset to disable that handoff. Restart the API after changes.
- Verify each viewer independently before enabling it. An advertised marker indicates protocol compatibility only. It grants no authority. The gateway serves the static `/companion-activities.json` marker without credentials. A Hub authentication layer may still prevent reading it. Keep that layer in place.
- The Memory tab authenticates requests and checks the selected account. Viewer windows receive a temporary, reduced projection via a message port. Keep the Memory tab open. Do not put grants in URLs or let a viewer choose a server. On another device, sign into the same Memory again and read the task afresh.
- A rollback of this migration drops the private references, receipts, single-item observations, demo activities and grants. Normal Plan tasks and their device reminders can remain. Preserve a protected backup before any rollback. Fresh code and the migration must be rolled out together.

## HTTP contract

Start with `GET /api/v1/spatial/session` using the user's bearer token. Require `canActivities: true`. If configured, `avatarOrigin`, `compassOrigin` and `scanOrigin` appear in that reply. On every subsequent request send the same bearer and the returned `accountId` as `X-Spatial-Account`. Require a full interactive session. Neither a Portal history/capture grant, a shared Hub key nor a general API key can use these endpoints. A recipient signs into their **own** account on the same Memory.

All routes below are relative to `/api/v1/spatial/activities`. Use JSON for POST bodies. Responses are private and uncached. Treat a 400 as invalid input, 401/403 as a session or permission change, 404 as unavailable and 409 as a conflict requiring refresh. Never issue a replacement ID automatically after a failed write.

| Request                             | Meaning                                                                                                                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                             | Returns `{items}` with the caller's activities and current task-only shares. Resolve linked evidence again for every read. Only owners see `taskId`, which is null for a demo.                                                              |
| `GET /task-ids`                     | Returns `{taskIds}` with the owner's active or completed Plan task UUIDs only. This lets Plan offer a shortcut without loading any observations.                                                                                            |
| `POST /sources`                     | Save one reviewed local observation. Send the inner `visit` from the Scan `companion.activity.v1` file. Return `{visitId,revision}`. An identical retry is safe.                                                                            |
| `GET /sources`                      | Lists the owner's current one-item publications, including any left by an interrupted save. This list omits local coordinates.                                                                                                              |
| `DELETE /sources/:visit?revision=N` | Withdraw the exact revision. A tombstone prevents replay. An existing general-purpose visit instead uses the standard [reviewed visits API](../architecture/reviewed-spatial-visits.md).                                                    |
| `POST /preview`                     | Send a source reference. Returns only `{observation}` without creating a task.                                                                                                                                                              |
| `POST /`                            | Create a task with a fresh UUID in `id`, `title` (1–200 characters), `project` (1–120 characters or null), `dueAt` (UTC timestamp or null), `repeatDays` (1–365 or null) and `source` (reference or null). Retry with the same ID and body. |
| `POST /:id/action`                  | Send the current positive integer `version` and one action below. All mutations are owner-only. Replaying the last successful operation with its original version returns the current result. A competing write gets 409.                   |

A source reference is `{visitId,revision,objectId}`, with two opaque 32-character lowercase hexadecimal identifiers and a positive integer revision. Choose one confirmed object. An ambiguous match across publication types fails. Updating or withdrawing evidence changes its linked task to `sourceState: "stale"` and drops the observation on the next read. Unlinking makes it `"unlinked"`. Neither action deletes the task.

The single-item publication uses the existing reviewed-visit fields plus a required `simulated` marker. It contains one confirmed object. Both `earth` and `evidenceId` must be null. Send either an aligned local frame, point in metres and error radius, or no frame, point or accuracy. Mark a known demo `true`, personal data `false`, and unknown provenance `null`. The server checks the declared type. It cannot attest physical capture. The marked form is also accepted at `POST /api/v1/spatial/visits` for a full session. The original unmarked form still publishes a general history visit. Single-item records stay separate from that history, Scanned Places and Scan originals.

An observation contains only `label`, `roomName`, `observedAt`, `basis` (capture or upload), `revision`, `simulated`, `aligned`, `positionM` and `accuracyM`. Treat an upload time as a receipt about a file, never proof of when an object was present. A local point cannot route to an Earth location. Use no location or camera permissions to read these results.

## Actions and scheduling

- **packed** marks this occurrence packed. Only **done** completes it. If the caller approved a repeat, completing it here creates one future task at the next UTC interval. Missed intervals are skipped. A repeat carries the title and project, with no source or household permission. Closing a task from Plan ends its activity schedule.
- **snooze** takes a future `dueAt`. **stop** clears the date and repetition. A chosen date creates a Plan device reminder. The first due activity can be shown on opening Continue. There is no server push. Native scheduling in Plan requires a further action. A local notification previously scheduled on an offline device may remain until that client reconciles it.
- **share** takes `recipientId`, a different active Memory user UUID, plus `expiresAt`, a UTC instant within 30 days. The recipient can read the task title, date and status, including updates, with ordinary interface fields such as ID, version and expiry. Project, source, repeat and other recipients are withheld. **revoke** takes `recipientId`. Expiry, revocation or an owner account deletion ends subsequent reads. Renaming or archiving a Plan task also ends its grants. A copy already seen cannot be recalled.
- **relink** takes a newly approved `source` reference for an open or packed task. The new observation must belong to the same account and have the same provenance. This replaces the link without withdrawing the earlier publication.
- **unlink** detaches the reference. **delete** removes the task and its grants, returning `{id,deleted:true}`. Handle child tasks and active calendar blocks in Plan first. Withdraw a saved observation separately.
- Demos stay outside Plan. They can be packed and completed manually. Unknown-source tasks may be saved to Plan. Neither kind accepts a schedule or share, even after unlinking. A standalone, owner-written task needs no source.

## Retention and verification

Choose task wording suitable for ordinary Plan. Task titles and dates can appear in search, chat context, exports, reminders and authorized Plan clients. The activity service keeps project labels, sharing decisions and sighting references in separate private tables. It does not place them in Plan text or metadata. Account archives exclude these tables and cannot restore shares. Replacing Plan tasks by importing an archive can remove their activity links and permissions. Deleting the task retains an opaque idempotency receipt. Account erasure removes the receipt too. Appliance backups can retain older copies.

Run these from the repository root with Docker available. The project’s test runner creates a disposable PostgreSQL instance, applies every migration and removes the container at the end.

```sh
corepack yarn workspace @ci/be-api check:migrations
corepack yarn workspace @ci/be-api build
corepack yarn node --import tsx scripts/xtask/index.ts test-db --no-retry -- \
  --runInBand SpatialVisit SpatialActivity PrivateDialogueErrors taskL0Classifier userDataTables
sh infrastructure/gateway/test.sh
```

The HTTP suite uses synthetic accounts, real JWT validation and simulated Portal principals. It exercises concurrent retries, withdrawal, revocation and independent accounts. It does not verify a deployed Portal, native notifications, hardware alignment or a household's actual permissions.
