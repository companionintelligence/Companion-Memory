import { setTimeout as wait } from 'node:timers/promises';

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { type Connection, ConnectionEntity, ConnectionRenewalService } from '@ci/domains/connections';

import { CloudDownloadDeferred } from './CloudDownloadBudget';

/** Only repeat an idempotent read. Leave long waits and a second refusal to the scheduler. */
@Injectable()
export class CloudFileRequest {
  private readonly refreshing = new Map<string, Promise<Connection>>();

  constructor(
    @InjectRepository(ConnectionEntity) private readonly connections: Repository<ConnectionEntity>,
    private readonly renewal: ConnectionRenewalService,
  ) {}

  async fetch(connection: Connection, read: (account: Connection) => Promise<Response>): Promise<Response> {
    const response = await read(connection);
    if (response.status === 429) {
      const header = response.headers?.get('retry-after')?.trim();
      if (!header || !/^\d+$/.test(header) || Number(header) > 5) {
        return response;
      }

      await response.body?.cancel().catch(() => undefined);
      await wait(Math.max(1, Number(header)) * 1000);

      return read(await this.current(connection));
    }

    if (response.status !== 401) {
      return response;
    }

    await response.body?.cancel().catch(() => undefined);

    // Parallel range reads and media downloads may share an expired grant.
    const key = JSON.stringify([
      connection.userId,
      connection.providerId,
      connection.id,
      connection.externalId,
    ]);
    let pending = this.refreshing.get(key);
    if (!pending) {
      pending = this.renew(connection).finally(() => this.refreshing.delete(key));
      this.refreshing.set(key, pending);
    }

    return read(await pending);
  }

  private async current(connection: Connection): Promise<Connection> {
    try {
      const row = await this.connections
        .createQueryBuilder('c')
        .leftJoinAndSelect('c.provider', 'provider')
        .where('c.id = :id AND c.user_id = :owner AND c.provider_id = :providerId', {
          id: connection.id,
          owner: connection.userId,
          providerId: connection.providerId,
        })
        .andWhere('c.active AND NOT c.needs_reauth AND c.revocation_pending_at IS NULL')
        .getOne();
      if (row && row.externalId === connection.externalId && row.accessToken) {
        return ConnectionEntity.toEgressType(row);
      }
    } catch {
      // A connectivity or decryption failure must also keep the cursor in place.
    }

    throw new CloudDownloadDeferred('Cloud download deferred until the account is available');
  }

  private async renew(connection: Connection): Promise<Connection> {
    const account = await this.current(connection);
    if (account.accessToken !== connection.accessToken) {
      return account;
    }

    if (!account.refreshToken) {
      throw new CloudDownloadDeferred('Cloud download needs authorization');
    }

    try {
      await this.renewal.renew(account);

      // Read again: the account may have been paused, or signed in to as another one, meanwhile.
      return await this.current(connection);
    } catch (error) {
      throw new CloudDownloadDeferred('Cloud download deferred after authorization expired', {
        cause: error,
      });
    }
  }
}
