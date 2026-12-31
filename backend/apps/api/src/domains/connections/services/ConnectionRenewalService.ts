import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';

import { LoggerService } from '@ci/common/logging';

import { ClientFactory } from '../clients/ClientFactory';
import type { TokenExchange } from '../clients/types';
import { ConnectionEntity, type Connection } from '../entities/ConnectionEntity';
import { SignInEndedError } from '../utils/signInEnded';

/**
 * Renews a connection's access token, and marks the connection when its sign-in is over. Everything
 * that renews a stored connection goes through here.
 *
 * ⚠ ONE RENEWAL PER CONNECTION AT A TIME. CI Portal (and several services) replace the refresh token
 * on every use, so of two renewals with the same token the second is refused, exactly as a dead
 * sign-in is. A sync, a mail attachment and a page view can all find the token expired in the same
 * second, and in two processes (`CI_ROLE=worker`), so the turn is an advisory lock in Postgres. The
 * in-process map in front of it keeps each process to one waiting database connection per renewal.
 *
 * Whoever waited reads the row again and takes the token the first one saved. A refusal under the
 * lock is therefore about the stored token, not about one that was replaced a moment ago.
 */
@Injectable()
export class ConnectionRenewalService {
  private readonly renewing = new Map<string, Promise<Connection>>();

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly clients: ClientFactory,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(ConnectionRenewalService.name);
  }

  /**
   * The connection with an access token newer than the one on `connection`.
   *
   * @throws {SignInEndedError} when only a new sign-in can help; the connection is marked by then.
   * Any other error is a failure that may pass, and changes nothing.
   */
  async renew(connection: Connection): Promise<Connection> {
    const key = `${connection.id}:${connection.accessToken ?? ''}`;
    let pending = this.renewing.get(key);

    if (!pending) {
      pending = this.renewInTurn(connection).finally(() => this.renewing.delete(key));
      this.renewing.set(key, pending);
    }

    return pending;
  }

  private async renewInTurn(connection: Connection): Promise<Connection> {
    const outcome = await this.db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('ci.connection_renewal'), hashtext($1))", [
        connection.id,
      ]);

      const stored = await this.read(tx, connection);

      // Renewed, or signed in to again, while this one waited.
      if (stored.accessToken && stored.accessToken !== connection.accessToken) {
        return stored;
      }

      let renewed: TokenExchange;
      try {
        renewed = await this.clients.getClientByProviderId(stored.providerId).refreshAccessToken(stored);
      } catch (error) {
        if (!(error instanceof SignInEndedError)) {
          throw error;
        }

        // Returned, not thrown: a throw would roll the mark back.
        return (await this.replace(tx, stored, { needsReauth: true })) ? error : this.read(tx, stored);
      }

      if (!renewed.accessToken) {
        throw new Error('The service answered the renewal without an access token');
      }

      // Some services answer a null refresh token, meaning "keep yours".
      const { refreshToken, ...rest } = renewed;
      await this.replace(tx, stored, refreshToken == null ? rest : renewed);

      return this.read(tx, stored);
    });

    if (outcome instanceof SignInEndedError) {
      this.logger.warn('A connection needs a new sign-in', {
        connectionId: connection.id,
        reason: outcome.message,
      });

      throw outcome;
    }

    return outcome;
  }

  private async read(tx: EntityManager, { id, userId }: Connection): Promise<Connection> {
    const row = await tx.findOne(ConnectionEntity, { where: { id, userId }, relations: { provider: true } });

    if (!row) {
      throw new Error('The connection no longer exists');
    }

    return ConnectionEntity.toEgressType(row);
  }

  /**
   * Write `change` if the row still holds the refresh token that was used. A new sign-in does not
   * wait for the lock above, and what it stored must win. The tokens are encrypted with a fresh IV
   * each time, so they are compared here, under a row lock, and not in SQL.
   */
  private async replace(
    tx: EntityManager,
    used: Connection,
    change: Partial<TokenExchange> & { needsReauth?: boolean },
  ): Promise<boolean> {
    const row = await tx.findOne(ConnectionEntity, {
      where: { id: used.id, userId: used.userId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!row || row.refreshToken !== used.refreshToken) {
      return false;
    }

    await tx.update(ConnectionEntity, { id: used.id, userId: used.userId }, change);

    return true;
  }
}
