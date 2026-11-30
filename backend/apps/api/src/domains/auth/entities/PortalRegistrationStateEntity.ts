import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * One pending round trip to the Portal's confirm page (`ci.portal_registration_states`).
 *
 * The state itself travels with the person's browser and is stored only as its SHA-256 hash.
 * It names the user and the address it was issued for, so the callback needs no session: the
 * browser it arrives in (the system browser, for Memory Desktop) is often not signed in here.
 * The first callback that presents it deletes the row.
 */
@Entity({ schema: 'ci', name: 'portal_registration_states' })
@Index('portal_registration_states_user_idx', ['user_id'])
export class PortalRegistrationStateEntity {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ type: 'uuid' })
  user_id!: string;

  /** SHA-256 hex of the state handed to the browser. */
  @Column({ type: 'text', unique: true })
  state_hash!: string;

  /** The origin being added. */
  @Column({ type: 'text' })
  url!: string;

  /** The origin of the Portal asked. */
  @Column({ type: 'text' })
  portal_origin!: string;

  @Column({ type: 'timestamptz' })
  expires_at!: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at!: Date;
}
