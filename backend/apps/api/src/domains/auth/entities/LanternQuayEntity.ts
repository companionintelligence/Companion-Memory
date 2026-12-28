import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

import type { LanternQuayCheckpoint } from '../lanternQuay';

@Entity({ schema: 'ci', name: 'lantern_quay_checkpoints' })
export class LanternQuayCheckpointEntity {
  @PrimaryColumn('uuid')
  user_id!: string;

  @Column('bigint')
  revision!: string;

  @Column({ type: 'jsonb', nullable: true })
  checkpoint!: LanternQuayCheckpoint | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}

@Entity({ schema: 'ci', name: 'lantern_quay_grants' })
export class LanternQuayGrantEntity {
  @PrimaryColumn('bytea')
  token_hash!: Buffer;

  @Column('uuid')
  session_id!: string;

  @Column('timestamptz')
  expires_at!: Date;
}
