# Lantern Quay save access

Apply `20261228195354_add_lantern_quay.sql` through the normal Memory migration process. Serve the matching API and web builds together on the visitor’s HTTPS Memory origin. Keep the standard gateway mapping from `/api/` to the API root. The Homes release follows this update.

The browser opens `/lantern-quay` for sign-in and explicit approval. The consent page checks the requesting window and origin. Keep the popup and opener connected. An isolated window cannot complete approval. No authentication material belongs in the URL. The public village origin is fixed to `https://homes.ci.computer`.

| Request | Authority | Result |
| --- | --- | --- |
| POST `/api/lantern-quay/approve` | Memory bearer and matching live session cookie, with the displayed account in `X-Spatial-Account` | A random per-tab grant, limited to the issuing session and at most eight hours |
| POST `/api/authenticate/lantern-quay/sync` | Homes origin and `Authorization: Quay <grant>`, without cookies | Load, save, erase or disconnect for the issuing account |
| POST `/api/lantern-quay/revoke` | Game grant | Revoke an interrupted handoff |

The server derives ownership from the issuing session. Only the grant digest is stored in the database. A game save is private application state and is separate from searchable personal memories. The Homes tab can keep the temporary grant in session storage. Account saves include recent conversations, notes, relationship levels, choices and a bookmark. They exclude general Memory records, AI consent and device settings.

Saves and erasures require the last acknowledged revision. A conflict returns HTTP 409. Erasing advances the revision and clears the checkpoint so a stale device cannot resurrect the old contents. Disconnecting revokes one grant while leaving the save available to other approved devices. A rollback of the database migration drops the saves, so roll back the clients first and retain the tables if a client release needs to be reverted.

## Verification

- [Database and HTTP tests](../backend/apps/api/src/integration-tests/LanternQuay.integration.spec.ts) cover authorization, origin checks, account separation, grant expiry, concurrent saves and versioned erasure. Run against a disposable test database with `make test-db ARGS=src/integration-tests/LanternQuay.integration.spec.ts`.
- [Consent page tests](../frontend/apps/web/src/pages/LanternQuayPage.test.tsx) cover approval, cancellation, popup identity, account switches and interrupted handoffs. [Routing tests](../frontend/apps/web/src/App.test.tsx) cover the protected route.
- In CI-Virtual-Home, `webgpu/test/quayCheckpoint.test.ts` and `webgpu/test/quayMemorySync.test.ts` verify the client save format, privacy boundaries, guest separation and recovery path.
