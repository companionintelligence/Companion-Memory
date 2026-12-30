import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Whether this Memory's Hub says Portal tokens addressed here must be signed ML-DSA-65
 * (`ci.hub_portal_token_requirement`). At most one row, and none until a Hub has said.
 * `HubPortalTokenRequirementService` reads and writes it.
 */
@Entity({ schema: 'ci', name: 'hub_portal_token_requirement' })
export class HubPortalTokenRequirementEntity {
  /** Always true: the primary key that holds the table to one row. */
  @PrimaryColumn({ type: 'boolean', default: true })
  singleton!: boolean;

  @Column({ type: 'boolean' })
  ml_dsa_required!: boolean;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at!: Date;
}
