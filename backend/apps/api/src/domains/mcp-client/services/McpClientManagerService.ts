import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { LoggerService } from '@ci/common/logging';
import { ToolRegistry } from '@ci/domains/tools';

import { McpServerConfigEntity } from '../entities/McpServerConfigEntity';
import { decryptedDraftFromEntity } from '../mapping';
import type {
  McpApprovedTool,
  McpAuthConfig,
  McpDiscoveredTool,
  McpProbeResult,
  McpSecretEntry,
  McpServerConfigDraft,
} from '../types';

import { CatalogArgumentsError, resolveCatalogArgs } from './mcpArgPlaceholders';
import { McpSecretCodec } from './McpSecretCodec';
import { grandfatherApprovals, pinApprovedDescriptions } from './mcpToolDigest';

interface LiveConnection {
  client: Client;
  transport: Transport;
}

const MCP_PROVIDER_NAME = 'mcp';

/** Recorded on a stdio config the boot sweep refused to start, so Settings can say why. */
export const STDIO_NEEDS_ADMIN_OWNER =
  'Not started: a local command server runs only for an administrator account';

/**
 * Owns every live connection to a user-configured external MCP server: spawning/opening the
 * transport, running `tools/list`, routing `tools/call`, and keeping `ci.mcp_server_configs` in
 * sync with what actually happened (status/last_connected_at/last_error), so the settings list
 * view never has to live-probe a server just to render a status badge.
 *
 * Deliberately does NOT implement `OnModuleInit` itself — see
 * {@link McpToolsRegistrationService} for why the boot sweep has to run from there instead.
 */
@Injectable()
export class McpClientManagerService implements OnModuleDestroy {
  /** 2s → 4s → 8s → … capped at 60s. */
  private static readonly INITIAL_BACKOFF_MS = 2000;

  private static readonly MAX_BACKOFF_MS = 60000;

  /** A remote server that never answers `initialize` is given up on after this long. */
  private static readonly REMOTE_CONNECT_TIMEOUT_MS = 8000;

  /**
   * A local server's start can include installing its package: `npx -y` downloads it the first
   * time, and again after an update replaced the container or an edit changed the version. A GitHub
   * server took 17 s to install with its downloads already cached. Cutting the install short leaves
   * a half-written package in the npx cache, and every later start of that server fails with
   * "Could not read package.json" until the folder is removed. Boot does not wait on this: the boot
   * sweep stops waiting after {@link BOOT_SWEEP_TIMEOUT_MS} and the starts carry on.
   */
  private static readonly LOCAL_START_TIMEOUT_MS = 120_000;

  /** Overall budget for the boot-time sweep across every enabled config, of every user. */
  private static readonly BOOT_SWEEP_TIMEOUT_MS = 15000;

  private readonly connections = new Map<string, LiveConnection>();

  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly backoffAttempts = new Map<string, number>();

  /**
   * Bumped by every {@link connect} and {@link disconnect} of a config. A connect that finds it
   * moved on while it was starting the server is no longer wanted (the server was deleted,
   * disabled or reconnected meanwhile), so it closes what it opened instead of keeping it.
   */
  private readonly connectGenerations = new Map<string, number>();

  constructor(
    @InjectRepository(McpServerConfigEntity)
    private readonly repo: Repository<McpServerConfigEntity>,
    private readonly secretCodec: McpSecretCodec,
    private readonly toolRegistry: ToolRegistry,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(McpClientManagerService.name);
  }

  async onModuleDestroy(): Promise<void> {
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }

    this.reconnectTimers.clear();

    // A connect still starting has nothing in the pool for the loop below to close. Moving its
    // generation on makes it close what it opens and leave the retry timers alone.
    for (const configId of Array.from(this.connectGenerations.keys())) {
      this.nextGeneration(configId);
    }

    await Promise.allSettled(
      Array.from(this.connections.keys()).map((configId) => this.disconnect(configId)),
    );
  }

  /**
   * Bounded initial connect sweep over every enabled config, for every user. Called explicitly by
   * {@link McpToolsRegistrationService} AFTER the MCP tool provider is registered, so every
   * `connect()` this kicks off can safely call `ToolRegistry.refreshProvider('mcp')`.
   *
   * Bounded to ~15s total: a config that is still connecting when the budget runs out keeps
   * connecting in the background (Promise.allSettled never cancels the underlying attempts) and
   * will report in via its own status update + registry refresh whenever it finishes.
   */
  async connectAllEnabled(): Promise<void> {
    const configs = await this.repo.find({ where: { enabled: true } });

    const sweep = Promise.allSettled(configs.map((config) => this.connect(config.id))).then(() => undefined);

    try {
      await this.withTimeout(sweep, McpClientManagerService.BOOT_SWEEP_TIMEOUT_MS, 'MCP boot connect sweep');
    } catch (error) {
      this.logger.warn(
        'MCP boot connect sweep exceeded its time budget; remaining connects continue in background',
        {
          error: (error as Error)?.message,
          configCount: configs.length,
        },
      );
    }
  }

  /**
   * Connect (or reconnect) one server config: spawn/open the transport, run `tools/list`, persist
   * the result, and refresh the `mcp` tool provider so chat sees the new tool set. Failures are
   * caught and turned into a scheduled reconnect rather than thrown — every caller (the boot sweep,
   * a reconnect timer, `onConfigChanged`) treats a connect attempt as fire-and-forget.
   */
  async connect(configId: string): Promise<void> {
    // Taken before the first await, so a delete that lands while this reads the row still counts.
    const generation = this.nextGeneration(configId);
    let config: McpServerConfigEntity | null;

    try {
      config = await this.repo.findOne({ where: { id: configId } });
    } catch (error) {
      // Retried like the owner lookup below, for the same reason: the callers that use `void`
      // would turn a throw here into an unhandled rejection, which exits the process.
      await this.handleConnectFailure(configId, generation, error);

      return;
    }

    if (!config) {
      this.logger.warn('connect(): no such MCP server config', { configId });

      return;
    }

    if (!config.enabled) {
      return;
    }

    let ownerMayRunCommands = true;

    if (config.transport === 'stdio') {
      try {
        ownerMayRunCommands = await this.ownerIsAdmin(config.userId);
      } catch (error) {
        // The lookup failing is transient, unlike a refusal, so it retries like any other failed
        // connect. Letting it throw would break this method's never-throws contract: the reconnect
        // timer and `onConfigChanged` call it with `void`, and an unhandled rejection exits the process.
        await this.handleConnectFailure(configId, generation, error);

        return;
      }
    }

    if (!this.isCurrentGeneration(configId, generation)) {
      // Deleted, disabled or connected again while the row or its owner was read. The newer state
      // owns the row and the reconnect timer, so this starts nothing and writes nothing.
      return;
    }

    if (!ownerMayRunCommands) {
      // No retry: this is a decision about the row, not a transient failure.
      this.clearReconnectTimer(configId);
      this.logger.warn('Refusing to start a stdio MCP server whose owner is not an administrator', {
        configId,
        slug: config.slug,
      });
      await this.persist(configId, { connectionStatus: 'error', lastError: STDIO_NEEDS_ADMIN_OWNER });

      return;
    }

    this.clearReconnectTimer(configId);
    await this.persist(configId, { connectionStatus: 'connecting' });

    let live: LiveConnection;

    try {
      const draft = decryptedDraftFromEntity(config, this.secretCodec);

      live = await this.openConnection(draft, config.slug, `MCP connect (${config.slug})`);
    } catch (error) {
      await this.handleConnectFailure(configId, generation, error);

      return;
    }

    if (!this.isCurrentGeneration(configId, generation)) {
      // Deleted, disabled or connected again while this server was starting. Nothing else holds
      // this connection, so closing it here is the only way its process ends.
      await this.closeQuietly(configId, live);

      return;
    }

    // If a connection was already live (shouldn't normally happen — connect() is always preceded
    // by a disconnect on every path that re-invokes it), close it before replacing.
    if (this.connections.has(configId)) {
      await this.dropConnection(configId);

      // Closing the old connection can take seconds. A delete that lands meanwhile finds an empty
      // pool, so joining it now would leave this one running with nothing to close it.
      if (!this.isCurrentGeneration(configId, generation)) {
        await this.closeQuietly(configId, live);

        return;
      }
    }

    // On the client, not the transport. The client put its own handlers on the transport when it
    // connected. Replacing them keeps it from failing the requests still waiting on a server that
    // went away: a `tools/call` in flight would wait out the SDK's 60 s request timeout.
    live.client.onclose = () => this.handleUnexpectedDisconnect(configId);
    live.client.onerror = (error) => {
      this.logger.warn(`MCP transport error (${config.slug})`, { configId, error: error?.message });
    };

    this.connections.set(configId, live);

    try {
      const discoveredTools = (await live.client.listTools()).tools.map(toDiscoveredTool);

      if (!this.isCurrentGeneration(configId, generation)) {
        // Deleted, disabled or edited while the list was read. Whatever moved the generation on
        // has taken this connection out of the pool or will replace it. The list may be the old
        // server's, so recording it (or "connected") would write over the newer state.
        return;
      }

      // Approvals made before descriptions were pinned get the prose of the PREVIOUS connect
      // pinned now, before this connect's list replaces it, so a description this server changes
      // from here on is caught instead of inherited. See pinApprovedDescriptions. The approvals are
      // re-read here rather than taken from the row read before the (slow) connect, so an approval
      // made meanwhile is not written over; this writes at most once per approval.
      const latest =
        config.approvedTools == null ? null : await this.repo.findOne({ where: { id: configId } });

      if (!this.isCurrentGeneration(configId, generation)) {
        // The same check again: a disable or edit can land while the approvals are read. An http
        // server's close is quick enough for its "disconnected" to be written first.
        return;
      }

      const pinned = latest
        ? pinApprovedDescriptions(latest.approvedTools, config.discoveredTools, discoveredTools)
        : null;

      await this.persist(configId, {
        discoveredTools,
        // One-shot conversion of a pre-approval-gate row (approved_tools IS NULL): grandfather
        // whatever this server offers right now so an appliance that was already using these tools
        // does not lose them at deploy, then leave an explicit set behind so the NEXT reconnect's
        // drift is caught. Rows created after the gate start at `[]` and never take this branch.
        ...(config.approvedTools == null
          ? {
              approvedTools: grandfatherApprovals(
                discoveredTools,
                null,
                'legacy:grandfathered',
                new Date().toISOString(),
              ),
            }
          : pinned
            ? { approvedTools: pinned }
            : {}),
        connectionStatus: 'connected',
        lastConnectedAt: new Date(),
        lastError: null,
      });

      this.backoffAttempts.delete(configId);
    } catch (error) {
      await this.handleConnectFailure(configId, generation, error);

      return;
    }

    await this.safeRefreshProvider();
  }

  /**
   * Kill the subprocess / close the transport and drop it from the live pool. Idempotent. A
   * connect still starting for this config closes what it opens instead of joining the pool.
   */
  async disconnect(configId: string): Promise<void> {
    this.nextGeneration(configId);

    if (!(await this.dropConnection(configId))) {
      // Nothing in the pool, but a connect may be starting. It has written "connecting" and now
      // closes what it opens without writing again, so a server disabled meanwhile would keep
      // saying "Connecting…".
      await this.persist(configId, { connectionStatus: 'disconnected' });
      // The provider lists every enabled server's stored tools, connected or not. A server that
      // was waiting to retry still has them on offer until the registry reads the list again.
      await this.safeRefreshProvider();
    }
  }

  /** Close and forget the pooled connection, if there is one. True when there was one. */
  private async dropConnection(configId: string): Promise<boolean> {
    this.clearReconnectTimer(configId);

    const live = this.connections.get(configId);
    this.connections.delete(configId);

    if (!live) {
      return false;
    }

    await this.closeQuietly(configId, live);

    await this.persist(configId, { connectionStatus: 'disconnected' }).catch(() => {});
    await this.safeRefreshProvider();

    return true;
  }

  /**
   * Disconnect (if live), reset backoff, and — unless the config was just deleted — reconnect if
   * it is (still) enabled. Called by {@link McpServerConfigService} after every create / update /
   * delete / enable / disable so the live pool never drifts from the stored config.
   */
  async onConfigChanged(
    configId: string,
    action: 'created' | 'updated' | 'deleted' | 'toggled',
  ): Promise<void> {
    await this.disconnect(configId);
    this.backoffAttempts.delete(configId);

    if (action === 'deleted') {
      return;
    }

    const config = await this.repo.findOne({ where: { id: configId } });

    if (config?.enabled) {
      // Fire-and-forget: the HTTP request that changed the config should not block on a
      // potentially-slow stdio spawn or a slow remote handshake.
      void this.connect(configId);
    }
  }

  /**
   * Tools for one server: from the live connection when connected, else the last successful
   * `discovered_tools` cache.
   */
  async listTools(configId: string): Promise<McpDiscoveredTool[]> {
    const live = this.connections.get(configId);

    if (live) {
      return (await live.client.listTools()).tools.map(toDiscoveredTool);
    }

    const config = await this.repo.findOne({ where: { id: configId } });

    return config?.discoveredTools ?? [];
  }

  /**
   * Every discovered tool across every enabled config, for {@link McpToolProvider}, each carrying
   * its server's stored grant. The approval set travels WITH the tool rather than being fetched
   * separately by the provider so the intersect can never read a grant from a different row than
   * the tool it is judging.
   *
   * Deliberately NOT filtered by user, for the same reason {@link connectAllEnabled} is not: the
   * provider is loaded into the process-global {@link ToolRegistry} once, outside any request, so
   * there is no user to filter by at this point. Each entry instead carries the `userId` that owns
   * the config, and the provider stamps it onto the synthesized intent as `ownerUserId` — that is
   * what the registry filters on, per request, when it lists or executes a tool.
   */
  async listAllDiscoveredTools(): Promise<
    Array<{
      configId: string;
      userId: string;
      slug: string;
      tool: McpDiscoveredTool;
      approvedTools: McpApprovedTool[] | null;
    }>
  > {
    const configs = await this.repo.find({ where: { enabled: true } });
    const entries: Array<{
      configId: string;
      userId: string;
      slug: string;
      tool: McpDiscoveredTool;
      approvedTools: McpApprovedTool[] | null;
    }> = [];

    for (const config of configs) {
      for (const tool of config.discoveredTools ?? []) {
        entries.push({
          configId: config.id,
          userId: config.userId,
          slug: config.slug,
          tool,
          approvedTools: config.approvedTools ?? null,
        });
      }
    }

    return entries;
  }

  /**
   * An approval changed — rebuild the assistant's MCP tool set without touching the live
   * connection. Deliberately not routed through {@link onConfigChanged}: approving a tool must not
   * tear down and respawn a working stdio subprocess.
   */
  async onToolApprovalsChanged(): Promise<void> {
    await this.safeRefreshProvider();
  }

  /** Route a `tools/call` to the live connection. Throws if the server is not currently connected. */
  async callTool(configId: string, toolName: string, input: unknown): Promise<unknown> {
    const live = this.connections.get(configId);

    if (!live) {
      throw new Error(`MCP server "${configId}" is not currently connected`);
    }

    const result = await live.client.callTool({
      name: toolName,
      arguments: (input ?? {}) as Record<string, unknown>,
    });

    if (result.isError) {
      throw new Error(extractTextContent(result) ?? `Tool "${toolName}" reported an error`);
    }

    return result.structuredContent ?? extractTextContent(result) ?? result.content;
  }

  /**
   * Connect + `tools/list` + immediately disconnect, touching neither the DB nor the live pool.
   * Backs `test-connection` for both a saved config (caller decrypts it first via
   * {@link decryptedDraftFromEntity}) and an unsaved draft (submitted as plaintext, never
   * persisted).
   */
  async probe(draft: McpServerConfigDraft): Promise<McpProbeResult> {
    let live: LiveConnection | undefined;

    try {
      live = await this.openConnection(draft, 'probe', 'MCP probe connect');

      const tools = (await live.client.listTools()).tools.map(toDiscoveredTool);

      return { success: true, tools };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (live) {
        await live.client.close().catch(() => {});
      }
    }
  }

  // ── connection transitions ────────────────────────────────────────────────────────────────

  private async handleConnectFailure(configId: string, generation: number, error: unknown): Promise<void> {
    if (!this.isCurrentGeneration(configId, generation)) {
      // Deleted, disabled or connected again meanwhile. The pool may hold the newer connection by
      // now. The row and the retry belong to whatever moved the generation on.
      return;
    }

    const message = error instanceof Error ? error.message : String(error);

    this.logger.warn('MCP connect failed', { configId, error: message });

    // A failure after the connection joined the pool (its `tools/list` threw) leaves a process
    // running that nothing else will close.
    const live = this.connections.get(configId);
    this.connections.delete(configId);

    if (live) {
      await this.closeQuietly(configId, live);

      // Closing a stdio server can take seconds. A disable or edit that lands meanwhile must not
      // get "error" written over it, or a retry that would cut short the connect it started.
      if (!this.isCurrentGeneration(configId, generation)) {
        return;
      }
    }

    await this.persist(configId, { connectionStatus: 'error', lastError: message });

    // A catalog server's arguments name a variable left empty or a folder it may not have: no retry
    // can start it, and the edit that fixes it reconnects through onConfigChanged.
    if (!(error instanceof CatalogArgumentsError)) {
      this.scheduleReconnect(configId);
    }

    await this.safeRefreshProvider();
  }

  /** The server closed the connection on its own (crash, restart) — not something we initiated. */
  private handleUnexpectedDisconnect(configId: string): void {
    if (!this.connections.has(configId)) {
      // Already handled by our own disconnect()/handleConnectFailure(), which clear the map
      // before closing — this callback firing afterward is expected, not a second event.
      return;
    }

    this.connections.delete(configId);

    void this.persist(configId, { connectionStatus: 'disconnected' })
      .catch(() => {})
      .then(() => this.safeRefreshProvider())
      .then(() => this.reconnectIfStillEnabled(configId));
  }

  private async reconnectIfStillEnabled(configId: string): Promise<void> {
    let config: McpServerConfigEntity | null;

    try {
      config = await this.repo.findOne({ where: { id: configId } });
    } catch {
      // Called from a `void` chain, where a throw would exit the process. The retry reads the row
      // again and does nothing for a server that is gone or disabled.
      this.scheduleReconnect(configId);

      return;
    }

    if (config?.enabled) {
      this.scheduleReconnect(configId);
    }
  }

  private scheduleReconnect(configId: string): void {
    if (this.reconnectTimers.has(configId)) {
      return;
    }

    const attempt = (this.backoffAttempts.get(configId) ?? 0) + 1;
    this.backoffAttempts.set(configId, attempt);

    const delayMs = Math.min(
      McpClientManagerService.INITIAL_BACKOFF_MS * 2 ** (attempt - 1),
      McpClientManagerService.MAX_BACKOFF_MS,
    );

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(configId);
      void this.connect(configId);
    }, delayMs);

    // Never keep the process alive on this timer alone.
    timer.unref?.();
    this.reconnectTimers.set(configId, timer);
  }

  private clearReconnectTimer(configId: string): void {
    const timer = this.reconnectTimers.get(configId);

    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(configId);
    }
  }

  // ── transport plumbing ───────────────────────────────────────────────────────────────────

  /**
   * Start the server and run the MCP handshake, within {@link LOCAL_START_TIMEOUT_MS} for a local
   * server and {@link REMOTE_CONNECT_TIMEOUT_MS} for a remote one.
   *
   * The timeout closes what it gave up on. It used to race the connect from outside. A connect that
   * lost the race kept going: `npx` finished installing the package, the server answered the
   * handshake and nothing held the client any more. That is how a deleted GitHub server's
   * `npm exec` stayed running in the api container until a restart: its first start took longer
   * than the timeout. The retry that won is the one the delete closed.
   */
  private async openConnection(
    draft: McpServerConfigDraft,
    label: string,
    timeoutLabel: string,
  ): Promise<LiveConnection> {
    const transport = this.buildTransport(draft);
    const client = new Client({ name: `ci-server-mcp-client-${label}`, version: '1.0.0' });
    const timeoutMs =
      draft.transport === 'stdio'
        ? McpClientManagerService.LOCAL_START_TIMEOUT_MS
        : McpClientManagerService.REMOTE_CONNECT_TIMEOUT_MS;

    try {
      // The SDK gives `initialize` a 60 s request timeout of its own, which would cut a local start
      // short. Ours is set first, so at the same length it is the one that fires.
      await this.withTimeout(client.connect(transport, { timeout: timeoutMs }), timeoutMs, timeoutLabel);
    } catch (error) {
      await client.close().catch(() => {});

      throw error;
    }

    return { client, transport };
  }

  /** Close a connection that is leaving the pool (or never joined it), ending its process. */
  private async closeQuietly(configId: string, live: LiveConnection): Promise<void> {
    // The client's own handlers stay on the transport, so requests still waiting fail at once.
    live.client.onclose = undefined;
    live.client.onerror = undefined;

    try {
      await live.client.close();
    } catch (error) {
      this.logger.warn('Error closing MCP client connection', { configId, error: (error as Error)?.message });
    }
  }

  private nextGeneration(configId: string): number {
    const generation = (this.connectGenerations.get(configId) ?? 0) + 1;
    this.connectGenerations.set(configId, generation);

    return generation;
  }

  private isCurrentGeneration(configId: string, generation: number): boolean {
    return this.connectGenerations.get(configId) === generation;
  }

  private buildTransport(draft: McpServerConfigDraft): Transport {
    if (draft.transport === 'stdio') {
      if (!draft.command) {
        throw new Error('stdio MCP server config is missing a command');
      }

      return new StdioClientTransport({
        command: draft.command,
        args: draft.catalogSlug
          ? resolveCatalogArgs(draft.catalogSlug, draft.args ?? [], draft.env ?? [])
          : (draft.args ?? []),
        env: { ...getDefaultEnvironment(), ...toEnvRecord(draft.env ?? []) },
      });
    }

    if (draft.transport === 'http') {
      if (!draft.url) {
        throw new Error('http MCP server config is missing a url');
      }

      const headers = buildAuthHeaders(draft.auth ?? null);

      return new StreamableHTTPClientTransport(
        new URL(draft.url),
        headers ? { requestInit: { headers } } : undefined,
      );
    }

    throw new Error(`Unsupported MCP transport: ${(draft as { transport: string }).transport}`);
  }

  /**
   * Whether the account that owns a config is a live administrator.
   *
   * A stdio config is a command this process spawns, so only an administrator may have one
   * running. `McpServerConfigController` enforces that on every route that writes a config
   * (`AdminOnlyGuard`), but the rows are read back here for EVERY user at boot, and a row can
   * reach the table without that controller: an account import used to restore it verbatim, and
   * an admin who is later demoted keeps the rows they made. So the spawn path asks again, about
   * the owner as they are now, rather than trusting how the row got there.
   */
  private async ownerIsAdmin(userId: string): Promise<boolean> {
    const rows = (await this.repo.manager.query(
      `SELECT role FROM ci.users WHERE id = $1 AND deleted_at IS NULL`,
      [userId],
    )) as Array<{ role: string | null }>;

    return rows[0]?.role === 'admin';
  }

  private async persist(configId: string, patch: Partial<McpServerConfigEntity>): Promise<void> {
    try {
      // `discoveredTools`/its nested `inputSchema: Record<string, unknown>` jsonb shape does not
      // satisfy TypeORM's `_QueryDeepPartialEntity` — the same cast this codebase already uses at
      // every other jsonb `.update()` call site (see e.g. `ContextPromptService.markWritten`).
      await this.repo.update(configId, patch as never);
    } catch (error) {
      this.logger.warn('Failed to persist MCP connection state', {
        configId,
        error: (error as Error)?.message,
      });
    }
  }

  private async safeRefreshProvider(): Promise<void> {
    try {
      await this.toolRegistry.refreshProvider(MCP_PROVIDER_NAME);
    } catch (error) {
      // Expected only if this fires before McpToolsRegistrationService has registered the
      // provider (a boot-time race). Once registered, every later refresh succeeds normally.
      this.logger.debug('Skipped MCP tool registry refresh — provider not yet registered', {
        error: (error as Error)?.message,
      });
    }
  }

  private async withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    });

    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }
}

function toDiscoveredTool(tool: {
  name: string;
  title?: string;
  annotations?: { title?: string };
  description?: string;
  inputSchema: unknown;
}): McpDiscoveredTool {
  const title = typeof tool.title === 'string' ? tool.title : tool.annotations?.title;

  return {
    name: tool.name,
    // Kept so the description digest covers it: the title is prose a server controls too.
    ...(typeof title === 'string' ? { title } : {}),
    description: tool.description,
    inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
  };
}

function toEnvRecord(entries: McpSecretEntry[]): Record<string, string> {
  const record: Record<string, string> = {};

  for (const entry of entries) {
    if (entry.value != null) {
      record[entry.key] = entry.value;
    }
  }

  return record;
}

/**
 * Conventional field keys per `auth.type` — see the doc comment on {@link McpAuthConfig} in
 * `../types`. Returns `undefined` when the required field(s) are missing so a half-configured
 * auth block fails the connection with a clear MCP/transport error rather than sending a
 * malformed header.
 */
function buildAuthHeaders(auth: McpAuthConfig | null): Record<string, string> | undefined {
  if (!auth) {
    return undefined;
  }

  const byKey = new Map(auth.fields.map((field) => [field.key, field.value]));

  switch (auth.type) {
    case 'bearer': {
      const token = byKey.get('token');

      return token ? { Authorization: `Bearer ${token}` } : undefined;
    }

    case 'basic': {
      const username = byKey.get('username') ?? '';
      const password = byKey.get('password') ?? '';

      return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
    }

    case 'api_key': {
      const headerName = byKey.get('headerName');
      const value = byKey.get('value');

      return headerName && value ? { [headerName]: value } : undefined;
    }

    default:
      return undefined;
  }
}

/**
 * Join every `type: 'text'` content block — the common case for an error message.
 *
 * Untyped input deliberately: `Client.callTool`'s return type is a union that also covers
 * experimental task-augmented results with no `content` array at all, so this only needs to be
 * safe against a shape it does not recognize, not type-faithful to every branch.
 */
function extractTextContent(result: unknown): string | undefined {
  const content = (result as { content?: unknown } | undefined)?.content;

  if (!Array.isArray(content)) {
    return undefined;
  }

  const text = content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map((block) => block.text)
    .join('\n')
    .trim();

  return text.length > 0 ? text : undefined;
}
