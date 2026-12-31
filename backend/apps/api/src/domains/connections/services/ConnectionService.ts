import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, IsNull, MoreThan, Repository } from 'typeorm';
import { v7 as uuid7 } from 'uuid';

import { SYSTEM_USER, UserServiceContext, type ServiceContext } from '@ci/common/context';

import { ConnectionEntity, type Connection } from '../entities/ConnectionEntity';
import type { CreateConnectionDto, UpdateConnectionDto } from '../types';

import { connectionCoverage } from './connectionCoverage';

// A retained OAuth grant and an explicit pause are distinct from an
// abandoned authorization, a deleted grant and pending account erasure.
const retained = `c.revocation_pending_at IS NULL AND NULLIF(c.access_token, '') IS NOT NULL
  AND p.id = c.provider_id AND p.auth_type = 'oauth2'`;
const eligible = `NOT c.needs_reauth
  AND (NULLIF(c.refresh_token, '') IS NOT NULL OR c.token_expiry > clock_timestamp())`;
const noDuplicate = `NOT EXISTS (
  SELECT 1 FROM ci.connections other
  WHERE other.user_id = c.user_id AND other.provider_id = c.provider_id AND other.id <> c.id
    AND other.active AND (c.external_id IS NULL OR other.external_id IS NULL OR other.external_id = c.external_id)
)`;

export interface SyncControlRow {
  id: string;
  name: string | null;
  accountLabel: string | null;
  providerId: string;
  providerName: string;
  pausedAt: Date | null;
  canResume: boolean;
  activeEndpoints: string[];
}

@Injectable()
export class ConnectionService {
  constructor(
    @InjectRepository(ConnectionEntity)
    private readonly connectionRepository: Repository<ConnectionEntity>,
  ) {}

  async create(context: UserServiceContext, data: CreateConnectionDto): Promise<Connection> {
    const { providerId, ...rest } = data;

    const sanitizedData = {
      ...rest,
    };

    const instance = this.connectionRepository.create({
      ...sanitizedData,
      id: uuid7(),
      active: false,
      user: {
        id: context.userId,
      },
      provider: {
        id: providerId,
      },
      activeEndpoints: data.endpoints || [],
    });

    const entity = await this.connectionRepository.save(instance);

    // We reload the entity to ensure relations are loaded. Otherwise we
    // we encounter an error serializing this since we only have the provider
    // id at this point.
    const reloadedEntity = await this.findById(context, entity.id);

    if (!reloadedEntity) {
      throw new Error('Failed to reload connection after creation');
    }

    return reloadedEntity;
  }

  async findAll(context: ServiceContext): Promise<Connection[]> {
    const entities = await this.connectionRepository.find({
      where: {
        ...(context.userId !== SYSTEM_USER && {
          user: {
            id: context.userId,
          },
        }),
        active: true,
      },
      relations: { provider: true },
    });

    return entities.map((entity) => ConnectionEntity.toEgressType(entity));
  }

  async coverage(context: UserServiceContext) {
    return connectionCoverage(this.connectionRepository.manager, context);
  }

  /** Read cached labels only. Paused accounts must never refresh OAuth or contact the provider here. */
  async syncControls(context: UserServiceContext) {
    const rows = await this.connectionRepository.manager.query<SyncControlRow[]>(
      `SELECT c.id, c.name, c.account_label AS "accountLabel", c.provider_id AS "providerId",
        p.name AS "providerName", c.sync_paused_at AS "pausedAt", c.active_endpoints AS "activeEndpoints",
        COALESCE((${eligible}) AND ${noDuplicate}, false) AS "canResume"
       FROM ci.connections c JOIN ci.providers p ON p.id = c.provider_id
       WHERE c.user_id = $1 AND ${retained}
         AND ((c.active AND ${eligible}) OR (NOT c.active AND c.sync_paused_at IS NOT NULL))
       ORDER BY p.name, c.account_label, c.id`,
      [context.userId],
    );

    return {
      pausable: rows.filter((row) => !row.pausedAt).map((row) => row.id),
      paused: rows.filter((row) => row.pausedAt),
    };
  }

  async setSyncPaused(context: UserServiceContext, id: string, paused: boolean) {
    // Recheck ownership, authorization and the current state at the write.
    // Keep the cursor, grants, selected scopes and import history unchanged.
    const [rows] = await this.connectionRepository.manager.query(
      `UPDATE ci.connections c SET active = $3, updated_at = now(),
          sync_paused_at = CASE WHEN $3 THEN NULL ELSE clock_timestamp() END
       FROM ci.providers p
       WHERE c.id = $1 AND c.user_id = $2 AND ${retained} AND ${eligible}
       AND ${paused ? 'c.active AND c.sync_paused_at IS NULL' : 'NOT c.active AND c.sync_paused_at IS NOT NULL AND ' + noDuplicate}
       RETURNING c.id`,
      [id, context.userId, !paused],
    );
    if (!rows.length) {
      throw new ConflictException('Sync state or authorization changed. Refresh this account.');
    }

    return { id, paused };
  }

  async findByIds(context: ServiceContext, ids: string[]): Promise<(Connection | null)[]> {
    const entities = await this.connectionRepository.find({
      where: {
        id: In(ids),
        ...(context.userId !== SYSTEM_USER && {
          user: {
            id: context.userId,
          },
        }),
      },
      relations: { provider: true },
    });

    const map = new Map(entities.map((entity) => [entity.id, ConnectionEntity.toEgressType(entity)]));

    return ids.map((id) => map.get(id) ?? null);
  }

  async findById(context: ServiceContext, id: string): Promise<Connection | null> {
    const entity = await this.connectionRepository.findOne({
      where: {
        id,
        ...(context.userId !== SYSTEM_USER && {
          user: {
            id: context.userId,
          },
        }),
      },
      relations: { provider: true },
    });

    return entity ? ConnectionEntity.toEgressType(entity) : null;
  }

  async update(context: ServiceContext, id: string, data: UpdateConnectionDto): Promise<Connection | null> {
    const { syncState, endpoints, ...rest } = data;

    const currentConnection = await this.findById(context, id);
    if (!currentConnection) {
      return null;
    }

    //If endpoints are being updated, check if there are any new scopes that require reauth.
    //If so, set needsReauth to true.
    //If not, preserve the existing needsReauth value, as if we previously indicated we needed
    //reauth, we might still need it, even after multiple updates.
    //Only if there are no endpoints sent as part of the update should we use the needsReauth value
    //sent as part of the update.
    const newScopes = endpoints
      ? endpoints.some((endpoint) => currentConnection.activeEndpoints.indexOf(endpoint) === -1)
      : false;
    const needsReauth =
      currentConnection.provider!.authType === 'openid'
        ? false
        : endpoints
          ? newScopes
            ? true
            : currentConnection.needsReauth
          : rest.needsReauth;
    const result = await this.connectionRepository.update(
      {
        id,
        ...(rest.active === true && { syncPausedAt: IsNull() }),
        ...(context.userId !== SYSTEM_USER && {
          user: {
            id: context.userId,
          },
        }),
      },
      {
        ...rest,
        activeEndpoints: endpoints,
        needsReauth,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        syncState: syncState as any, // TypeORM will handle JSON serialization
      },
    );

    if (result.affected === 0) {
      return null;
    }

    return this.findById(context, id);
  }

  /**
   * Keep the redirect_uri a connection's OAuth authorization was sent with, for the code exchange
   * that completes it ({@link Connection.oauthRedirectUri}).
   */
  async setOAuthRedirectUri(context: UserServiceContext, id: string, redirectUri: string): Promise<void> {
    await this.connectionRepository.update(
      { id, user: { id: context.userId } },
      { oauthRedirectUri: redirectUri },
    );
  }

  /**
   * Whether an account other than `userId` has a connection (active or not) to the provider
   * account `externalId` on `providerId`.
   *
   * For connectors where the provider account is a shared resource of the appliance rather than
   * something each user signs in to: one signal-cli service can hold several numbers, and each
   * number's messages belong to one person. Not scoped to the caller on purpose; it answers a
   * yes/no about other accounts and returns nothing of theirs.
   */
  async externalAccountHeldByAnotherUser(
    userId: string,
    providerId: string,
    externalId: string,
  ): Promise<boolean> {
    return this.connectionRepository.exists({
      where: { providerId, externalId, userId: Not(userId) },
    });
  }

  async remove(context: ServiceContext, id: string): Promise<boolean> {
    const result = await this.connectionRepository.update(
      {
        id,
        ...(context.userId !== SYSTEM_USER && {
          user: {
            id: context.userId,
          },
        }),
      },
      {
        active: false,
        syncPausedAt: null,
      },
    );

    if (result.affected === 0) {
      throw new NotFoundException();
    }

    return true;
  }

  /**
   * Mark the connections whose access token ran out and that have no refresh token to renew it with
   * (Facebook). {@link findActiveConnections} leaves them out, so nothing would ever say that they
   * need a new sign-in.
   */
  async markExpiredSignIns(): Promise<void> {
    await this.connectionRepository.query(
      `UPDATE ci.connections c SET needs_reauth = true, updated_at = clock_timestamp()
         FROM ci.providers p
        WHERE p.id = c.provider_id AND p.auth_type = 'oauth2'
          AND c.active AND NOT c.needs_reauth
          AND c.access_token IS NOT NULL AND c.refresh_token IS NULL
          AND c.token_expiry <= clock_timestamp()`,
    );
  }

  async findActiveConnections() {
    const entities = await this.connectionRepository.find({
      where: [
        {
          active: true,
          accessToken: Not(IsNull()), // Must have an access token
          refreshToken: IsNull(), // No refresh token
          tokenExpiry: MoreThan(new Date()), // Token must not be expired
          provider: { id: Not(IsNull()) }, // Must have a valid provider
          needsReauth: false, // Must not require reauth
        },
        {
          active: true,
          accessToken: Not(IsNull()), // Must have an access token
          refreshToken: Not(IsNull()), //If there's a refresh token, then an expired access token can be refreshed
          provider: { id: Not(IsNull()) }, // Must have a valid provider
          needsReauth: false, // Must not require reauth
        },
        {
          active: true,
          accessToken: Not(IsNull()),
          provider: {
            id: Not(IsNull()),
            authType: 'openid',
          },
        },
      ],
      relations: { user: true, provider: true },
    });

    return entities.map((entity) => ({
      connection: ConnectionEntity.toEgressType(entity),
      lastSyncedAt: entity.syncState?.lastSyncedAt ? new Date(entity.syncState.lastSyncedAt as string) : null,
    }));
  }

  async search(context: ServiceContext, filters: Partial<Connection>): Promise<Connection[]> {
    const whereClause: Record<string, unknown> = {
      ...filters,
      ...(context.userId !== SYSTEM_USER && {
        user: {
          id: context.userId,
        },
      }),
    };

    const entities = await this.connectionRepository.find({
      where: whereClause,
      relations: { provider: true },
    });

    return entities.map((entity) => ConnectionEntity.toEgressType(entity));
  }
}
