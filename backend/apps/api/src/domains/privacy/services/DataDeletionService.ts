import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, type EntityManager, In, Not, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { type UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';
import {
  BaseOAuth2Client,
  ClientFactory,
  CloudOAuthProxyService,
  ConnectionEntity,
  ProviderKeyService,
  type BaseClient,
  type Connection,
  type DeletedConnectionPurger,
} from '@ci/domains/connections';
import { ImportRunService } from '@ci/domains/import';
import {
  clearHbpeLinks,
  lockFiles,
  PERSON_REFERENCES,
  readFileTrail,
  releaseIdentifiers,
} from '@ci/domains/memory';
import { OrphanCleanupService } from '@ci/domains/search-ingress';
import {
  AccountPurgeService,
  LastAdminDeletionRefused,
  UserService,
  summarizeRevocations,
  type AccountGrantRevoker,
  type AccountPurgeOutcome,
  type DeletionOptions,
  type GrantRevocation,
  type RevocationOutcome,
  type RevocationSummary,
} from '@ci/domains/user';

import { CONNECTION_SCOPED_TABLES, type ConnectionScopedTable } from '../dataDeletionPlan';
import { DataDeletionAuditEntity } from '../entities/DataDeletionAuditEntity';

/**
 * How long an account delete waits on one connection's revocation (the provider,
 * and CI Portal for a brokered one). Revoking is best-effort, and the requests
 * have no timeout of their own. They run before the account is ended and hold no
 * lock, but the person is waiting on the request. Past this the grant counts as
 * not revoked, as any other failed revocation does, and the delete goes on.
 */
export const REVOCATION_DEADLINE_MS = 10_000;

/**
 * How long `POST /users/me/delete` waits for the purge before it answers. The
 * account is already ended by then (nobody can sign in to it, its keys and
 * sessions are gone); what this bounds is only whether the answer can say the
 * rows are gone too. A purge still running past it carries on, and the answer
 * says `deleting`.
 */
export const IMMEDIATE_PURGE_WAIT_MS = 30_000;

/**
 * How long the `failed` audit row of an account delete that never ended the
 * account may wait for a connection. Written after that transaction has rolled
 * back, but a pool that stays full (requests queued behind something else) must
 * not hold the failing request for good: past this the failure is only logged.
 */
export const FAILED_AUDIT_DEADLINE_MS = 10_000;

/** Result of a single per-connection disconnect + purge. */
export interface DisconnectResult {
  connectionId: string;
  providerId: string | null;
  /** Whether the provider accepted the OAuth token for revocation. */
  tokenRevoked: boolean;
  /** Per-table row counts purged (e.g. { "ci.communications": 42 }). */
  deletedCounts: Record<string, number>;
  /**
   * Canonical rows retained due to another direct link or arrival, including
   * an archive import. Only links to the disconnected account are cleared.
   */
  retainedCounts: Record<string, number>;
  totalDeleted: number;
  auditId: string;
}

/** Result of a full account deletion. */
export interface AccountDeletionResult {
  userId: string;
  /**
   * `deleted`: the account and every row of it are gone. `deleting`: the account is
   * ended (nobody can sign in to it, its sessions and API keys are gone, and the
   * tokens of every grant that was revoked are cleared) and the purge of its rows
   * is still running, waiting for a failed revocation to succeed, or will be
   * finished by the hourly purge; `ci.data_deletion_audit` gets its `completed`
   * row then.
   */
  status: 'deleted' | 'deleting';
  /** Each connection's revocation outcome, as asked right after the account ended. */
  revocations: GrantRevocation[];
  /**
   * Per-table row counts purged before the answer: every row when `deleted`, what the inline
   * purge removed before it stopped when {@link purgeError} is set, and nothing while it is still
   * running.
   */
  deletedCounts: Record<string, number>;
  /**
   * Rows that named this account and were kept with that reference removed:
   * `ci.ask_audit` rows another account is a party to, `ci.users.created_by` of
   * accounts this one created, and the other columns the purge detaches.
   */
  detachedCounts: Record<string, number>;
  totalDeleted: number;
  /** Stored file objects removed from the object store. */
  deletedObjects: number;
  /** True once the ci.users row itself has been removed. */
  userDeleted: boolean;
  /**
   * Why the inline purge stopped, when both of its passes failed: the account is ended, the rows in
   * the counts are gone, and the rest wait for the hourly purge. A `failed` audit row says the
   * same. Null when the purge finished, is still running or did not run.
   */
  purgeError: string | null;
  /** The `started` audit row, written when the account was ended. */
  auditId: string;
}

/**
 * Implements CASA/ASVS V8 user-data deletion for ci-memory (the primary store of
 * Google-derived user data). Two granularities:
 *
 *  1. {@link disconnectConnection} — disconnect ONE connection: revoke its OAuth
 *     grant with the provider (Google requires this), then hard-delete the
 *     connection and the data derived from it, and reap the now-orphaned search
 *     index rows. Scoped to the connection's owner.
 *
 *  2. {@link deleteAccount} — delete the WHOLE account: revoke every connection's
 *     grant, end the account in one short transaction, then purge every row of it
 *     through the batched, resumable account purge (`AccountPurgeService`), and
 *     reap the search index.
 *
 * Both are owner-scoped and audit-logged (ci.data_deletion_audit). A disconnect
 * of a connection already gone 404s; an account already ended has nothing left
 * to sign in with, and its purge finishes on its own.
 *
 * Also the user domain's {@link AccountGrantRevoker} (`ACCOUNT_GRANT_REVOKER`,
 * bound in PrivacyModule): `DELETE /account` (`UserService.requestDeletion`)
 * marks the grants pending when it ends the account and revokes them after the
 * commit, as {@link deleteAccount} does, and the account purge asks again for
 * any still pending before it deletes a row.
 *
 * And the connections domain's {@link DeletedConnectionPurger}
 * (`DELETED_CONNECTION_PURGER`): a disconnect does not wait for a sync or an
 * import that is running, so each asks for {@link purgeLateRows} when it ends.
 */
@Injectable()
export class DataDeletionService implements AccountGrantRevoker, DeletedConnectionPurger {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(ConnectionEntity)
    private readonly connectionRepository: Repository<ConnectionEntity>,
    @InjectRepository(DataDeletionAuditEntity)
    private readonly auditRepository: Repository<DataDeletionAuditEntity>,
    private readonly clientFactory: ClientFactory,
    private readonly orphanCleanupService: OrphanCleanupService,
    private readonly providerKeyService: ProviderKeyService,
    private readonly cloudOAuthProxyService: CloudOAuthProxyService,
    private readonly logger: LoggerService,
    private readonly userService: UserService,
    private readonly accountPurgeService: AccountPurgeService,
    private readonly importRuns: ImportRunService,
  ) {
    this.logger.setContext(DataDeletionService.name);
  }

  /**
   * Disconnect a single connection: revoke the provider grant, hard-delete the
   * connection, purge the data derived from it, and reap orphaned search rows.
   *
   * Owner-scoped: throws NotFoundException if the connection does not exist OR is
   * not owned by the caller (so a caller can never disconnect another user's
   * connection, and enumeration is not possible).
   *
   * Work that is already running for the connection is stopped, not waited for.
   * What it still stores goes when it ends ({@link purgeLateRows}).
   */
  async disconnectConnection(context: UserServiceContext, requestedId: string): Promise<DisconnectResult> {
    const { userId } = context;

    // TypeORM can omit undefined predicates. Never let one broaden a revocation.
    if (!userId || !requestedId) {
      throw new NotFoundException('Connection not found');
    }

    const connection = await this.connectionRepository.findOne({
      where: { id: requestedId, userId },
      relations: { provider: true },
    });

    if (connection == null) {
      throw new NotFoundException('Connection not found');
    }

    // PostgreSQL accepts noncanonical UUID input. Compare the stored ID
    // with legacy text links and JSON graph properties throughout the purge.
    const connectionId = connection.id;
    const providerId = connection.providerId ?? null;

    // Paused first, so no new sync starts while the rows go. If the deletion
    // fails, the account is still listed, as paused, and can be deleted again.
    await this.dataSource.query(
      `UPDATE ci.connections SET active = false, sync_paused_at = clock_timestamp(), updated_at = now()
        WHERE id = $1 AND user_id = $2 AND active`,
      [connectionId, userId],
    );
    await this.importRuns.cancelForConnection({ userId }, connectionId);

    // Provider revocation is best-effort and precedes all database locks.
    const tokenRevoked = (await this.revocationOutcome(connection)) === 'revoked';

    const deletedCounts: Record<string, number> = {};
    const retainedCounts: Record<string, number> = {};

    const auditId = await this.dataSource.transaction(async (manager) => {
      await this.lockDisconnects(manager, userId);
      const owned = await manager.query<Array<{ id: string }>>(
        'SELECT id FROM ci.connections WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [connectionId, userId],
      );
      if (owned.length !== 1) {
        throw new NotFoundException('Connection not found');
      }

      await this.purgeConnectionRows(manager, userId, connectionId, deletedCounts, retainedCounts);

      countDeleted(
        deletedCounts,
        'ci.connections',
        await manager.query('DELETE FROM "ci"."connections" WHERE "id" = $1 AND user_id = $2', [
          connectionId,
          userId,
        ]),
      );
      if (deletedCounts['ci.connections'] !== 1) {
        throw new NotFoundException('Connection not found');
      }

      return this.writeAudit(
        {
          subjectUserId: userId,
          requestedByUserId: userId,
          scope: 'connection',
          connectionId,
          providerId,
          tokenRevoked,
          deletedCounts,
          totalDeleted: sumCounts(deletedCounts),
        },
        manager,
      );
    });

    // The orphan sweep uses another connection and must see committed rows.
    await this.cleanupSearchIndex();
    const totalDeleted = sumCounts(deletedCounts);

    this.logger.log('Connection disconnected and derived data purged', {
      connectionId,
      providerId,
      tokenRevoked,
      totalDeleted,
      retainedCounts,
    });

    return { connectionId, providerId, tokenRevoked, deletedCounts, retainedCounts, totalDeleted, auditId };
  }

  /**
   * Delete what a sync job or an import stored for a connection after that
   * connection was deleted. The job calls this when it has stopped writing, and
   * {@link purgeDeletedConnections} repeats it every night for one that never
   * got that far. Safe to repeat.
   *
   * Does nothing while the connection exists. The key-share lock is what makes
   * that answer final: it waits for a deletion that has not committed yet, to
   * which the connection would otherwise still be there. An ended account is
   * left to its own purge, which makes its own second pass.
   *
   * @returns how many rows were deleted.
   */
  async purgeLateRows(userId: string, connectionId: string): Promise<number> {
    const totalDeleted = await this.deleteLateRows(userId, connectionId);
    if (totalDeleted > 0) {
      await this.cleanupSearchIndex();
    }

    return totalDeleted;
  }

  /** {@link purgeLateRows} without the search index, which is one sweep for all accounts. */
  private async deleteLateRows(userId: string, connectionId: string): Promise<number> {
    const kept = await this.dataSource.query<Array<{ id: string }>>(
      'SELECT id FROM ci.connections WHERE id = $1 FOR KEY SHARE',
      [connectionId],
    );
    if (kept.length > 0) {
      return 0;
    }

    const owner = await this.dataSource.query<Array<{ id: string }>>(
      'SELECT id FROM ci.users WHERE id = $1 AND deleted_at IS NULL',
      [userId],
    );
    if (owner.length === 0) {
      return 0;
    }

    // First, as in the deletion: a download that was running can have started an import since.
    await this.importRuns.cancelForConnection({ userId }, connectionId);

    const deletedCounts: Record<string, number> = {};

    await this.dataSource.transaction(async (manager) => {
      await this.lockDisconnects(manager, userId);
      await this.purgeConnectionRows(manager, userId, connectionId, deletedCounts, {});

      if (sumCounts(deletedCounts) > 0) {
        await this.writeAudit(
          {
            subjectUserId: userId,
            requestedByUserId: userId,
            scope: 'connection',
            connectionId,
            providerId: null,
            tokenRevoked: null,
            deletedCounts,
            totalDeleted: sumCounts(deletedCounts),
          },
          manager,
        );
      }
    });

    const totalDeleted = sumCounts(deletedCounts);
    if (totalDeleted > 0) {
      this.logger.log('Deleted what a job had stored for a connection after it was deleted', {
        connectionId,
        totalDeleted,
        deletedCounts,
      });
    }

    return totalDeleted;
  }

  /**
   * {@link purgeLateRows} for every deleted connection that still has rows: a
   * worker that was stopped before it could ask, or an event that was still
   * queued. Leaves the search index to `OrphanCleanupCron`, which runs next.
   *
   * Only connections the audit trail records as deleted. An id that is merely
   * unknown here proves nothing: `ci.communications.connection_id` is free text
   * that an API client may set.
   *
   * And only deletions that covered events and content ({@link COVERED}). The one
   * in v2026.8.26 did not: it told people that this data stays, and migration
   * 20260827185926 has since given those events and photos the connection's id. A
   * server can go from that release straight to this one, so the age of the
   * deletion says nothing.
   *
   * @returns how many rows were deleted.
   */
  async purgeDeletedConnections(): Promise<number> {
    const deleted = await this.dataSource.query<Array<{ userId: string; connectionId: string }>>(
      `SELECT DISTINCT a.subject_user_id AS "userId", a.connection_id AS "connectionId"
         FROM ci.data_deletion_audit a
         JOIN ci.users u ON u.id = a.subject_user_id AND u.deleted_at IS NULL
        WHERE a.scope = 'connection' AND a.status = 'completed' AND a.connection_id IS NOT NULL
          AND a.deleted_counts ?| $1::text[]
          AND NOT EXISTS (SELECT 1 FROM ci.connections c WHERE c.id = a.connection_id)`,
      [COVERED],
    );
    if (deleted.length === 0) {
      return 0;
    }

    // One pass over each table for all of them, so a night with nothing left
    // behind costs the same however many connections were ever deleted.
    const ids = deleted.map((row) => row.connectionId);
    const named = new Set<string>();
    for (const { from, column } of CONNECTION_MARKS) {
      const rows = await this.dataSource.query<Array<{ id: string }>>(
        `SELECT DISTINCT ${column} AS id FROM ${from} WHERE ${column} = ANY($1)`,
        [ids],
      );
      rows.forEach((row) => named.add(row.id));
    }

    let totalDeleted = 0;
    let failed = 0;
    for (const { userId, connectionId } of deleted) {
      if (!named.has(connectionId)) {
        continue;
      }

      // One that cannot be cleaned up must not keep the others waiting for good.
      try {
        totalDeleted += await this.deleteLateRows(userId, connectionId);
      } catch (err) {
        failed += 1;
        this.logger.error('Could not delete the rows left of a deleted connection', { err, connectionId });
      }
    }

    if (failed > 0) {
      throw new Error(`${failed} deleted connection(s) still have rows; the next sweep tries again`);
    }

    return totalDeleted;
  }

  /**
   * Serialize disconnects per owner so simultaneous removals cannot each
   * count the other as surviving evidence.
   */
  private async lockDisconnects(manager: EntityManager, userId: string): Promise<void> {
    await manager.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('ci.disconnect:' || $1::uuid::text, 0))`,
      [userId],
    );
  }

  /** Everything derived from one connection, but not the connection itself. */
  private async purgeConnectionRows(
    manager: EntityManager,
    userId: string,
    connectionId: string,
    deletedCounts: Record<string, number>,
    retainedCounts: Record<string, number>,
  ): Promise<void> {
    // Counted even when there are none: the audit row must show that they were covered.
    for (const table of COVERED) {
      deletedCounts[table] ??= 0;
    }

    // Keep arrivals until we have found even records whose direct link was
    // cleared by a previous disconnect. Only other arrivals protect a row.
    for (const scoped of CONNECTION_SCOPED_TABLES) {
      if (scoped.recordTable != null) {
        await this.purgeLedgeredRows(manager, scoped, userId, connectionId, deletedCounts, retainedCounts);
      } else if (scoped.schema === 'ci' && scoped.table === 'files') {
        await this.purgeConnectionFiles(manager, userId, connectionId, deletedCounts);
      } else {
        countDeleted(
          deletedCounts,
          `${scoped.schema}.${scoped.table}`,
          await manager.query(
            `DELETE FROM "${scoped.schema}"."${scoped.table}" WHERE "${scoped.connectionColumn}" = $1 AND user_id = $2`,
            [connectionId, userId],
          ),
        );
      }
    }

    countDeleted(
      deletedCounts,
      'ci.record_sources',
      await manager.query('DELETE FROM ci.record_sources WHERE user_id = $1 AND connection_id = $2', [
        userId,
        connectionId,
      ]),
    );

    await this.purgeConnectionGraph(manager, userId, connectionId, deletedCounts);
  }

  /**
   * Delete the whole account, in three steps:
   *
   * 1. End the account, in one short transaction under the lock every sign-up
   *    takes ({@link UserService.endAccountNow}): the last-administrator rule
   *    decided there, the successor promoted when one is needed, the account
   *    hidden from every read with its purge due now, its sessions and API keys
   *    deleted, its connections inactive and revocation-pending (tokens kept),
   *    and the `started` audit row written. All of it or none of it, and
   *    nothing outside the database yet, so a refused request revokes nothing.
   * 2. After the commit, with no lock held, revoke every pending grant with its
   *    provider ({@link revokePendingGrants}). A connection whose revocation
   *    failed keeps its tokens, and the purge asks again.
   * 3. Purge the rows through `AccountPurgeService`: batched, every batch its
   *    own commit, no lock but its own advisory one. The stored bytes go first,
   *    while the rows that name them are still there; then the table purge, the
   *    ask records, the detached columns (`ci.users.created_by`) and the user
   *    row; then the `completed` audit row with the counts. An interruption
   *    loses one batch, not the delete: the hourly purge finds the account due
   *    and carries on, and whichever run finishes writes `completed`.
   *
   * Waits up to {@link IMMEDIATE_PURGE_WAIT_MS} for step 3 and answers
   * `deleted` or `deleting` (always `deleting` while a revocation fails, since
   * the purge then waits for it). When both passes of step 3 stop on an error the
   * answer is `deleting` with `purgeError` and the counts of what they removed, and
   * a `failed` audit row follows the `started` one. A failure in step 1 leaves the account as it was,
   * is recorded as a `failed` audit row once its transaction has rolled back,
   * and is rethrown; asking again is safe. {@link LastAdminDeletionRefused} is
   * rethrown without one, as nothing was attempted.
   *
   * Why not one transaction: that held the sign-up lock for the whole purge (a
   * graph-heavy account ran past 49 minutes in review, every sign-up waiting),
   * and an interruption anywhere threw all of it away, which is the reason the
   * 30-day purge is batched (`purge/purgePlan.ts`). Once step 2 commits nobody
   * can sign in to the account, and its share links, peer links and grants are
   * closed (`UserService.endAccount`), so a partial purge is never a partial live
   * account: it is an ended account with rows still to delete. The operator undo
   * that `DELETE /account` has inside its grace period (clearing `deleted_at` and
   * `purge_after`) does not apply here: it would revive an account whose purge
   * may already have removed part of it.
   *
   * With `accountDeletion.purge.enabled` off (the operator's stop for an
   * irreversible job), step 3 does not run: the account is ended, the answer is
   * `deleting`, and the rows wait for the purge to be switched back on.
   */
  async deleteAccount(
    context: UserServiceContext,
    options: DeletionOptions = {},
  ): Promise<AccountDeletionResult> {
    const userId = context.userId;

    let ended: { requestedAt: Date; purgeAfter: Date; result: string };

    try {
      const outcome = await this.userService.endAccountNow(context, userId, options, (manager) =>
        this.revokeAccessAndRecordStart(manager, userId),
      );

      if (outcome == null) {
        throw new NotFoundException('Account not found');
      }

      ended = outcome;
    } catch (error) {
      if (!(error instanceof LastAdminDeletionRefused) && !(error instanceof NotFoundException)) {
        // The transaction has rolled back by now and released what it held, so
        // this waits for a pooled connection like any other request (bounded).
        await this.writeFailedAccountAudit(userId, error);
      }

      throw error;
    }

    // The account is ended; a database failure here (logged) leaves the grants
    // pending, and the purge below asks again before it deletes anything.
    const revocations = await this.revokePendingGrants(userId).catch((): GrantRevocation[] => []);

    const purge = this.purgeEndedAccount(userId, ended.requestedAt, ended.purgeAfter);
    const outcome = await waitAtMost(purge, IMMEDIATE_PURGE_WAIT_MS);
    const done = outcome?.status === 'purged';
    // What this request's purge removed, finished or not: a pass that stops on an error has
    // already committed its batches and deleted stored objects, and answering zero hid that.
    const deletedCounts = outcome?.deletedRows ?? {};
    const purgeError = outcome?.status === 'failed' ? (outcome.error ?? 'The purge failed') : null;

    this.logger.log(done ? 'Account deleted and all data purged' : 'Account ended; its purge goes on', {
      userId,
      connectionsRevoked: revocations.length,
      status: outcome?.status ?? 'running',
      totalDeleted: sumCounts(deletedCounts),
      deletedObjects: outcome?.deletedObjects ?? 0,
      ...(purgeError ? { error: purgeError } : {}),
    });

    return {
      userId,
      status: done ? 'deleted' : 'deleting',
      revocations,
      deletedCounts,
      detachedCounts: outcome?.detachedRows ?? {},
      totalDeleted: sumCounts(deletedCounts),
      deletedObjects: outcome?.deletedObjects ?? 0,
      userDeleted: (deletedCounts['ci.users'] ?? 0) > 0,
      purgeError,
      auditId: ended.result,
    };
  }

  /**
   * In the transaction that ends the account (`DELETE /account`), after the
   * last-administrator rule has passed: its connections inactive and
   * revocation-pending, and the `started` audit row
   * ({@link AccountGrantRevoker.recordAccountEnd}).
   */
  recordAccountEnd(manager: EntityManager, userId: string): Promise<string> {
    return this.markConnectionsPendingAndRecordStart(manager, userId);
  }

  /** {@link AccountGrantRevoker.recordAccountEndFailed}: the `failed` audit row. */
  recordAccountEndFailed(userId: string, error: unknown): Promise<void> {
    return this.writeFailedAccountAudit(userId, error);
  }

  /**
   * {@link AccountGrantRevoker.revokePendingGrants}: every connection of the
   * ended account that is revocation-pending or still holds a token, one at a
   * time, each bounded by {@link REVOCATION_DEADLINE_MS}, with no lock held.
   *
   * Per connection, in one short transaction after the provider has answered:
   * when the grant was revoked or there was nothing to revoke, its tokens and
   * pending mark are cleared; when the revocation failed, both are kept, so the
   * next attempt (the purge) can still revoke it. Either way a `connection` audit
   * row records the outcome (`failed`, with `token_revoked` false, for a
   * failure), and the account's `completed` row later summarizes the latest of
   * them. Idempotent: a cleared connection is not asked again.
   */
  async revokePendingGrants(userId: string): Promise<GrantRevocation[]> {
    try {
      const pending = await this.dataSource.query<Array<{ id: string }>>(
        `SELECT id FROM ci.connections
          WHERE user_id = $1
            AND (revocation_pending_at IS NOT NULL OR access_token IS NOT NULL OR refresh_token IS NOT NULL)
          ORDER BY id`,
        [userId],
      );

      if (pending.length === 0) {
        return [];
      }

      const connections = await this.connectionRepository.find({
        where: { id: In(pending.map((row) => row.id)), userId },
        relations: { provider: true },
        order: { id: 'ASC' },
      });

      const revocations: GrantRevocation[] = [];
      for (const connection of connections) {
        const outcome = await this.revocationOutcomeWithinDeadline(connection);
        const revocation: GrantRevocation = {
          connectionId: connection.id,
          providerId: connection.providerId ?? null,
          outcome,
          tokenRevoked: outcome === 'revoked',
        };

        await this.dataSource.transaction(async (manager) => {
          if (outcome !== 'failed') {
            await manager.query(
              `UPDATE ci.connections
                  SET active = false, access_token = NULL, refresh_token = NULL, revocation_pending_at = NULL
                WHERE id = $1 AND user_id = $2`,
              [connection.id, userId],
            );
          }

          await this.writeAudit(
            {
              subjectUserId: userId,
              requestedByUserId: userId,
              scope: 'connection',
              connectionId: connection.id,
              providerId: revocation.providerId,
              tokenRevoked: outcome === 'revoked' ? true : outcome === 'failed' ? false : null,
              deletedCounts: {},
              totalDeleted: 0,
              status: outcome === 'failed' ? 'failed' : 'completed',
              error: outcome === 'failed' ? 'The provider did not confirm the grant revocation' : null,
            },
            manager,
          );
        });

        revocations.push(revocation);
      }

      return revocations;
    } catch (error) {
      this.logger.error('Could not revoke the provider grants of an ended account; the purge retries', {
        userId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      throw error;
    }
  }

  /**
   * {@link revocationOutcome}, counted as `failed` past
   * {@link REVOCATION_DEADLINE_MS}. Never rejects.
   */
  private revocationOutcomeWithinDeadline(connection: ConnectionEntity): Promise<RevocationOutcome> {
    return withDeadline(this.revocationOutcome(connection), REVOCATION_DEADLINE_MS, 'The revocation').catch(
      (error: unknown): RevocationOutcome => {
        this.logger.warn('Connection grant revocation timed out; it stays pending', {
          connectionId: connection.id,
          error: error instanceof Error ? error.message : 'Unknown error',
        });

        return 'failed';
      },
    );
  }

  /**
   * The writes that end the account's access, in the transaction that ends the
   * account. Hiding the user row already fails every sign-in, token and key that
   * resolves through it; these go further, so nothing holding a session or a key
   * keeps writing for the account while its purge runs, and no connection syncs.
   * None of these tables has a foreign key pointing into it, so the deletes are
   * cheap. What other people could read through the account (share links, peer
   * links, grants) is closed by `UserService.endAccount` in the same
   * transaction, for this delete and `DELETE /account` alike.
   *
   * @returns the id of the `started` audit row.
   */
  private async revokeAccessAndRecordStart(manager: EntityManager, userId: string): Promise<string> {
    await manager.query(`DELETE FROM ci.sessions WHERE user_id = $1`, [userId]);
    await manager.query(`DELETE FROM ci.api_keys WHERE user_id = $1`, [userId]);

    return this.markConnectionsPendingAndRecordStart(manager, userId);
  }

  /**
   * Every connection of the account marked inactive and revocation-pending, its
   * tokens kept for the revocation that follows the commit, and the account's
   * `started` audit row listing each of them as pending: the part of ending an
   * account that both deletes share. No network call.
   *
   * @returns the id of the `started` audit row.
   */
  private async markConnectionsPendingAndRecordStart(
    manager: EntityManager,
    userId: string,
  ): Promise<string> {
    const marked = await manager.query<Array<{ id: string; provider_id: string | null }>>(
      `WITH marked AS (
         UPDATE ci.connections
            SET active = false, revocation_pending_at = COALESCE(revocation_pending_at, now())
          WHERE user_id = $1
         RETURNING id, provider_id
       )
       SELECT id, provider_id FROM marked ORDER BY id`,
      [userId],
    );

    return this.writeAudit(
      {
        subjectUserId: userId,
        requestedByUserId: userId,
        scope: 'account',
        connectionId: null,
        providerId: null,
        tokenRevoked: null,
        revocations: summarizeRevocations(
          marked.map((row) => ({ connectionId: row.id, providerId: row.provider_id, outcome: 'pending' })),
        ),
        deletedCounts: {},
        totalDeleted: 0,
        status: 'started',
      },
      manager,
    );
  }

  /**
   * The purge of an ended account, tried twice: a row written for the account
   * after its table was purged (a job that was already running when the account
   * ended) refuses the user row's delete, and a second pass removes it. Past that,
   * the hourly purge retries. Then the search-index sweep, which reads the whole
   * appliance's index; a purge the hourly run finishes leaves the sweep to
   * `OrphanCleanupCron`. Never rejects.
   *
   * Not run at all while `accountDeletion.purge.enabled` is off: that switch is
   * the operator's stop for the purge, and it holds here as it does for the
   * hourly run.
   */
  private async purgeEndedAccount(
    userId: string,
    requestedAt: Date,
    purgeAfter: Date,
  ): Promise<AccountPurgeOutcome | null> {
    if (!config.accountDeletion.purge.enabled) {
      this.logger.warn('Account ended; its purge waits because the account purge is switched off', {
        userId,
      });

      return null;
    }

    try {
      let outcome = await this.accountPurgeService.purgeAccount(userId, requestedAt, purgeAfter);

      if (outcome.status === 'failed') {
        const first = outcome;
        outcome = await this.accountPurgeService.purgeAccount(userId, requestedAt, purgeAfter);
        outcome = mergeOutcomes(first, outcome);
      }

      if (outcome.status === 'purged') {
        await this.cleanupSearchIndex();
      } else {
        this.logger.warn('Purge of an ended account did not finish; the hourly purge will retry it', {
          userId,
          status: outcome.status,
          error: outcome.error,
        });
      }

      if (outcome.status === 'failed') {
        await this.writeFailedPurgeAudit(userId, outcome);
      }

      return outcome;
    } catch (error) {
      this.logger.error('Purge of an ended account threw; the hourly purge will retry it', {
        userId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      return null;
    }
  }

  /**
   * The `failed` audit row of an ended account whose inline purge stopped on an error, after the
   * `started` row: why, and what the two passes removed before they stopped. Without it the record
   * read `started` with nothing deleted while part of the account was gone. The hourly purge that
   * finishes the account still appends the `completed` row. Best-effort, like the other failure
   * records: `ci.account_purges.last_error` holds the error too.
   */
  private async writeFailedPurgeAudit(userId: string, outcome: AccountPurgeOutcome): Promise<void> {
    try {
      await withDeadline(
        this.writeAudit({
          subjectUserId: userId,
          requestedByUserId: userId,
          scope: 'account',
          connectionId: null,
          providerId: null,
          tokenRevoked: null,
          deletedCounts: outcome.deletedRows,
          totalDeleted: sumCounts(outcome.deletedRows),
          status: 'failed',
          error: (outcome.error ?? 'The purge failed').slice(0, 2000),
        }),
        FAILED_AUDIT_DEADLINE_MS,
        'The audit write',
      );
    } catch (auditError) {
      this.logger.error('Could not record the failed purge of an ended account', {
        userId,
        error: auditError instanceof Error ? auditError.message : 'Unknown error',
      });
    }
  }

  /**
   * The audit row of an account delete that did not end the account. Written
   * after the transaction that tried has rolled back, on any pooled connection,
   * and given up on past {@link FAILED_AUDIT_DEADLINE_MS}. Best-effort, so it
   * never hides the failure it records.
   */
  private async writeFailedAccountAudit(userId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);

    this.logger.error('Account deletion failed and was rolled back', { userId, error: message });

    try {
      await withDeadline(
        this.auditRepository.save(
          this.auditRepository.create({
            id: uuidv7(),
            subjectUserId: userId,
            requestedByUserId: userId,
            scope: 'account',
            connectionId: null,
            providerId: null,
            // Nothing was revoked: the account was not ended, and no provider is
            // asked before it is.
            tokenRevoked: null,
            deletedCounts: {},
            totalDeleted: 0,
            status: 'failed',
            error: message,
          }),
        ),
        FAILED_AUDIT_DEADLINE_MS,
        'The audit write',
      );
    } catch (auditError) {
      this.logger.error('Could not record the failed account deletion', {
        userId,
        error: auditError instanceof Error ? auditError.message : 'Unknown error',
      });
    }
  }

  /**
   * Revoke a connection's OAuth grant with its provider, and say how it went.
   * Never throws: a provider error is an outcome, so the caller decides whether
   * the local delete may proceed.
   *
   * - `not_applicable`: no provider, no client for it, an OpenID provider (e.g.
   *   Steam, which holds no revocable OAuth token), a provider with no way to
   *   revoke (`canRevoke`), or a connection that holds no token.
   * - `revoked`: the provider (or CI Portal) accepted the revocation.
   * - `failed`: there was a grant to revoke and nobody confirmed it.
   */
  private async revocationOutcome(connection: ConnectionEntity): Promise<RevocationOutcome> {
    if (connection.providerId == null) {
      return 'not_applicable';
    }

    let client: BaseClient;
    try {
      client = this.clientFactory.getClientByProviderId(connection.providerId);
    } catch (error) {
      this.logger.log('No client for provider; skipping revocation', {
        connectionId: connection.id,
        providerId: connection.providerId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      return 'not_applicable';
    }

    if (!(client instanceof BaseOAuth2Client)) {
      // OpenID providers (e.g. Steam) hold no revocable OAuth token.
      return 'not_applicable';
    }

    if (await this.isProxiedThroughPortal(connection)) {
      // Portal can only delete its stored refresh token for a provider like
      // Dropbox, whose revocation needs a live ACCESS token — and the access
      // token on this connection is the provider's own, proxied or not. So
      // end the grant from here first; Portal's delete still follows, since a
      // credential the box has disconnected must not survive there either.
      const here =
        client.revokesWithAccessToken && connection.accessToken
          ? (await this.revokeWithAccessToken(client, connection))
            ? 'revoked'
            : 'failed'
          : 'none';
      const atPortal = await this.revokeViaPortal(connection);

      if (here === 'revoked' || atPortal === 'revoked') {
        return 'revoked';
      }

      return here === 'failed' || atPortal === 'failed' ? 'failed' : 'not_applicable';
    }

    if (!client.canRevoke || (connection.accessToken == null && connection.refreshToken == null)) {
      return 'not_applicable';
    }

    try {
      // revoke() reads only { id, accessToken, refreshToken }, plus { userId,
      // providerId } where the provider requires client auth to revoke (Reddit
      // looks up the user's own app keys); pass those directly rather than
      // routing through ConnectionEntity.toEgressType (which would require the
      // provider/user relations to be fully hydrated).
      const { revoked } = await client.revoke({
        id: connection.id,
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        userId: connection.userId,
        providerId: connection.providerId,
      } as Connection);

      return revoked ? 'revoked' : 'failed';
    } catch (error) {
      // revoke() is already best-effort internally, but guard here too so a
      // deletion is never blocked by a provider outage.
      this.logger.error('Connection grant revocation threw; continuing with purge', {
        connectionId: connection.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      return 'failed';
    }
  }

  /**
   * Whether this connection was authorized through CI Portal's OAuth proxy
   * rather than the user's own provider app. The two are told apart the same
   * way `BaseOAuth2Client` decides how to refresh: a `ci.provider_keys` row for
   * this user + provider means the user brought their own app and the tokens
   * on the connection are the provider's; no row means Portal brokered the
   * grant, the connection's `refresh_token` is a Portal-issued proxy token,
   * and — for providers that issue refresh tokens — Portal holds the real one.
   */
  private async isProxiedThroughPortal(connection: ConnectionEntity): Promise<boolean> {
    if (connection.providerId == null || !this.cloudOAuthProxyService.isPortalConfigured()) {
      return false;
    }

    if (this.cloudOAuthProxyService.getProviderNameForId(connection.providerId) == null) {
      return false;
    }

    const ownKeys = await this.providerKeyService.findByProviderId(
      { userId: connection.userId },
      connection.providerId,
    );

    return ownKeys == null;
  }

  /**
   * Ask CI Portal to revoke and delete the credential it holds for this
   * connection. Portal revokes the real provider refresh token upstream and
   * hard-deletes its row; the appliance's own copy is purged by the caller.
   * Best-effort like the direct path: a Portal outage never blocks deletion.
   *
   * Posting the connection's tokens to the provider ourselves would be
   * pointless here — its `refresh_token` is a Portal proxy token the provider
   * has never seen, and the access token dies on its own within the hour.
   *
   * ── Which credential, on an appliance with more than one account ─────────
   *
   * Portal knows this appliance as ONE device, whichever account is signed in,
   * and keeps one credential per (device, provider, provider account). The
   * proxy refresh token names this connection's own grant. The provider
   * account id does not: it names whichever grant this device holds for that
   * account, and `external_id` is not proof the account is the caller's. So:
   *
   * - When another account here has any connection to the same provider, the
   *   id is never sent. Only the token speaks, and with no token there is
   *   nothing of this connection's to revoke. Otherwise one account's
   *   disconnect deleted another account's grant at Portal (and, for Google,
   *   revoked it upstream). Matching on `external_id` would not be enough:
   *   for a grant Portal stored no refresh token for, the id came from the
   *   browser, and the other account's row may hold the id in another form
   *   or not at all (proxied connections made before the id was recorded).
   * - Otherwise the token and the id go together, as before. A newer Portal
   *   matches the token alone when one is sent, so a token that went stale (a
   *   rotation this appliance failed to save) finds nothing; then the id alone
   *   is sent once, which is what clears that row. With no other account on
   *   this provider, any row Portal holds for the id is this account's own or
   *   an orphan.
   *
   * @returns true only when Portal deleted at least one credential and every
   *   upstream revocation it attempted succeeded — so a provider that never
   *   issues refresh tokens (Facebook) reports false, as before, because there
   *   was nothing held anywhere but here.
   */
  /**
   * Revoke with the access token only. The connection's `refresh_token` is a
   * Portal proxy token here — a Portal secret the provider has never seen —
   * and is deliberately withheld from the client.
   */
  private async revokeWithAccessToken(
    client: BaseOAuth2Client,
    connection: ConnectionEntity,
  ): Promise<boolean> {
    try {
      const { revoked } = await client.revoke({
        id: connection.id,
        accessToken: connection.accessToken,
        refreshToken: null,
        userId: connection.userId,
        providerId: connection.providerId,
      } as Connection);

      return revoked;
    } catch (error) {
      this.logger.error('Access-token revocation threw; continuing', {
        connectionId: connection.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      return false;
    }
  }

  private async revokeViaPortal(connection: ConnectionEntity): Promise<'revoked' | 'failed' | 'none'> {
    try {
      const provider = this.cloudOAuthProxyService.getProviderNameForId(connection.providerId!)!;
      const accountId = (await this.providerUsedByAnotherUser(connection)) ? null : connection.externalId;

      let result = await this.cloudOAuthProxyService.revokeToken({
        proxyRefreshToken: connection.refreshToken,
        provider,
        userProviderId: accountId,
      });

      if (result.tokens_deleted === 0 && connection.refreshToken && accountId) {
        result = await this.cloudOAuthProxyService.revokeToken({ provider, userProviderId: accountId });
      }

      if (result.tokens_deleted > 0 && !result.revocation_ok) {
        this.logger.warn('CI Portal deleted the stored credential but the provider refused revocation', {
          connectionId: connection.id,
          provider,
        });
      }

      if (result.tokens_deleted === 0) {
        return 'none';
      }

      return result.revocation_ok ? 'revoked' : 'failed';
    } catch (error) {
      this.logger.error('CI Portal credential revocation failed', {
        connectionId: connection.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      return 'failed';
    }
  }

  /**
   * Whether another account on this appliance has a connection (active or
   * not) to the same provider. Inactive rows count: a paused connection still
   * holds its grant at Portal.
   *
   * Deliberately not narrowed to the same `external_id`: that id is not proof
   * of whose grant Portal holds (see {@link revokeViaPortal}). The cost is the
   * stale-token fallback on an appliance where two accounts use one provider:
   * Portal's row stays, and the grant stays live until it is revoked at the
   * provider.
   *
   * A probe that fails reads as "used". That only costs the id fallback,
   * while the opposite mistake could delete another account's grant.
   */
  private async providerUsedByAnotherUser(connection: ConnectionEntity): Promise<boolean> {
    if (connection.externalId == null || connection.externalId === '' || connection.providerId == null) {
      return false;
    }

    try {
      return await this.connectionRepository.exists({
        where: {
          providerId: connection.providerId,
          userId: Not(connection.userId),
        },
      });
    } catch (error) {
      this.logger.warn('Could not tell whether another account uses this provider; revoking by token only', {
        connectionId: connection.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      return true;
    }
  }

  /**
   * A direct link alone still covers pre-ledger rows. An arrival alone is
   * enough to find a row, but never to override another direct link or an
   * import (whose arrival has a null connection_id). Only the internal plan
   * supplies identifiers. Communications uses text for its direct link.
   */
  private async purgeLedgeredRows(
    manager: EntityManager,
    scoped: ConnectionScopedTable,
    userId: string,
    connectionId: string,
    deletedCounts: Record<string, number>,
    retainedCounts: Record<string, number>,
  ): Promise<void> {
    const { table, recordTable, pkColumn } = scoped;
    const key = `ci.${table}`;
    const directType = table === 'communications' ? 'text' : 'uuid';
    let after: string | null = null;

    for (;;) {
      const rows: Array<{ id: string; keep: boolean }> = await manager.query(
        `SELECT t."${pkColumn}" AS id,
                (t.connection_id IS NOT NULL AND t.connection_id <> $1::${directType}) OR EXISTS (
                  SELECT 1 FROM ci.record_sources rs
                   WHERE rs.user_id = t.user_id AND rs.record_table = '${recordTable}'
                     AND rs.record_id = t."${pkColumn}" AND rs.connection_id IS DISTINCT FROM $1::uuid
                ) AS keep
           FROM "ci"."${table}" t
          WHERE t.user_id = $2
            AND (t.connection_id = $1::${directType} OR t."${pkColumn}" IN (
              SELECT record_id FROM ci.record_sources
               WHERE user_id = $2 AND record_table = '${recordTable}' AND connection_id = $1::uuid
            ))
            AND ($3::uuid IS NULL OR t."${pkColumn}" > $3)
          ORDER BY t."${pkColumn}" LIMIT ${DISCONNECT_BATCH} FOR UPDATE OF t`,
        [connectionId, userId, after],
      );
      if (!rows.length) {
        return;
      }

      const survivors = rows.filter((row) => row.keep).map((row) => row.id);
      if (survivors.length) {
        await manager.query(
          `UPDATE "ci"."${table}" SET "connection_id" = NULL
            WHERE connection_id = $1 AND user_id = $2 AND "${pkColumn}" = ANY($3::uuid[])`,
          [connectionId, userId, survivors],
        );
        await manager.query(
          `UPDATE ci.entities SET properties = properties - 'connection_id'
            WHERE owner_user_id = $2 AND entity_id = ANY($3::uuid[]) AND properties->>'connection_id' = $1`,
          [connectionId, userId, survivors],
        );
        retainedCounts[key] = (retainedCounts[key] ?? 0) + survivors.length;
      }

      const ids = rows.filter((row) => !row.keep).map((row) => row.id);
      if (ids.length) {
        if (table === 'events') {
          await this.prepareEventRemoval(manager, userId, connectionId, ids, deletedCounts);
        }

        if (table === 'events' || table === 'content') {
          await this.queueChangedDays(manager, userId, table, ids);
        }

        await this.deleteCanonicalRows(manager, userId, table, ids, deletedCounts);
      }

      if (rows.length < DISCONNECT_BATCH) {
        return;
      }

      after = rows[rows.length - 1].id;
    }
  }

  /**
   * ci.content.event_id cascades on physical event deletion. The content
   * pass already handled direct arrivals. Detach independently sourced
   * children and explicitly tear down the rest, including their HBPE labels.
   */
  private async prepareEventRemoval(
    manager: EntityManager,
    userId: string,
    connectionId: string,
    eventIds: string[],
    counts: Record<string, number>,
  ): Promise<void> {
    for (;;) {
      const children = await manager.query<Array<{ id: string; user_id: string; keep: boolean }>>(
        `SELECT c.id, c.user_id, c.connection_id IS NOT NULL OR EXISTS (
           SELECT 1 FROM ci.record_sources rs
            WHERE rs.user_id = c.user_id AND rs.record_table = 'content'
              AND rs.record_id = c.id AND rs.connection_id IS DISTINCT FROM $2::uuid
         ) AS keep
           FROM ci.content c WHERE c.event_id = ANY($1::uuid[])
          ORDER BY c.id LIMIT ${DISCONNECT_BATCH} FOR UPDATE OF c`,
        [eventIds, connectionId],
      );
      if (children.some((child) => child.user_id !== userId)) {
        throw new Error('Cannot disconnect an event with content owned by another account');
      }

      const detach = children.filter((child) => child.keep).map((child) => child.id);
      if (detach.length) {
        await manager.query(
          'UPDATE ci.content SET event_id = NULL WHERE id = ANY($1::uuid[]) AND user_id = $2',
          [detach, userId],
        );
      }

      const remove = children.filter((child) => !child.keep).map((child) => child.id);
      if (remove.length) {
        await this.deleteCanonicalRows(manager, userId, 'content', remove, counts);
      }

      if (children.length < DISCONNECT_BATCH) {
        break;
      }
    }
  }

  /**
   * HBPE reads a linked content row for an event's L2 token. The parent
   * may survive this disconnect on independent evidence. Invalidate its
   * day before deleting that content, even when the parent stays put.
   * Children removed by prepareEventRemoval share their parent's day.
   */
  private async queueChangedDays(
    manager: EntityManager,
    userId: string,
    table: 'events' | 'content',
    ids: string[],
  ): Promise<void> {
    const isContent = table === 'content';
    // The nightly drain acknowledges a specific queued_at. Even a repeat
    // within this transaction must be distinguishable from a prior request.
    await manager.query(
      `INSERT INTO hbpe.reserialize_days AS q (user_id, date, reason)
       SELECT DISTINCT e.user_id, (e.start_time AT TIME ZONE 'UTC')::date, 'event_changed'
         FROM ci.events e
         ${isContent ? 'JOIN ci.content c ON c.event_id = e.event_id AND c.user_id = e.user_id' : ''}
        WHERE e.user_id = $2 AND ${isContent ? 'c.id' : 'e.event_id'} = ANY($1::uuid[]) AND e.start_time IS NOT NULL
        ORDER BY 1, 2
       ON CONFLICT (user_id, date) DO UPDATE SET
         reason = EXCLUDED.reason,
         queued_at = GREATEST(clock_timestamp(), q.queued_at + interval '1 microsecond')`,
      [ids, userId],
    );
  }

  /**
   * Membership FKs check IDs but do not establish ownership. The parent
   * records are already locked. Keep memberships and their clusters stable
   * while clearHbpeLinks deletes assignments and adjusts member counts.
   */
  private async checkHbpeOwners(
    manager: EntityManager,
    userId: string,
    table: 'events' | 'content',
    ids: string[],
  ): Promise<void> {
    const [labels, clusters, key] =
      table === 'events'
        ? ['l1_event_cluster', 'l1_clusters', 'event_id']
        : ['l2_content_cluster', 'l2_clusters', 'content_id'];
    const memberships = await manager.query<Array<{ owned: boolean }>>(
      `SELECT c.user_id = $2 AS owned
         FROM hbpe.${labels} l JOIN hbpe.${clusters} c ON c.cluster_id = l.cluster_id
        WHERE l.${key} = ANY($1::uuid[])
        ORDER BY c.cluster_id, l.${key} FOR UPDATE OF l, c`,
      [ids, userId],
    );
    if (memberships.some((row) => !row.owned)) {
      throw new Error('Cannot disconnect a record with HBPE links owned by another account');
    }

    if (table === 'content') {
      const contexts = await manager.query<Array<{ owned: boolean }>>(
        `SELECT user_id = $2 AS owned FROM hbpe.content_context
          WHERE content_id = ANY($1::uuid[]) ORDER BY content_id FOR UPDATE`,
        [ids, userId],
      );
      if (contexts.some((row) => !row.owned)) {
        throw new Error('Cannot disconnect a record with HBPE links owned by another account');
      }
    }
  }

  private async deleteCanonicalRows(
    manager: EntityManager,
    userId: string,
    table: string,
    ids: string[],
    counts: Record<string, number>,
  ): Promise<void> {
    if (table === 'events' || table === 'content') {
      await this.checkHbpeOwners(manager, userId, table, ids);
      await clearHbpeLinks(manager, table === 'events' ? 'ci.events' : 'ci.content', ids);
    }

    const pk = table === 'events' ? 'event_id' : 'id';
    const deleted = await manager.query(
      `DELETE FROM "ci"."${table}" WHERE "${pk}" = ANY($1::uuid[]) AND user_id = $2`,
      [ids, userId],
    );
    if (affectedRows(deleted) !== ids.length) {
      throw new Error('Disconnect lost a locked record');
    }

    countDeleted(counts, `ci.${table}`, deleted);

    const kind = table === 'events' ? 'Event' : table === 'content' ? 'Content' : 'Communication';
    if (kind !== 'Content') {
      countDeleted(
        counts,
        'ci.identifier_claims',
        await manager.query(
          `DELETE FROM ci.identifier_claims
          WHERE owner_user_id = $2 AND subject_type = $3 AND subject_id = ANY($1::uuid[])`,
          [ids, userId, kind.toLowerCase()],
        ),
      );
    }

    await this.deleteOwnedSearchRows(manager, userId, kind.toLowerCase(), ids, counts);
    await this.deleteOwnedGraph(manager, userId, kind, ids, counts);
  }

  /**
   * A cloud connection owns only the pointers it wrote. Lock
   * descendants before allowing the file and chunk FKs to cascade. A variant
   * with another direct source stays with that source and keeps its subtree.
   */
  private async purgeConnectionFiles(
    manager: EntityManager,
    userId: string,
    connectionId: string,
    counts: Record<string, number>,
  ): Promise<void> {
    for (;;) {
      const roots = await manager.query<Array<{ id: string }>>(
        `SELECT id FROM ci.files WHERE user_id = $2 AND connection_id = $1
           ORDER BY id LIMIT ${DISCONNECT_BATCH} FOR UPDATE`,
        [connectionId, userId],
      );
      if (!roots.length) {
        return;
      }

      const fileIds = roots.map((row) => row.id);
      const tree = async () => (await lockFiles(manager, userId, { fileIds })).map((row) => row.id);
      let ids = await tree();
      const detached = await manager.query(
        `WITH RECURSIVE owned AS (
           SELECT id FROM ci.files WHERE id = ANY($1::uuid[]) AND user_id = $2
           UNION
           SELECT c.id FROM ci.files c JOIN owned p ON c.parent_id = p.id
            WHERE c.user_id = $2 AND (c.connection_id IS NULL OR c.connection_id = $3)
         )
         UPDATE ci.files SET parent_id = NULL
          WHERE parent_id IN (SELECT id FROM owned) AND user_id = $2 AND connection_id <> $3`,
        [fileIds, userId, connectionId],
      );
      if (affectedRows(detached)) {
        ids = await tree();
      }

      const conflict = await manager.query(
        `SELECT 1 FROM ci.files WHERE parent_id = ANY($1::uuid[]) AND user_id IS DISTINCT FROM $2
         UNION ALL
         SELECT 1 FROM ci.file_chunks WHERE file_id = ANY($1::uuid[]) AND user_id IS DISTINCT FROM $2
         LIMIT 1`,
        [ids, userId],
      );
      if (conflict.length) {
        throw new Error('Cannot disconnect a file with derivatives owned by another account');
      }

      const trail = await readFileTrail(manager, userId, ids);
      if (trail.chunkIds.length) {
        // Bound the cascade to exactly the owner's locked files. A racing
        // change of chunk ownership must abort before a parent is deleted.
        const chunks = await manager.query(
          'DELETE FROM ci.file_chunks WHERE file_id = ANY($1::uuid[]) AND user_id = $2',
          [ids, userId],
        );
        if (affectedRows(chunks) !== trail.chunkIds.length) {
          throw new Error('Disconnect lost a file chunk');
        }

        countDeleted(counts, 'ci.file_chunks', chunks);
      }

      await this.deleteOwnedSearchRows(manager, userId, 'file', ids, counts);
      await this.deleteOwnedSearchRows(manager, userId, 'file-chunk', trail.chunkIds, counts);
      await this.deleteOwnedGraph(
        manager,
        userId,
        'File',
        trail.nodes.map((node) => node.entity_id),
        counts,
      );
      const deleted = await manager.query(
        `DELETE FROM ci.files WHERE id = ANY($1::uuid[]) AND user_id = $2
          AND (connection_id IS NULL OR connection_id = $3)`,
        [ids, userId, connectionId],
      );
      if (affectedRows(deleted) !== ids.length) {
        throw new Error('Disconnect lost a locked file');
      }

      countDeleted(counts, 'ci.files', deleted);
      if (roots.length < DISCONNECT_BATCH) {
        return;
      }
    }
  }

  private async deleteOwnedSearchRows(
    manager: EntityManager,
    userId: string,
    kind: string,
    ids: string[],
    counts: Record<string, number>,
  ): Promise<void> {
    if (!ids.length) {
      return;
    }

    // Skips have no user_id. The kind and the locked, owner-checked primary
    // keys together identify exactly the rows being removed by this purge.
    countDeleted(
      counts,
      'ci_search.index_skips',
      await manager.query(
        'DELETE FROM ci_search.index_skips WHERE entity_type = $2 AND entity_id = ANY($1::uuid[])',
        [ids, kind],
      ),
    );

    for (const table of ['embeddings', 'vectors']) {
      countDeleted(
        counts,
        `ci_search.${table}`,
        await manager.query(
          `DELETE FROM ci_search.${table} WHERE user_id = $2 AND entity_type = $3 AND entity_id = ANY($1::uuid[])`,
          [ids, userId, kind],
        ),
      );
    }
  }

  /**
   * Graph-only rows carry a connection marker rather than a ledger entry.
   * Never follow that marker into a canonical record: only the final-source
   * checks above can remove a Communication, Content, Event or File.
   */
  private async purgeConnectionGraph(
    manager: EntityManager,
    userId: string,
    connectionId: string,
    counts: Record<string, number>,
  ): Promise<void> {
    for (const [table, pk, kind] of [
      ['relationships', 'relationship_id', 'relationship'],
      ['entities', 'entity_id', 'entity'],
    ] as const) {
      let after: string | null = null;

      for (;;) {
        const removed: [Array<{ id: string }>, number] = await manager.query(
          `DELETE FROM "ci"."${table}"
            WHERE owner_user_id = $1 AND "${pk}" IN (
              SELECT "${pk}" FROM "ci"."${table}"
               WHERE owner_user_id = $1 AND properties->>'connection_id' = $2
                 ${table === 'entities' ? "AND entity_type NOT IN ('Communication', 'Content', 'Event', 'File')" : ''}
                 AND ($3::uuid IS NULL OR "${pk}" > $3)
               ORDER BY "${pk}" LIMIT ${DISCONNECT_BATCH} FOR UPDATE
            )
            RETURNING "${pk}" AS id`,
          [userId, connectionId, after],
        );
        const ids = removed[0].map((row) => row.id);
        if (!ids.length) {
          break;
        }

        countDeleted(counts, `ci.${table}`, removed);
        if (table === 'entities') {
          // A person the connection brought may be named by what another source still holds.
          await releaseIdentifiers(manager, ids, PERSON_REFERENCES);
          await manager.query(
            'UPDATE ci.communications SET from_entity_id = NULL WHERE user_id = $1 AND from_entity_id = ANY($2::uuid[])',
            [userId, ids],
          );
          await manager.query(
            `UPDATE ci.communications
                SET to_entity_ids = ARRAY(SELECT x FROM unnest(to_entity_ids) AS x WHERE x <> ALL($2::uuid[]))
              WHERE user_id = $1 AND to_entity_ids && $2::uuid[]`,
            [userId, ids],
          );
        }

        // GraphDeltaWriter history outlives its subjects. A separate statement
        // also sees any tombstones produced by a legacy AFTER DELETE trigger.
        countDeleted(
          counts,
          'ci.graph_deltas',
          await manager.query(
            `DELETE FROM ci.graph_deltas WHERE owner_user_id = $1
              AND node_type = $2 AND "${pk}" = ANY($3::uuid[])`,
            [userId, kind, ids],
          ),
        );
        if (ids.length < DISCONNECT_BATCH) {
          break;
        }

        // RETURNING is unordered. Canonical UUID text sorts in UUID byte order.
        after = ids.sort()[ids.length - 1];
      }
    }
  }

  /** The detail FK does not remove the graph node, its edges or their change history. */
  private async deleteOwnedGraph(
    manager: EntityManager,
    userId: string,
    kind: string,
    ids: string[],
    counts: Record<string, number>,
  ): Promise<void> {
    if (!ids.length) {
      return;
    }

    const edges = await manager.query<[Array<{ relationship_id: string }>, number]>(
      `DELETE FROM ci.relationships WHERE owner_user_id = $2
        AND (from_entity_id = ANY($1::uuid[]) OR to_entity_id = ANY($1::uuid[]))
        RETURNING relationship_id`,
      [ids, userId],
    );
    countDeleted(counts, 'ci.relationships', edges);
    countDeleted(
      counts,
      'ci.entities',
      await manager.query(
        'DELETE FROM ci.entities WHERE entity_id = ANY($1::uuid[]) AND owner_user_id = $2 AND entity_type = $3',
        [ids, userId, kind],
      ),
    );
    // Historical deltas can retain old titles even after their subjects are gone.
    countDeleted(
      counts,
      'ci.graph_deltas',
      await manager.query(
        `DELETE FROM ci.graph_deltas WHERE owner_user_id = $2
        AND (entity_id = ANY($1::uuid[]) OR relationship_id = ANY($3::uuid[]))`,
        [ids, userId, edges[0].map((edge) => edge.relationship_id)],
      ),
    );
  }

  /**
   * Reap search-index rows (ci_search.embeddings / vectors) whose source row no
   * longer exists. We already delete each user's own index rows by user_id in the
   * plan; this catches rows keyed only by (entity_type, entity_id) whose backing
   * ci.* row we removed. Best-effort — logged, never fatal to the deletion.
   */
  async cleanupSearchIndex(): Promise<void> {
    try {
      await this.orphanCleanupService.cleanOrphans();
    } catch (error) {
      this.logger.error('Search-index orphan cleanup after deletion failed (non-fatal)', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  /** Append the audit row, through `within` when given so it commits only with what it records. */
  private async writeAudit(
    data: {
      subjectUserId: string;
      requestedByUserId: string;
      scope: 'connection' | 'account';
      connectionId: string | null;
      providerId: string | null;
      tokenRevoked: boolean | null;
      revocations?: RevocationSummary;
      deletedCounts: Record<string, number>;
      totalDeleted: number;
      status?: 'started' | 'completed' | 'failed';
      error?: string | null;
    },
    within?: EntityManager,
  ): Promise<string> {
    const record = this.auditRepository.create({
      id: uuidv7(),
      subjectUserId: data.subjectUserId,
      requestedByUserId: data.requestedByUserId,
      scope: data.scope,
      connectionId: data.connectionId,
      providerId: data.providerId,
      tokenRevoked: data.tokenRevoked,
      revocations: data.revocations ?? null,
      deletedCounts: data.deletedCounts,
      totalDeleted: data.totalDeleted,
      status: data.status ?? 'completed',
      error: data.error ?? null,
    });

    const saved = within ? await within.save(record) : await this.auditRepository.save(record);

    return saved.id;
  }
}

const DISCONNECT_BATCH = 1000;

/**
 * Where {@link DataDeletionService.purgeDeletedConnections} looks for rows that
 * name a deleted connection: what `purgeConnectionRows` deletes from.
 */
const CONNECTION_MARKS: ReadonlyArray<{ from: string; column: string }> = [
  ...CONNECTION_SCOPED_TABLES.map(({ schema, table, connectionColumn }) => ({
    from: `"${schema}"."${table}"`,
    column: `"${connectionColumn}"`,
  })),
  { from: 'ci.record_sources', column: 'connection_id' },
  { from: 'ci.relationships', column: "properties->>'connection_id'" },
  // As in the purge, a record's own node goes with the record and not by its marker.
  {
    from: `(SELECT properties FROM ci.entities
             WHERE entity_type NOT IN ('Communication', 'Content', 'Event', 'File')) AS nodes`,
    column: "properties->>'connection_id'",
  },
];

/**
 * What v2026.8.26 kept when it deleted a connection and every later release
 * deletes. An audit row that counts one of them is of a deletion that covered it.
 */
const COVERED = ['ci.content', 'ci.events'];

function countDeleted(counts: Record<string, number>, table: string, result: unknown): void {
  const count = affectedRows(result);
  if (count > 0) {
    counts[table] = (counts[table] ?? 0) + count;
  }
}

/** Sum the values of a per-table count map. */
function sumCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, n) => sum + n, 0);
}

/**
 * Normalise the affected-row count from a node-postgres DELETE, which TypeORM
 * surfaces as `[rows, affectedCount]`.
 */
function affectedRows(result: unknown): number {
  if (Array.isArray(result) && typeof result[1] === 'number') {
    return result[1];
  }

  return 0;
}

/** `work`, or a rejection once `ms` have passed without it settling. */
function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** What `work` resolves to, or `null` once `ms` have passed; `work` itself carries on. */
function waitAtMost<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;

  return Promise.race([
    work,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** A second purge attempt's outcome, with what the first attempt already removed counted in. */
function mergeOutcomes(first: AccountPurgeOutcome, second: AccountPurgeOutcome): AccountPurgeOutcome {
  const add = (a: Record<string, number>, b: Record<string, number>) => {
    const sum = { ...a };
    for (const [table, count] of Object.entries(b)) {
      sum[table] = (sum[table] ?? 0) + count;
    }

    return sum;
  };

  return {
    ...second,
    deletedRows: add(first.deletedRows, second.deletedRows),
    detachedRows: add(first.detachedRows, second.detachedRows),
    deletedObjects: first.deletedObjects + second.deletedObjects,
  };
}
