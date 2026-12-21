import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { LoggerService } from '@ci/common/logging';

import { PeerIdentityKeyEntity } from '../entities/PeerIdentityKeyEntity';
import {
  type PeerKeySetSigner,
  type PeerPublicKeySet,
  generateKeySet,
  isKeySetId,
  signerFromSeeds,
} from '../keySet';

/** What signs a peer request on one person's behalf: both keys of their key set. */
export type PeerSigner = PeerKeySetSigner;

/** One person's peer identity: their key set's `ck1:` id, its public keys, and a signer for it. */
export interface PeerIdentity {
  userId: string;
  keyId: string;
  publicKeys: PeerPublicKeySet;
  signer: PeerSigner;
}

/** The unique index that keeps one live key per person. */
const ACTIVE_CONSTRAINT = 'peer_identity_keys_user_active_uniq';

/**
 * Each person's own peer key set, made the first time it is needed.
 *
 * ═══ WHY PER PERSON, NOT PER BOX ═══
 *
 * The box key (`peers.signingKeyJwk`) speaks for the whole box, so a peer that
 * verified it learnt only "someone on that box", and `OutboundAskService` had to
 * restrict sending with it to the administrator. A key per person makes the
 * signature say WHO asked: the other side links that person's key set, and
 * every household member can link and ask as themselves.
 *
 * The box key is left alone. It still signs Trust Task responses, which are the
 * box's own statements.
 *
 * ═══ KEY SETS (ADR 005) ═══
 *
 * A person's identity is a key set, Ed25519 and ML-DSA-65, named `ck1:<hash>`
 * (`keySet.ts`). The seeds are stored encrypted (`encryptedColumnTransformer`)
 * and never leave this service as anything but a signer. Rows from before key
 * sets were retired by the migration that brought them, with their private keys
 * dropped, so every lookup here asks for a key set and never finds one of them.
 */
@Injectable()
export class PeerIdentityService {
  constructor(
    @InjectRepository(PeerIdentityKeyEntity)
    private readonly repository: Repository<PeerIdentityKeyEntity>,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(PeerIdentityService.name);
  }

  /** This person's live identity, made now if they have none yet. */
  async identityFor(userId: string): Promise<PeerIdentity> {
    const existing = await this.repository.findOne({ where: { userId, status: 'active' } });
    if (existing != null) {
      return toIdentity(existing);
    }

    try {
      return toIdentity(await this.repository.save(newKeyRow(userId)));
    } catch (error) {
      // Two first uses at once (two tabs, an ask and an invite): the index lets
      // one key through and the other reads it, so the person ends up with one.
      if (constraintOf(error) === ACTIVE_CONSTRAINT) {
        const winner = await this.repository.findOne({ where: { userId, status: 'active' } });
        if (winner != null) {
          return toIdentity(winner);
        }
      }

      throw error;
    }
  }

  /**
   * The person a LIVE key set belongs to on this box, or null. A retired key
   * set answers null: it is nobody's identity any more.
   */
  async findActiveByKeyId(keyId: string): Promise<PeerIdentity | null> {
    if (!isKeySetId(keyId)) {
      return null;
    }

    const row = await this.repository.findOne({ where: { keyId, status: 'active' } });

    return row == null ? null : toIdentity(row);
  }

  /**
   * Retire this person's key and give them a new one. Returns the key retired
   * (null if they had none) and the new one, so the caller can tell their
   * peers, signing with the key those peers know.
   *
   * One transaction, the old row locked: two rotations at once cannot both
   * retire the same key and leave two new ones.
   */
  async rotate(
    userId: string,
    now: Date = new Date(),
  ): Promise<{ previous: PeerIdentity | null; current: PeerIdentity }> {
    return this.repository.manager.transaction(async (manager) => {
      const keys = manager.getRepository(PeerIdentityKeyEntity);
      const active = await keys.findOne({
        where: { userId, status: 'active' },
        lock: { mode: 'pessimistic_write' },
      });

      if (active != null) {
        await keys.update({ id: active.id }, { status: 'retired', retiredAt: now });
      }

      const fresh = await keys.save(newKeyRow(userId));
      this.logger.log(`peer key rotated for ${userId}`);

      return { previous: active == null ? null : toIdentity(active), current: toIdentity(fresh) };
    });
  }

  /**
   * The key set this person retired most recently, for re-sending a rotation
   * notice signed by it. A key from before key sets does not count: nothing
   * can sign with it any more, and no link pins it that would still be used.
   */
  async latestRetiredFor(userId: string): Promise<PeerIdentity | null> {
    const row = await this.repository.findOne({
      where: { userId, status: 'retired', keyId: Not(IsNull()) },
      order: { retiredAt: 'DESC' },
    });

    return row == null ? null : toIdentity(row);
  }

  /** This person's live `ck1:` id, or null when they have never needed one. Makes nothing. */
  async existingKeyIdFor(userId: string): Promise<string | null> {
    const row = await this.repository.findOne({ where: { userId, status: 'active' } });

    return row?.keyId ?? null;
  }
}

/** A fresh key-set row for `userId`. */
export function newKeyRow(userId: string): PeerIdentityKeyEntity {
  const { seeds, publicKeys, keyId } = generateKeySet();
  const row = new PeerIdentityKeyEntity();
  row.id = uuidv7();
  row.userId = userId;
  row.keyId = keyId;
  row.publicKeys = publicKeys;
  row.privateSeeds = JSON.stringify(seeds);
  row.didKey = null;
  row.status = 'active';
  row.retiredAt = null;

  return row;
}

/**
 * The identity a key-set row holds. Throws for a row that is not one, which a
 * caller reaches only by reading a pre-key-set row it should have filtered out.
 */
export function toIdentity(row: PeerIdentityKeyEntity): PeerIdentity {
  const signer = row.privateSeeds == null ? null : signerFromSeeds(JSON.parse(row.privateSeeds));
  if (signer == null || row.keyId == null || signer.keyid !== row.keyId) {
    throw new Error(`peer identity key ${row.id} is not a usable key set`);
  }

  return { userId: row.userId, keyId: row.keyId, publicKeys: signer.publicKeys, signer };
}

function constraintOf(error: unknown): unknown {
  const candidate = error as {
    code?: unknown;
    constraint?: unknown;
    driverError?: { code?: unknown; constraint?: unknown };
  };

  if ((candidate?.driverError?.code ?? candidate?.code) !== '23505') {
    return null;
  }

  return candidate?.driverError?.constraint ?? candidate?.constraint;
}
