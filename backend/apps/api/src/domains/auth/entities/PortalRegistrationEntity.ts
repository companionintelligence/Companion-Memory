import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, Unique } from 'typeorm';

/**
 * A Companion account this Memory was added to (`ci.portal_registrations`).
 *
 * `device_id` is the id CI-Portal minted for it (`sh-<uuid>`). A Portal token addressed to
 * `urn:ci:device:<device_id>` is accepted here for `user_id` and nobody else
 * (`PortalTokenService`). The row says nothing about what the token may do.
 */
@Entity({ schema: 'ci', name: 'portal_registrations' })
@Unique(['user_id', 'url'])
@Unique(['user_id', 'device_id'])
@Index('portal_registrations_device_idx', ['device_id'])
export class PortalRegistrationEntity {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ type: 'uuid' })
  user_id!: string;

  /** CI-Portal's id for this Memory: `sh-<uuid>`. */
  @Column({ type: 'text' })
  device_id!: string;

  /** The origin that was added, `scheme://host[:port]`. */
  @Column({ type: 'text' })
  url!: string;

  /** The origin of the Portal it was added to. */
  @Column({ type: 'text' })
  portal_origin!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;

  /**
   * The signatures the Portal holds for this Memory, as its callback named them, or null when it named
   * none (`PORTAL_ACCEPTED_TOKEN_ALGS`).
   */
  @Column({ type: 'text', array: true, nullable: true })
  token_algs!: string[] | null;

  /**
   * Whether the Portal said it signs this Memory's tokens with ML-DSA-65, after which an Ed25519 token
   * addressed to it is refused. Only ever set.
   */
  @Column({ type: 'boolean', default: false })
  ml_dsa_required!: boolean;
}
