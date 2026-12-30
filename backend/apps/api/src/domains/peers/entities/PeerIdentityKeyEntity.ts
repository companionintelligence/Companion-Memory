import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

import { encryptedColumnTransformer } from '@ci/common/crypto/field-encryption';

import type { PeerPublicKeySet } from '../keySet';

export type PeerIdentityKeyStatus = 'active' | 'retired';

/**
 * One person's peer KEY SET: an Ed25519 key and an ML-DSA-65 key, named by the `ck1:` hash of both
 * (`keySet.ts`), which is who they are to other boxes. See `20261119181248_add_peer_identity_keys.sql`
 * and the migration that brought key sets.
 *
 * Rows from before key sets hold one Ed25519 key (`didKey`, `publicJwk`, `privateJwk`). The key-set
 * migration retired every one of them and dropped its private half; they stay only as history, and
 * nothing signs with them (ADR 005, decision 4).
 *
 * Never leaves the peers domain as an entity: `PeerIdentityService` hands out a signer or the public
 * keys, never the stored seeds.
 */
@Entity({ schema: 'ci', name: 'peer_identity_keys' })
export class PeerIdentityKeyEntity {
  @PrimaryColumn({ type: 'uuid', name: 'id' })
  id!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  /** The `ck1:` id of the key set. Null only on a retired row from before key sets. */
  @Column({ type: 'text', name: 'key_id', nullable: true })
  keyId!: string | null;

  /** The two public keys, base64url. Null only on a retired row from before key sets. */
  @Column({ type: 'jsonb', name: 'public_keys', nullable: true })
  publicKeys!: PeerPublicKeySet | null;

  /** The two 32-byte seeds as JSON, encrypted at rest by the transformer. */
  @Column({ type: 'text', name: 'private_seeds', nullable: true, transformer: encryptedColumnTransformer })
  privateSeeds!: string | null;

  /** A pre-key-set row's `did:key`. Null on every key set. */
  @Column({ type: 'text', name: 'did_key', nullable: true })
  didKey!: string | null;

  @Column({ type: 'text', name: 'status', default: 'active' })
  status!: PeerIdentityKeyStatus;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;

  @Column({ type: 'timestamptz', name: 'retired_at', nullable: true })
  retiredAt!: Date | null;
}
