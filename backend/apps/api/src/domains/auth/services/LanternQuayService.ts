import { createHash, randomBytes } from 'node:crypto';

import {
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DataSource } from 'typeorm';

import type { LanternQuayCheckpointEntity, LanternQuayGrantEntity } from '../entities/LanternQuayEntity';
import { lanternQuayCheckpoint, type LanternQuayOperation } from '../lanternQuay';

function digest(token: string) {
  return createHash('sha256').update(token).digest();
}

@Injectable()
export class LanternQuayService {
  constructor(private readonly db: DataSource) {}

  // Use the transaction's PostgreSQL client directly. TypeORM's optional
  // query logger includes bound parameters, even on a successful write.
  // Database errors may also contain parameters and must stay private.
  private async transact<T>(work: (client: PoolClient) => Promise<T>) {
    try {
      return await this.db.transaction(async ({ queryRunner }) => {
        if (!queryRunner) {
          throw new ServiceUnavailableException();
        }

        return work(await queryRunner.connect());
      });
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }

      throw new ServiceUnavailableException('Companion Memory is temporarily unavailable.');
    }
  }

  approve(userId: string, sessionId: string) {
    const token = randomBytes(32).toString('base64url');

    return this.transact(async (tx) => {
      await tx.query('DELETE FROM ci.lantern_quay_grants WHERE session_id = $1 AND expires_at <= now()', [
        sessionId,
      ]);
      const {
        rows: [grant],
      } = await tx.query<Pick<LanternQuayGrantEntity, 'expires_at'>>(
        `INSERT INTO ci.lantern_quay_grants (token_hash, session_id, expires_at)
         SELECT $1, s.id, LEAST(s.expires_at, now() + interval '8 hours')
         FROM ci.sessions s JOIN ci.users u ON u.id = s.user_id
         WHERE s.id = $2 AND s.user_id = $3 AND u.deleted_at IS NULL AND s.expires_at > now()
         RETURNING expires_at`,
        [digest(token), sessionId, userId],
      );
      if (!grant) {
        throw new UnauthorizedException();
      }

      return { token, expiresAt: grant.expires_at.getTime() };
    });
  }

  sync(token: string, command: LanternQuayOperation) {
    const hash = digest(token);

    return this.transact(async (tx) => {
      if (command.op === 'disconnect') {
        const revoked = await tx.query('DELETE FROM ci.lantern_quay_grants WHERE token_hash = $1', [hash]);
        if (!revoked.rowCount) {
          throw new UnauthorizedException();
        }

        return { disconnected: true };
      }

      // Keep permission live through the transaction. A grant revocation,
      // logout or account deletion cannot race a write past the check.
      const {
        rows: [owner],
      } = await tx.query<{ user_id: string }>(
        `SELECT s.user_id FROM ci.lantern_quay_grants g
         JOIN ci.sessions s ON s.id = g.session_id JOIN ci.users u ON u.id = s.user_id
         WHERE g.token_hash = $1 AND g.expires_at > now() AND s.expires_at > now()
           AND u.deleted_at IS NULL FOR SHARE OF g, s, u`,
        [hash],
      );
      if (!owner) {
        throw new UnauthorizedException();
      }

      if (command.op === 'load') {
        const {
          rows: [row],
        } = await tx.query<Pick<LanternQuayCheckpointEntity, 'revision' | 'checkpoint'>>(
          'SELECT revision, checkpoint FROM ci.lantern_quay_checkpoints WHERE user_id = $1',
          [owner.user_id],
        );

        // A restored account archive can contain data from another version.
        // Don't send unrecognized fields or treat a newer story as empty.
        return row
          ? {
              revision: Number(row.revision),
              checkpoint: lanternQuayCheckpoint.nullable().parse(row.checkpoint),
            }
          : { revision: 0, checkpoint: null };
      }

      const args = [owner.user_id, command.op === 'erase' ? null : JSON.stringify(command.checkpoint)];
      // Only revision zero may insert. Using an unconditional upsert here
      // would let a stale device create a record when its version is absent.
      const changed =
        command.revision === 0
          ? await tx.query(
              `INSERT INTO ci.lantern_quay_checkpoints (user_id, revision, checkpoint)
             VALUES ($1, 1, $2) ON CONFLICT DO NOTHING`,
              args,
            )
          : await tx.query(
              `UPDATE ci.lantern_quay_checkpoints SET revision = revision + 1,
             checkpoint = $2, updated_at = now() WHERE user_id = $1 AND revision = $3`,
              [...args, command.revision],
            );
      if (!changed.rowCount) {
        throw new ConflictException('The story changed on another device.');
      }

      return { revision: command.revision + 1 };
    });
  }
}
