import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';

import { type UserServiceContext } from '@ci/common/context';
import { LoggerService } from '@ci/common/logging';
import { GrantService } from '@ci/domains/asks';

import {
  isPeerTrustTier,
  type PeerLink,
  PeerLinkEntity,
  type PeerLinkStatus,
  type PeerTrustTier,
} from '../entities/PeerLinkEntity';
import { type PeerPublicKeySet, isKeySetId, keySetId } from '../keySet';
import {
  KEY_SET_ISSUER,
  isKeySetIssuer,
  isSelfCertifyingIssuer,
  selfCertifyingIssuerOf,
} from '../selfCertifyingKeyId';

export interface CreatePeerLinkDto {
  peerHandle: string;
  memoryEndpoint: string;
  displayName?: string | null;
  peerIssuer?: string | null;
  peerSubject?: string | null;
  /**
   * The keys a `ck1` link names, from an identity proof or rotation notice both keys signed. Only
   * service code sets this; it hashes to `peerSubject` or the write is refused.
   */
  peerKeySet?: PeerPublicKeySet | null;
  personEntityId?: string | null;
  trustTier?: PeerTrustTier;
  status?: PeerLinkStatus;
  /**
   * For an edit: the link the caller read. Refused with a 409 unless it is
   * still the handle's current link, and written by id only while it is still
   * as live as it was when read. Without it, an end plus a re-add between the
   * caller's read and this write put the ended link's tier and identity on the
   * new link.
   */
  expectedLinkId?: string;
}

/**
 * The partial unique index this service can violate, by name.
 *
 * See `20260906120000_add_peer_link_identity_uniq.sql`. Checked by name rather than
 * treating any `23505` on the table as an identity clash, because
 * `peer_links_owner_handle_uniq` and `peer_links_owner_key_live_uniq` are also
 * live here and reporting either of those as "another link already claims that
 * identity" would be a lie that survives every test.
 */
const IDENTITY_CONSTRAINT = 'peer_links_owner_identity_live_uniq';

/** One live link per (owner, handle): `20261029131708_link_ended_peer_again_as_new_row.sql`. */
const HANDLE_CONSTRAINT = 'peer_links_owner_handle_uniq';

/**
 * The constraint a `23505` names, or `null` when the error is not a unique
 * violation at all. A violation whose name a pooler dropped comes back as
 * `{ constraint: undefined }`, which callers must tell apart from `null`.
 */
function uniqueViolation(err: unknown): { constraint: unknown } | null {
  const candidate = err as {
    code?: unknown;
    constraint?: unknown;
    driverError?: { code?: unknown; constraint?: unknown };
  } | null;

  if ((candidate?.driverError?.code ?? candidate?.code) !== '23505') {
    return null;
  }

  return { constraint: candidate?.driverError?.constraint ?? candidate?.constraint };
}

/**
 * Was this write refused because another LIVE link of this owner's already
 * claims the same `(peer_issuer, peer_subject)`?
 *
 * The constraint name is accepted as ABSENT, matching `PipelineRunService`'s
 * reading of the same question: node-postgres populates it from the server's
 * error fields and a pooler in between is not required to. An absent name on a
 * write that supplied an identity is read as the identity clash; a `23505`
 * naming some other constraint is rethrown untouched, so a handle collision
 * keeps surfacing as itself.
 */
function isIdentityConflict(err: unknown): boolean {
  const violation = uniqueViolation(err);

  return violation != null && (violation.constraint == null || violation.constraint === IDENTITY_CONSTRAINT);
}

/**
 * The row a write by handle addresses: the live link, or, when none is live, the
 * one ended last. Ending a link and adding the peer again leaves two rows under
 * one handle (`peer_links_owner_handle_uniq` covers live rows only), and only
 * the newer can be live.
 */
function currentOf(rows: readonly PeerLinkEntity[]): PeerLinkEntity | null {
  const live = rows.find((row) => row.revokedAt == null);

  if (live) {
    return live;
  }

  return [...rows].sort((a, b) => (b.revokedAt?.getTime() ?? 0) - (a.revokedAt?.getTime() ?? 0))[0] ?? null;
}

/**
 * Normalize one half of the peer identity, or reject it.
 *
 * `undefined` means "the caller said nothing" and is preserved as such — only
 * that is allowed to mean "leave whatever is stored alone". Everything else is
 * trimmed, and a value that trims to nothing is refused rather than stored:
 * `PortalTokenService.verifyClaims` returns null unless BOTH claims are
 * non-empty, so a blank column can never be matched by a verified token. Storing
 * one would leave the owner looking at a link that says it is bound and behaves
 * as if it is not.
 */
function normalizeIdentityPart(value: string | null | undefined, field: string): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === null) {
    return null;
  }

  const trimmed = value.trim();

  if (trimmed === '') {
    throw new BadRequestException(`${field} must not be blank`);
  }

  return trimmed;
}

/**
 * Owns the local half of the trust graph: which peers this box knows, how much
 * it trusts them, and which person in the owner's memory each one is.
 */
@Injectable()
export class PeerLinkService {
  constructor(
    @InjectRepository(PeerLinkEntity)
    private readonly repository: Repository<PeerLinkEntity>,
    private readonly logger: LoggerService,
    // Adding back a peer whose link was ended revokes the grants still
    // addressed to the ended link; see `upsert`.
    private readonly grantService: GrantService,
  ) {
    this.logger.setContext(PeerLinkService.name);
  }

  /**
   * Link a peer. Idempotent on the handle's live link, which a re-add
   * refreshes; adding back a handle whose link was ended makes a new link.
   *
   * ═══ `peerIssuer` / `peerSubject`: WHAT THEY ARE, AND WHAT GUARDS THEM ═══
   *
   * The pair `PeerAskService.resolveLink` matches an inbound ask on. Setting it
   * is the gesture that decides WHICH REMOTE IDENTITY MAY ACT AS THIS PEER, and
   * therefore which `trustTier` ceiling a stranger's token inherits — so it is
   * the most consequential thing this method writes. Four guards; the first
   * is inherited, the next two are checks in front of the write (the second
   * only when the write CHANGES the binding, see `changesBinding`), and the
   * last is the database's:
   *
   *   1. **Owner scoping**, inherited rather than added: the read below and the
   *      row it creates are both keyed on `context.userId`, so a caller can
   *      only ever bind THEIR OWN link. `PeerLinkResolver.updatePeerLink` adds
   *      the matching refusal for an id it cannot read.
   *   2. **A link by key is a key-set link, with its keys**: a `ck1` subject is
   *      bound under `ck1` with the keys that hash to it, and no new link names
   *      an Ed25519 key alone (`did:key`, `did:keri`; ADR 005). Otherwise the
   *      link is inert while looking bound.
   *   3. **Both or neither, never blank** — a half-set pair is inert while
   *      looking bound.
   *   4. **One LIVE link per (owner, identity)**, enforced by a partial unique
   *      index because a read-then-write check races.
   *
   * `undefined` means "the caller said nothing", and is the only value that
   * leaves a stored binding alone — matching how this method already treats
   * `displayName` and `trustTier`. Clearing a binding is therefore not
   * expressible here (`null` reads as absent, as it does for every other
   * optional field); re-binding to the right identity, or revoking the link, is
   * the gesture that corrects a wrong one.
   */
  async upsert(context: UserServiceContext, data: CreatePeerLinkDto): Promise<PeerLink> {
    // The DB CHECK on `trust_tier` is the real boundary, and it fails as a
    // `23514` the driver raises after the statement — surfaced to a caller as a
    // bare 500. `PeerTrustTier` already excludes `household` at COMPILE time,
    // but this method's input arrives from a Portal directory descriptor and
    // from GraphQL, where a type is only a promise. Rejected here, by name, in
    // front of the write. See {@link PEER_TRUST_TIERS}.
    if (data.trustTier !== undefined && !isPeerTrustTier(data.trustTier)) {
      throw new BadRequestException(`Unknown peer trust tier: ${String(data.trustTier)}`);
    }

    // Trimmed, and blank refused, BEFORE the pairing check below reads them —
    // otherwise `peerIssuer: '   '` would count as "supplied" and satisfy it.
    const peerIssuer = normalizeIdentityPart(data.peerIssuer, 'peerIssuer');
    const peerSubject = normalizeIdentityPart(data.peerSubject, 'peerSubject');

    const current = await this.findCurrentByHandle(context.userId, data.peerHandle);

    // An edit of a link the peer was added back after: the handle's current
    // row is the new link, and the values the caller read belong to the old.
    if (data.expectedLinkId != null && current?.id !== data.expectedLinkId) {
      throw new ConflictException(
        `This link to ${data.peerHandle} was ended and they were added again since. Change the current link instead.`,
      );
    }

    // ═══ ADDING AN ENDED LINK BACK MAKES A NEW ONE ═══
    //
    // Reviving the ended row brought back everything it had collected: its
    // signing key, the identity bound to it and the asks exchanged over it,
    // all addressed by its id. The owner ended that link; adding the peer again
    // is a new one, so it gets a new row and the old one stays as it was, ended
    // and readable. Only the owner's own labels carry over: the name they gave
    // the peer and the person in their memory it is.
    const relinks = current?.revokedAt != null && data.status === 'active';
    const existing = relinks ? null : current;

    const record = this.repository.create({
      ...(existing ?? { id: uuidv7(), ownerUserId: context.userId, peerHandle: data.peerHandle }),
      memoryEndpoint: data.memoryEndpoint,
      displayName: data.displayName ?? current?.displayName ?? null,
      peerIssuer: peerIssuer ?? existing?.peerIssuer ?? null,
      peerSubject: peerSubject ?? existing?.peerSubject ?? null,
      personEntityId: data.personEntityId ?? current?.personEntityId ?? null,
      trustTier: data.trustTier ?? existing?.trustTier ?? 'peer',
      status: data.status ?? existing?.status ?? 'active',
      // Closes G5(b): editing a link via `updatePeerLink` (where `data.status` is
      // omitted) must preserve an existing `revokedAt` timestamp rather than
      // unconditionally wiping it to null. `status: 'active'` on an ended link
      // never gets here with it: that is a new row (`relinks` above).
      revokedAt: data.status === 'active' ? null : (existing?.revokedAt ?? null),
    });

    // ═══ BOTH OR NEITHER — CHECKED ON THE MERGED ROW, NOT THE INPUT ═══
    //
    // `findActiveByPeerIdentity` filters on BOTH columns, so a link carrying
    // only one of them can never match anything: it is inert while looking
    // bound. The check is on the row that is about to be WRITTEN rather than on
    // `data`, because the merge above is what decides the outcome — supplying
    // only `peerSubject` on a link that already has an issuer is a legitimate
    // half-write, and supplying only `peerSubject` on a link that has neither
    // is the mistake.
    //
    // Scoped to writes that TOUCH the identity. A link whose columns were left
    // half-set by hand-written SQL (the only way to set them before this
    // change, per `docs/peer-federation.md`) can still have its display name or
    // tier edited; only a write that means to change the binding has to leave
    // it coherent. Refusing every unrelated edit to such a row would turn a
    // legacy inconsistency into an outage.
    const touchesIdentity = peerIssuer !== undefined || peerSubject !== undefined;

    // Whether this write CHANGES the binding the row has now (none, for a new link). `updatePeerLink`
    // always sends the stored pair back, so "was an identity supplied" is true of every edit of a bound
    // link, and a guard keyed on it would refuse a tier change on a row it has no quarrel with. The
    // guards below that judge the binding itself (is this a key, does another link name it) are keyed
    // on this instead: they run for a link being bound or re-bound, not for one being renamed.
    const changesBinding =
      record.peerIssuer !== (existing?.peerIssuer ?? null) ||
      record.peerSubject !== (existing?.peerSubject ?? null);

    // ═══ KEY-SET LINKS, AND NO NEW ED25519-ONLY ONES ═══
    //
    // A link by key is made for a key set (`ck1:`, see `keySet.ts`), and only with the keys: an inbound
    // ask is verified against the keys the link records, so a `ck1` subject without them, or with keys
    // that do not hash to it, could never match anything. Those keys come from an identity proof or a
    // rotation notice both keys signed (`PeerInviteService`, `PeerNoticeService`), never from GraphQL,
    // which is why a `ck1` binding typed in by hand is refused.
    //
    // A `did:key` or `did:keri:D<x>` names an Ed25519 key alone. ADR 005 stopped using such links, so
    // none is made or re-bound any more. One that exists can still be renamed, re-tiered or ended,
    // because an edit that leaves the binding alone is not judged here.
    const declaredIssuer = record.peerSubject == null ? null : selfCertifyingIssuerOf(record.peerSubject);
    if (changesBinding && (isSelfCertifyingIssuer(record.peerIssuer) || declaredIssuer != null)) {
      throw new BadRequestException(
        'Links by an Ed25519 key alone (did:key, did:keri) are no longer made. Link with an invite code instead.',
      );
    }

    if (changesBinding && isKeySetIssuer(record.peerIssuer)) {
      if (!isKeySetId(record.peerSubject) || keySetId(data.peerKeySet) !== record.peerSubject) {
        throw new BadRequestException(
          'A ck1 link is made with an invite code, which brings the keys it names.',
        );
      }
    } else if (changesBinding && isKeySetId(record.peerSubject)) {
      throw new BadRequestException(
        `peerSubject is a key set id and must be bound under peerIssuer ${KEY_SET_ISSUER}`,
      );
    }

    if (data.peerKeySet != null && !isKeySetIssuer(record.peerIssuer)) {
      throw new BadRequestException('Only a ck1 link records a key set');
    }

    // The keys go with the binding: new keys for a new binding, the stored ones for an edit.
    record.peerKeySet = changesBinding
      ? isKeySetIssuer(record.peerIssuer)
        ? (data.peerKeySet ?? null)
        : null
      : (existing?.peerKeySet ?? null);

    if (touchesIdentity && (record.peerIssuer == null) !== (record.peerSubject == null)) {
      throw new BadRequestException(
        'peerIssuer and peerSubject must be set together — one alone can never match an inbound ask',
      );
    }

    let revokedGrants = 0;

    if (relinks) {
      // ═══ THE ENDED LINK'S GRANTS END WITH IT ═══
      //
      // Grants address a peer by link id, so none of them reaches the new
      // link. They are still revoked, because the Grants tab lists a grant
      // until it is, and one shown as live for a peer the owner just added back
      // at Stranger reads as consent that carried over. `revoke()` leaves them
      // alone, so this is where they go.
      //
      // BEFORE the insert, not after: once the new row exists a retry reads it
      // as the current link, so a failure here after the insert would leave
      // these grants listed as live for good. They belong to an ended link and
      // can answer nothing, so revoking them when the insert then fails costs
      // nothing.
      revokedGrants = await this.grantService.revokeForPeerLink(context, current.id);
    }

    let saved: PeerLinkEntity;

    try {
      // An edit, and a re-add of a link that is still live (`existing` is never
      // an ended row when `status` is `active`: that is `relinks`), both write
      // onto the row they read. Through `save()`, a re-add that raced an end
      // wrote `revoked_at = NULL` back and revived the ended link.
      saved =
        existing != null && (data.expectedLinkId != null || data.status === 'active')
          ? await this.updateAsRead(context, existing, record, { activate: data.status === 'active' })
          : await this.repository.save(record);
    } catch (err) {
      // Two adds of one handle (a double click, two devices) both read the same
      // current row, or none, and both insert; the index lets one through.
      if (existing == null && uniqueViolation(err)?.constraint === HANDLE_CONSTRAINT) {
        throw new ConflictException(
          `${data.peerHandle} was added${relinks ? ' again' : ''} a moment ago. Reload to see the link.`,
        );
      }

      // ═══ ONE LIVE LINK PER (OWNER, IDENTITY) — WHY THE DB DECIDES ═══
      //
      // A read-then-write check here would race: two concurrent binds both read
      // "nothing claims it" and both insert. `peer_links_owner_identity_live_uniq`
      // is the only place that cannot be lost to a race, so the check lives
      // there and this catch exists to give it an honest status code instead of
      // the bare 500 an unhandled `23505` becomes.
      if (touchesIdentity && isIdentityConflict(err)) {
        throw new ConflictException(
          'Another active peer link already claims that (peerIssuer, peerSubject) — ' +
            'revoke it first, or re-bind that link instead',
        );
      }

      throw err;
    }

    if (relinks) {
      // The counterpart of the line `revoke()` logs: a link coming back is as
      // much a change to who can ask as one going away.
      this.logger.log(
        `peer link re-added as a new link: ${data.peerHandle}; ${revokedGrants} grant(s) of the ended link revoked`,
      );
    }

    return PeerLinkEntity.toEgressType(saved);
  }

  /**
   * Write an edit, or a re-add of a live link, onto the row it was read from,
   * and only while that row is as live as it was then.
   *
   * Through `save()`, a link ended between the read and this write came back
   * live, because the merged row carries `revoked_at = NULL`, and then
   * collided with the link that replaced it. This writes the link's editable
   * columns (every one of them, as merged in `upsert`) and never `revoked_at`,
   * and the WHERE carries the check: a link that was live must still be live.
   * One that was already ended can only stay ended (a re-add makes a new row),
   * so its id alone is enough. No row matched means it changed under the
   * caller.
   *
   * `activate` is a re-add: it writes `status = 'active'`, which the WHERE only
   * lets land on a row that is still live.
   */
  private async updateAsRead(
    context: UserServiceContext,
    read: PeerLinkEntity,
    record: PeerLinkEntity,
    options: { activate: boolean },
  ): Promise<PeerLinkEntity> {
    const result = await this.repository.update(
      {
        id: read.id,
        ownerUserId: context.userId,
        ...(read.revokedAt == null ? { revokedAt: IsNull() } : {}),
      },
      {
        memoryEndpoint: record.memoryEndpoint,
        displayName: record.displayName,
        peerIssuer: record.peerIssuer,
        peerSubject: record.peerSubject,
        peerKeySet: record.peerKeySet as never,
        personEntityId: record.personEntityId,
        trustTier: record.trustTier,
        // Never `revoked_at`, and `status` only for a re-add of a live link: an
        // edit never changes whether the link is live, and writing back the
        // `revoked_at` read in JS would round it to the millisecond.
        ...(options.activate && read.revokedAt == null ? { status: 'active' as const } : {}),
      },
    );

    if (!result.affected) {
      throw new ConflictException(
        `This link to ${read.peerHandle} changed while it was being saved. Reload to see the link.`,
      );
    }

    return this.repository.findOneOrFail({ where: { id: read.id, ownerUserId: context.userId } });
  }

  /**
   * Every link the owner has, ended ones included, oldest first. A peer added
   * again after its link ended has two rows under one handle, and the order puts
   * the live one after the ended one, so a client indexing by handle keeps it.
   */
  async findAll(context: UserServiceContext): Promise<PeerLink[]> {
    const rows = await this.repository.find({
      where: { ownerUserId: context.userId },
      order: { createdAt: 'ASC', id: 'ASC' },
    });

    return rows.map(PeerLinkEntity.toEgressType);
  }

  /** Owner-scoped lookup by id, used to resolve an inbound ask's trust tier. */
  async findById(context: UserServiceContext, id: string): Promise<PeerLink | null> {
    const row = await this.repository.findOne({
      where: { ownerUserId: context.userId, id },
    });

    return row ? PeerLinkEntity.toEgressType(row) : null;
  }

  /** The live link with this handle, or the one ended last when none is live. */
  async findByHandle(context: UserServiceContext, handle: string): Promise<PeerLink | null> {
    const row = await this.findCurrentByHandle(context.userId, handle);

    return row ? PeerLinkEntity.toEgressType(row) : null;
  }

  private async findCurrentByHandle(ownerUserId: string, handle: string): Promise<PeerLinkEntity | null> {
    return currentOf(await this.repository.find({ where: { ownerUserId, peerHandle: handle } }));
  }

  /**
   * Attribute an INBOUND ask to a known peer by the OIDC identity that signed
   * it. Only active links match — a revoked peer is indistinguishable from an
   * unknown one, which is what makes revocation immediate and total.
   */
  async findActiveByIssuerSubject(
    ownerUserId: string,
    issuer: string,
    subject: string,
  ): Promise<PeerLink | null> {
    const row = await this.repository.findOne({
      where: {
        ownerUserId,
        peerIssuer: issuer,
        peerSubject: subject,
        status: 'active',
        revokedAt: IsNull(),
      },
    });

    return row ? PeerLinkEntity.toEgressType(row) : null;
  }

  /**
   * All ACTIVE links across this box matching a peer's OIDC identity. An
   * inbound ask is addressed to the box, so this is how it is routed to the
   * right responder. Returning a list (rather than one row) keeps the
   * multi-user household case explicit: the caller must disambiguate rather
   * than silently answering as an arbitrary member.
   */
  async findActiveByPeerIdentity(issuer: string, subject: string): Promise<PeerLink[]> {
    const rows = await this.repository.find({
      where: { peerIssuer: issuer, peerSubject: subject, status: 'active', revokedAt: IsNull() },
    });

    return rows.map(PeerLinkEntity.toEgressType);
  }

  /**
   * Live links that name the key set `keyId` (`ck1:`), across every owner on this box. Those are the
   * only links a signed peer request can answer through: a signature is by a key set, and a link that
   * pins an Ed25519 key alone (`did:key`, `did:keri`, a recorded JWK) is no longer used (ADR 005).
   * `PeerAskController`'s issuer/subject match still decides which of them answers.
   */
  async findActiveByKeySetId(keyId: string): Promise<PeerLink[]> {
    if (!isKeySetId(keyId)) {
      return [];
    }

    const rows = await this.repository.find({
      where: { peerIssuer: KEY_SET_ISSUER, peerSubject: keyId, status: 'active', revokedAt: IsNull() },
    });

    return rows.map(PeerLinkEntity.toEgressType);
  }

  /** Revoke a peer link — takes effect on the next inbound ask. */
  async revoke(context: UserServiceContext, handle: string): Promise<PeerLink> {
    const row = await this.findCurrentByHandle(context.userId, handle);

    if (row == null) {
      throw new NotFoundException(`Peer ${handle} not found`);
    }

    row.status = 'revoked';
    row.revokedAt = new Date();
    this.logger.log(`peer link revoked: ${handle}`);

    return PeerLinkEntity.toEgressType(await this.repository.save(row));
  }
}
