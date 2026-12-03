import { SetMetadata } from '@nestjs/common';

/**
 * Metadata key under which required API-key scopes are stored for a route.
 */
export const REQUIRE_SCOPES_KEY = 'require_scopes';

/**
 * Canonical names of the API-key scopes. Defined once so the connect flow that
 * MINTS scoped keys (see ConnectService's `scopesForApp`) and the routes that
 * REQUIRE them via {@link RequireScopes} reference the same values and can never
 * silently drift.
 *
 * - `memory` — the `/memory/*` endpoints (all agent apps).
 * - `intents` — the agent intent catalog (`/api/intents`), used by CI-OpenClaw.
 * - `mcp` — the Model Context Protocol endpoint (`/mcp`), used by CI-Hermes.
 * - `capture` — the observation write plane: `/v1/*` bulk ingest,
 *   `POST /v1/ingest/finish`, `POST /files/upload`, and the agent's own device
 *   record (`POST /devices`, `GET /devices`, `PATCH /devices/:id/last-seen`).
 *   It is also what a capture client's Portal token gets, and another client's
 *   unaddressed token from a Portal that addresses tokens (one addressed to a
 *   different appliance, or a `ci-server` one addressed to none, is refused
 *   outright). For capture agents (Companion Capture / CI-Applet,
 *   CI-Browser-Extension, Companion Scan) that stream observations in and read
 *   nothing back.
 *   Deliberately does NOT open GraphQL, `/memory/*` or `/maintenance`: a
 *   screenshot daemon should be able to write what it saw and nothing else.
 *   Before this existed the only key such an agent could use was an
 *   empty-scope (full-authority) one, which is how a capture agent ended up
 *   holding the chat-agent tier and 403ing on every upload.
 * - `agent-jobs`: `/v1/agent/jobs`, the plane that dispatches a task to the
 *   agent harness and that the harness reports back on. Its own scope because
 *   a job's `ask` is run by the harness with the harness's key (intents, MCP,
 *   `full`): under `memory` it reached every memory-only app (a voice speaker,
 *   a glasses bridge), each of which could then have the chat agent act for it
 *   and read the result back. Granted to the chat-agent tier only.
 * - `history`: read-only GraphQL for an app that shows the person's history on a headset or a
 *   phone (Companion Compass, Scan, Avatar and Compass Native): days with activity, events with a
 *   location, places, the location trail, and their photos. A device app's Portal token addressed
 *   to this appliance gets it, at `read` (`PortalTokenService.authorityFor`,
 *   `auth.portal.deviceReadClients`). The
 *   resolvers that grant it say so with `@RequireScopes(HISTORY_SCOPE)`, and because GraphQL guards
 *   run only on root fields, `historyScope.ts` also holds every field such a request selects, at
 *   any depth, to a fixed list (no messages, people, tags, contents or metadata). It is not a scope
 *   an api key can be minted with.
 */
export const MEMORY_SCOPE = 'memory';
export const INTENTS_SCOPE = 'intents';
export const MCP_SCOPE = 'mcp';
export const CAPTURE_SCOPE = 'capture';
export const AGENT_JOBS_SCOPE = 'agent-jobs';
export const HISTORY_SCOPE = 'history';

/**
 * Declares the API-key scopes a route grants to scope-limited keys.
 *
 * Enforced deny-by-default by `enforceApiKeyScopes`, which runs inside the
 * api-key auth guards ({@link ApiKeyGuard} / {@link JwtOrApiKeyAuthGuard}) once
 * the strategy has populated `req.apiKeyScopes`. Semantics (least-privilege
 * with back-compat):
 *
 * - Callers authenticated by a session or JWT are unaffected — they carry full
 *   user authority. So is a Portal bearer addressed to this appliance, and an
 *   unaddressed one from a Portal that predates addressing. A capture client's
 *   bearer, or another client's unaddressed one from a Portal that addresses
 *   tokens, is confined like a `capture` key, and a service token like a key with
 *   the scopes its `scope` claim names (see `PortalTokenService.authorityFor`).
 * - An api-key with an **empty** `scopes` array is grandfathered as full-access
 *   (legacy keys, and connect keys minted for broad-access apps, keep working).
 * - An api-key with a **non-empty** `scopes` array is confined: it may reach a
 *   route ONLY if the route declares `@RequireScopes` and the key carries every
 *   scope listed, otherwise the request is rejected with 403. A scoped key on a
 *   route with no `@RequireScopes` is denied.
 *
 * @param scopes - one or more scope identifiers the route grants (e.g. `'memory'`)
 *
 * @example
 * ```typescript
 * @UseGuards(ApiKeyGuard)
 * @RequireScopes('memory')
 * @Post('write')
 * async write() { ... }
 * ```
 */
export const RequireScopes = (...scopes: string[]) => SetMetadata(REQUIRE_SCOPES_KEY, scopes);
