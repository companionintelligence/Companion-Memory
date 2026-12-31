import { randomBytes } from 'crypto';

import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';

import { isUniqueViolation } from '@ci/common/constants';
import { SYSTEM_USER } from '@ci/common/context';
import {
  type HubRole,
  type HubStableId,
  type VerifiedHubForwardAuth,
  forwardAuthPolicy,
  isHubIssuer,
  isIdentitySecretShared,
  isPartialForwardAuthBinding,
  readForwardAuthHeaders,
  verifyHubForwardAuth,
} from '@ci/common/crypto';
import { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';
import { type CreateUserDto, type User, UserService } from '@ci/domains/user';

import { clearCsrfCookie, clearSessionCookie, setCsrfCookie, setSessionCookie } from '../utils/authCookies';
import { SpentHubAssertions } from '../utils/spentHubAssertions';

import { AuthService } from './AuthService';
import { CsrfService } from './CsrfService';
import { FederatedIdentityService } from './FederatedIdentityService';

/** A verified Hub forward-auth identity. */
export interface HubIdentity {
  /** The Hub username (an email address): what the person is called today. */
  username: string;
  /** Who they are for good, when the Hub sent it; null from a Hub that predates stable ids. */
  stableId: HubStableId | null;
  /** What they are on the Hub, when the Hub said so; null from a Hub that predates the role header. */
  role: HubRole | null;
}

/**
 * Why a request may not create this Memory's first account, which becomes its administrator. Only
 * under a Hub; a standalone install's first account is whoever sets it up.
 *
 * - `hub_owner_first`: the person is a member of the Hub, or the request did not come through the Hub's
 *   sign-in at all. The Hub's owner or an administrator opens Memory first; everyone else then gets in
 *   as they always did.
 * - `hub_role_unknown`: the Hub did not say what this person is there, so not even its owner can be
 *   told apart. The Hub needs an update.
 */
export type FirstAccountRefusal = 'hub_owner_first' | 'hub_role_unknown';

/**
 * Why a verified Hub person was not signed in to Memory.
 *
 * - `account_unavailable`: their account was deleted and is awaiting its purge, or, for someone not
 *   linked yet, such an account still holds the address the Hub calls them.
 * - `account_linked_elsewhere`: the account their Hub username names belongs to another person of
 *   the same Hub. Somebody renamed away from this address, and the Hub later gave it to this person.
 * - `account_ambiguous`: no account has exactly this address, and several have it in other cases.
 * - `account_unproven`: the account their Hub username names has an address nothing proved is
 *   theirs (typed into signup or a later email change), and this browser is not signed in to it.
 *   Signing in to that account here with its password, then reloading, links them. Applies to a
 *   Hub that sends no stable id too: there the address is the whole link, so it is refused the same
 *   way, and a browser already signed in to that account keeps its session.
 * - `identity_unverified`: the request names a Hub person, but the headers do not verify under this
 *   app's policy (an unbound triple under the default, a forged or expired one, a wrong assertion).
 *   Nothing proves who the Hub person is, so a session this browser holds for another address is
 *   signed out rather than reused. A session already at the claimed address is kept: keeping it
 *   grants nothing the browser did not already have.
 * - {@link FirstAccountRefusal}: this Memory has no account yet and this person may not make the first.
 */
export type HubBridgeRefusal =
  | 'account_unavailable'
  | 'account_linked_elsewhere'
  | 'account_ambiguous'
  | 'account_unproven'
  | 'identity_unverified'
  | FirstAccountRefusal;

export interface HubBridgeResult {
  /** Verified Hub username (email), or null when headers are absent/disabled/invalid. */
  username: string | null;
  /** True when the Memory session was replaced or minted for the Hub person. */
  replaced: boolean;
  /** Access JWT when a session is now aligned with the Hub person. */
  accessToken?: string;
  /** Set when the Hub person was not signed in; whatever session this browser held is signed out. */
  refused?: HubBridgeRefusal;
}

/** `GET /authenticate/hub-identity`; see {@link HubForwardAuthBridgeService.describeIdentity}. */
export interface HubIdentityDescription {
  username: string | null;
  accountId: string | null;
  /** Why the Hub person would not be signed in, or null when they would be (or nothing was checked). */
  refused: HubBridgeRefusal | null;
}

/** Where a Hub person with a stable id belongs in Memory; see {@link HubForwardAuthBridgeService.locate}. */
type Placement =
  | { kind: 'linked'; user: User }
  | { kind: 'adopt'; user: User }
  | { kind: 'create' }
  | { kind: 'refused'; reason: HubBridgeRefusal };

/** What the bridge does with the account an address names, for a Hub that sends no stable id. */
type EmailPlacement =
  | { kind: 'account'; user: User }
  | {
      kind: 'refused';
      reason: Extract<HubBridgeRefusal, 'account_ambiguous' | 'account_unproven'> | FirstAccountRefusal;
    }
  | { kind: 'create' };

interface MemorySession {
  userId: string;
  token: string;
  email: string | null;
}

/**
 * A verified identity and the instant its header set was checked. The ledger judges a spend at
 * that instant, not after the account lookups: a replay that verified in its last millisecond
 * must still find its nonce held, however long those lookups take.
 */
type VerifiedAt = VerifiedHubForwardAuth & { verifiedAt: number };

/** First-sight races a placement retries before giving up. One is all a second tab can cause. */
const MAX_PLACEMENT_ATTEMPTS = 3;

/**
 * The account this browser is signed in to, asked only when a placement needs the answer: an
 * account whose address is not proven. Most requests never get that far.
 */
type SignedInAs = () => Promise<string | null>;

const SIGNED_IN_AS_NOBODY: SignedInAs = async () => null;

function emailsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

/**
 * Aligns Memory's own session with a verified Hub forward-auth identity.
 *
 * Traefik already proves the Hub person on every request. If Memory's
 * `sessionToken` still belongs to someone else (or is missing), replace it so
 * the SPA never has to walk an OIDC logout loop to become the current person.
 *
 * ── Which account is the Hub person's ──────────────────────────────────────
 *
 * By the Hub person's stable id, when the Hub sends one: a `ci.federated_identities`
 * row keyed on (`urn:ci-hub:<directory>`, their Hub `public_id`). The link is made
 * the first time they arrive, to the account their Hub username names (or a new
 * one), and from then on neither name is consulted. A rename on the Hub, or of the
 * address here, no longer moves them into a fresh, empty account.
 *
 * By email alone, as before, for a Hub that sends no stable id. That is still the
 * failure the stable id exists to end, kept only so an older Hub works exactly as
 * it always did. See CI-Engineering/architecture/identity/hub-memory-account-link.md.
 *
 * ── One session per Hub sign-in ────────────────────────────────────────────
 *
 * Reading the identity is free: every request carries it. Minting a session from a
 * bound assertion spends it ({@link SpentHubAssertions}), so it opens one session and
 * no more. Which header sets verify at all is `forwardAuthPolicy`'s call.
 */
@Injectable()
export class HubForwardAuthBridgeService {
  private readonly spentAssertions = new SpentHubAssertions();

  constructor(
    private readonly userService: UserService,
    private readonly authService: AuthService,
    private readonly csrfService: CsrfService,
    private readonly federatedIdentityService: FederatedIdentityService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(HubForwardAuthBridgeService.name);

    this.warnAboutPolicy();
  }

  /** Say at boot when the forward-auth settings leave Hub sign-in unbound, or switched off. */
  private warnAboutPolicy(): void {
    const cfg = config.auth.hubForwardAuth;
    if (!cfg.enabled) {
      return;
    }

    const policy = forwardAuthPolicy(cfg);
    if (!policy.bound) {
      if (isIdentitySecretShared(cfg)) {
        this.logger.warn(
          'Hub sign-in is off: CI_HUB_FORWARD_AUTH_IDENTITY_SECRET is the Hub-wide CI_HUB_FORWARD_AUTH_SECRET, ' +
            "which an older Hub also gave other apps, so any of them could sign this app's identity assertion. " +
            'It is treated as not provisioned; the Hub must give this app a key of its own.',
        );
      } else if (isPartialForwardAuthBinding(cfg)) {
        this.logger.warn(
          'Hub sign-in is off: only one of CI_HUB_FORWARD_AUTH_IDENTITY_SECRET and CI_APP_URN is set. Both are ' +
            'needed for the bound assertion, and unbound forward-auth triples are refused while either is set.',
        );
      } else if (!policy.acceptUnbound) {
        this.logger.warn(
          'Hub sign-in is off: it requires the bound assertion, but CI_HUB_FORWARD_AUTH_IDENTITY_SECRET and ' +
            'CI_APP_URN are not set. Updating the Hub provides both.',
        );
      } else if (!policy.sharedSecret) {
        this.logger.warn(
          'Hub sign-in is off: CI_HUB_FORWARD_AUTH_ENABLED is true, but neither CI_HUB_FORWARD_AUTH_SECRET nor ' +
            'CI_HUB_FORWARD_AUTH_IDENTITY_SECRET with CI_APP_URN is set, so no identity header can verify.',
        );
      } else {
        this.warnUnboundAccepted();
      }

      return;
    }

    if (policy.acceptUnbound) {
      this.warnUnboundAccepted();
    }
  }

  /** The one warning for the explicit legacy `requireAudience: 'false'`. */
  private warnUnboundAccepted(): void {
    this.logger.warn(
      'CI_HUB_FORWARD_AUTH_REQUIRE_AUDIENCE=false: unbound forward-auth triples are accepted, so any app behind ' +
        'the Hub that receives them can sign in to Memory as that user. Remove this setting once the Hub ' +
        'provisions per-app keys (CI_HUB_FORWARD_AUTH_IDENTITY_SECRET and CI_APP_URN).',
    );
  }

  /** The verified Hub identity on this request, or null when the feature is off or headers do not verify. */
  verifyIdentity(req: Request): HubIdentity | null {
    const verified = this.verify(req);

    return verified
      ? { username: verified.username, stableId: verified.stableId, role: verified.role }
      : null;
  }

  private verify(req: Request): VerifiedAt | null {
    const cfg = config.auth.hubForwardAuth;
    if (!cfg.enabled) {
      return null;
    }

    const now = Date.now();
    const result = verifyHubForwardAuth(forwardAuthPolicy(cfg), readForwardAuthHeaders(req.headers), { now });

    return result.ok ? { ...result, verifiedAt: now } : null;
  }

  /**
   * The `X-CI-Hub-User` this request claims when the feature is on and its headers do NOT verify, or
   * null. Never an identity: used only to decide what to refuse or lock, which is safe to base on a
   * claim the browser could have made up (it can only refuse or lock itself).
   */
  private unverifiedClaim(req: Request): string | null {
    if (!config.auth.hubForwardAuth.enabled || this.verify(req)) {
      return null;
    }

    const claimed = readForwardAuthHeaders(req.headers).user?.trim();

    return claimed ? claimed : null;
  }

  /** Whether the Hub signed this request's person in as its owner or an administrator. */
  isHubAdmin(req: Request): boolean {
    return this.verifyIdentity(req)?.role === 'admin';
  }

  /**
   * Why an account created for this request may not be this Memory's first, or null when it may, or
   * when there already is one. `UserService.insertAccount` holds the rule; this explains it up front.
   */
  async firstAccountRefusal(req: Request): Promise<FirstAccountRefusal | null> {
    if (!config.auth.hubForwardAuth.enabled) {
      return null;
    }

    const identity = this.verifyIdentity(req);
    // Nobody named: a request on a port the Hub does not guard. Someone named without a proof is
    // a Hub that does not sign for this app yet, which an update fixes.
    const role = identity ? identity.role : this.unverifiedClaim(req) ? null : 'member';

    return this.firstAccountRefusalFor(role);
  }

  private async firstAccountRefusalFor(role: HubRole | null): Promise<FirstAccountRefusal | null> {
    if (role === 'admin' || !(await this.userService.hasNoUsers())) {
      return null;
    }

    return role === 'member' ? 'hub_owner_first' : 'hub_role_unknown';
  }

  /** Verified `X-CI-Hub-User`, or null when the feature is off or headers do not verify. */
  verifyUsername(req: Request): string | null {
    return this.verifyIdentity(req)?.username ?? null;
  }

  /**
   * Whether the Hub finds this request's person by `email`, so changing the address would lose them.
   *
   * True when the Hub signs this request in under this address and has no stable link to go by. That
   * covers a Hub that sends no stable id, and a stable id not linked yet: {@link alignSession} links
   * it on the next page load to the account this address names. Once the link exists it is what
   * finds them, and the address is the person's to change.
   *
   * Also true, failing closed, when the request claims this address as its Hub person but the
   * headers do not verify (an older Hub's unbound triple under the default) and the account holds
   * no Hub link: the address may be all such a Hub finds them by. Whether a link exists is read from
   * the account's stored bindings, since nothing on the request can be trusted to say.
   */
  async namesAccount(req: Request, user: { id: string; email: string }): Promise<boolean> {
    const { email } = user;
    const identity = this.verifyIdentity(req);
    if (!identity) {
      const claimed = this.unverifiedClaim(req);
      if (!claimed || !emailsEqual(claimed, email)) {
        return false;
      }

      const bindings = await this.federatedIdentityService.listForUser(user.id);

      return !bindings.some((binding) => isHubIssuer(binding.issuer));
    }

    if (!emailsEqual(identity.username, email)) {
      return false;
    }

    if (!identity.stableId) {
      return true;
    }

    const { issuer, subject } = identity.stableId;

    return (await this.federatedIdentityService.findUserId(issuer, subject)) == null;
  }

  /**
   * The verified Hub person and the Memory account they sign in as, without changing anything.
   *
   * `accountId` lets the SPA tell "the Hub named someone else" from "the Hub calls this person by
   * another address now" — the email comparison it used to make cannot. It is null for a Hub that
   * sends no stable id (compare by email, as before), for someone this Memory has no account for
   * yet, and for a person {@link alignSession} would refuse.
   *
   * `refused` tells the last of those apart from the others: it is the reason `alignSession` would
   * give (the same `refused` it answers with) and null otherwise, for a Hub that sends no stable id
   * too.
   *
   * A lookup that fails answers with the username alone, for either kind of Hub, rather than
   * failing the request. The SPA reads a failed `hub-identity` as no Hub person at all and would
   * then compare nothing. With the username it still compares addresses, as it did before
   * `accountId` and `refused` existed.
   */
  async describeIdentity(req: Request): Promise<HubIdentityDescription> {
    const identity = this.verifyIdentity(req);
    if (!identity) {
      const refused = (await this.sessionRefusedForUnverified(req))
        ? 'identity_unverified'
        : await this.firstAccountRefusal(req);

      return { username: null, accountId: null, refused };
    }

    try {
      if (!identity.stableId) {
        return {
          username: identity.username,
          accountId: null,
          refused: await this.refusalByEmail(req, identity),
        };
      }

      const placement = await this.locate(
        identity,
        identity.stableId,
        this.signedInAs(() => this.readSession(req)),
      );

      return {
        username: identity.username,
        accountId: placement.kind === 'linked' || placement.kind === 'adopt' ? placement.user.id : null,
        refused: placement.kind === 'refused' ? placement.reason : null,
      };
    } catch (error) {
      this.logger.warn(
        `could not look up the Memory account for Hub person ${identity.username}: ${String(error)}`,
      );

      return { username: identity.username, accountId: null, refused: null };
    }
  }

  /**
   * What {@link alignByEmail} would refuse this person for, read-only. That keeps a live session
   * already signed in to the address before it looks for the account, so such a browser is never
   * refused, whatever the lookup says (several accounts at the address included).
   */
  private async refusalByEmail(
    req: Request,
    { username, role }: HubIdentity,
  ): Promise<HubBridgeRefusal | null> {
    const placement = await this.placementByEmail(username, role);
    if (placement.kind !== 'refused') {
      return null;
    }

    return (await this.keepsSessionAt(await this.readSession(req), username)) ? null : placement.reason;
  }

  /**
   * The session this browser holds when it must not be reused because the request claims a Hub
   * person whose headers do not verify, or null. A live session already at the claimed address is
   * kept (null), and no session means nothing to reuse.
   */
  private async sessionRefusedForUnverified(req: Request): Promise<MemorySession | null> {
    const claimed = this.unverifiedClaim(req);
    if (!claimed) {
      return null;
    }

    const session = await this.readSession(req);
    if (!session || (await this.keepsSessionAt(session, claimed))) {
      return null;
    }

    return session;
  }

  /**
   * Whether {@link alignByEmail} keeps this browser's session as it is: a live one already signed in
   * to the address the Hub calls this person. The bridge asks this before it looks up any account.
   */
  private async keepsSessionAt(session: MemorySession | null, username: string): Promise<boolean> {
    return Boolean(
      session &&
      emailsEqual(session.email, username) &&
      (await this.liveSessionUserId(session)) === session.userId,
    );
  }

  /**
   * If Hub headers name a different person than the Memory cookie, invalidate
   * the stale session and mint one for the Hub person (JIT-creating their
   * Memory user when they have never opened Memory on this box).
   */
  async alignSession(req: Request, res: Response): Promise<HubBridgeResult> {
    const identity = this.verify(req);
    if (!identity) {
      const session = await this.sessionRefusedForUnverified(req);
      if (!session) {
        return { username: null, replaced: false };
      }

      await this.signOut(req, res, session);
      this.logger.warn(
        'signed out a Memory session: the request names a Hub person whose headers do not verify',
      );

      return { username: null, replaced: false, refused: 'identity_unverified' };
    }

    return identity.stableId
      ? this.alignByStableId(req, res, identity, identity.stableId)
      : this.alignByEmail(req, res, identity);
  }

  /**
   * Spend the bound assertion this session is about to be minted from, or refuse to mint.
   *
   * Called after the match checks, so a browser that already holds the right session spends
   * nothing, and before anything is signed out, so a refused replay changes nothing. The unbound
   * format has no key to spend (`replayKey` is null) and mints as it always did.
   *
   * A ledger with no room left is different: that request may well be the Hub person's own, and
   * the session this browser holds belongs to someone else (it reached here because it did not
   * match). Left standing, the SPA would fall back to refreshing it. So it is signed out, as a
   * refused placement is.
   */
  private async spendForMint(
    req: Request,
    res: Response,
    identity: VerifiedAt,
    session: MemorySession | null,
  ): Promise<void> {
    if (identity.replayKey == null) {
      return;
    }

    const outcome = this.spentAssertions.spend(identity.replayKey, identity.expiresAt, identity.verifiedAt);
    if (outcome === 'spent') {
      return;
    }

    if (outcome === 'full') {
      await this.signOut(req, res, session);
      this.logger.warn(
        `not signing in Hub user ${identity.username}: too many Hub sign-ins in the last ` +
          'replay window to remember another',
      );

      throw new ServiceUnavailableException('Too many Hub sign-ins at once. Try again in a minute.');
    }

    this.logger.warn(`refused a second Memory session from one Hub sign-in for ${identity.username}`);

    throw new UnauthorizedException(
      'This Hub sign-in has already been used. Reload the page to sign in again.',
    );
  }

  private async alignByStableId(
    req: Request,
    res: Response,
    identity: VerifiedAt,
    stableId: HubStableId,
  ): Promise<HubBridgeResult> {
    const { username } = identity;
    const session = await this.readSession(req);

    let placed: { kind: 'account'; user: User } | { kind: 'refused'; reason: HubBridgeRefusal };
    try {
      placed = await this.place(
        identity,
        stableId,
        this.signedInAs(async () => session),
      );
    } catch (error) {
      // Who the Hub person is could not be settled, so nobody can say this session is theirs.
      // Leaving it standing could leave them in someone else's account, so sign it out.
      await this.signOut(req, res, session);
      throw error;
    }

    if (placed.kind === 'refused') {
      await this.signOut(req, res, session);
      this.logger.warn(
        `not signing in Hub person ${stableId.issuer}#${stableId.subject} (${username}): ${placed.reason}`,
      );

      return { username, replaced: false, refused: placed.reason };
    }

    if (session?.userId === placed.user.id && (await this.liveSessionUserId(session)) === placed.user.id) {
      return { username, replaced: false };
    }

    await this.spendForMint(req, res, identity, session);
    await this.invalidate(session);

    return this.issueSessionFor(req, res, placed.user, username, session);
  }

  /** The bridge as it was before stable ids, for a Hub that sends none: the account is the address. */
  private async alignByEmail(req: Request, res: Response, identity: VerifiedAt): Promise<HubBridgeResult> {
    const { username } = identity;
    const session = await this.readSession(req);

    if (await this.keepsSessionAt(session, username)) {
      return { username, replaced: false };
    }

    await this.spendForMint(req, res, identity, session);

    // Before the account is found or created, as it always was: if that throws, the
    // previous person's session is already gone.
    await this.invalidate(session);

    const placed = await this.ensureUser(identity);

    if (placed.kind === 'refused') {
      // The session above is already invalidated; this clears its cookies.
      await this.signOut(req, res, null);
      this.logger.warn(`not signing in Hub person ${username}: ${placed.reason}`);

      return { username, replaced: false, refused: placed.reason };
    }

    return this.issueSessionFor(req, res, placed.user, username, session);
  }

  /**
   * The account a Hub person with a stable id signs in as, linking them the first time.
   *
   * A unique violation is a concurrent first sight (a second tab) that won the race to link or
   * create; placing again finds its work.
   */
  private async place(
    person: Pick<HubIdentity, 'username' | 'role'>,
    stableId: HubStableId,
    signedInAs: SignedInAs,
  ): Promise<{ kind: 'account'; user: User } | { kind: 'refused'; reason: HubBridgeRefusal }> {
    const { username } = person;
    const { issuer, subject } = stableId;

    for (let attempt = 1; ; attempt += 1) {
      const placement = await this.locate(person, stableId, signedInAs);

      try {
        if (placement.kind === 'linked') {
          return { kind: 'account', user: placement.user };
        }

        if (placement.kind === 'refused') {
          return placement;
        }

        if (placement.kind === 'adopt') {
          const binding = await this.federatedIdentityService.bind({
            userId: placement.user.id,
            issuer,
            subject,
            email: username,
            bindMethod: 'email_link',
          });

          // `bind` returns an existing (issuer, subject) row as it finds it: a racer linked them first.
          if (binding.userId === placement.user.id) {
            // Adopted on the strength of this browser's own session: the Hub has now vouched for
            // the address as this person's username, so it counts as proven from here on.
            if (!this.userService.isEmailProven(placement.user)) {
              await this.userService.markEmailProven(placement.user.id);
            }

            this.logger.log(
              `linked Hub person ${issuer}#${subject} to existing Memory user ${placement.user.id} (${username})`,
            );

            return { kind: 'account', user: placement.user };
          }
        } else {
          const created = await this.userService.create(
            { userId: SYSTEM_USER },
            this.accountFor(person),
            (manager, user) =>
              this.federatedIdentityService.bind(
                { userId: user.id, issuer, subject, email: username, bindMethod: 'sub' },
                manager,
              ),
          );

          this.logger.log(
            `JIT-created Memory user ${created.id} for Hub person ${issuer}#${subject} (${username})`,
          );

          return { kind: 'account', user: created };
        }
      } catch (error) {
        if (!isUniqueViolation(error) || attempt >= MAX_PLACEMENT_ATTEMPTS) {
          throw error;
        }
      }

      if (attempt >= MAX_PLACEMENT_ATTEMPTS) {
        throw new Error(`could not settle the Memory account for Hub person ${issuer}#${subject}`);
      }
    }
  }

  /**
   * Where a Hub person with a stable id belongs, without writing anything.
   *
   * 1. Linked: that account, whatever its address or the Hub username now say. Linked to an account
   *    that no longer resolves (deleted, awaiting its purge): refused, and nothing is created in its
   *    place.
   * 2. Not linked: the account the Hub username names, adopted once. That is the exact address, else
   *    the only case-insensitive match. Refused when another person of this Hub already holds it
   *    (the takeover a reused username would otherwise be), or when several accounts match. Also
   *    refused when the account's address is not proven, unless this browser is already signed in
   *    to that very account (`signedInAs`): an address typed into signup or an email change could
   *    be this person's, planted by someone else to receive their first sign-in.
   * 3. Nobody: a new account, unless an account awaiting its purge still holds the address, or it
   *    would be this Memory's first and the person is not the Hub's owner or an administrator.
   *
   * "This Hub" is the issuer: a directory of people that lives and dies with the Hub's database.
   * A Memory restored onto a fresh Hub keeps links into a directory that no longer signs anything,
   * and the new Hub's people are adopted by username exactly as before any link existed.
   */
  private async locate(
    { username, role }: Pick<HubIdentity, 'username' | 'role'>,
    { issuer, subject }: HubStableId,
    signedInAs: SignedInAs = SIGNED_IN_AS_NOBODY,
  ): Promise<Placement> {
    // Only the signed (issuer, subject) and username decide the account. The KERI AID headers are
    // reserved names the Hub no longer sets and no signature covers (see `UnsignedKeriHints`), so
    // they never take part here.
    const linkedUserId = await this.federatedIdentityService.findUserId(issuer, subject);
    if (linkedUserId) {
      const linked = await this.userService.findById({ userId: SYSTEM_USER }, linkedUserId);

      return linked ? { kind: 'linked', user: linked } : { kind: 'refused', reason: 'account_unavailable' };
    }

    // The exact address, else the only case-insensitive match.
    const named = await this.userService.findAccountByEmail(username);
    if (named === 'ambiguous') {
      return { kind: 'refused', reason: 'account_ambiguous' };
    }

    if (named) {
      const holder = await this.federatedIdentityService.findForUserFromIssuer(named.id, issuer);

      if (holder) {
        return { kind: 'refused', reason: 'account_linked_elsewhere' };
      }

      return this.userService.isEmailProven(named) || (await signedInAs()) === named.id
        ? { kind: 'adopt', user: named }
        : { kind: 'refused', reason: 'account_unproven' };
    }

    // `ci.users.email` stays unique across soft-deleted rows (see `checkEmailAvailability`, which
    // reports whether an address is TAKEN), so a new account could not have it until the purge.
    if (await this.userService.checkEmailAvailability(username)) {
      return { kind: 'refused', reason: 'account_unavailable' };
    }

    const reason = await this.firstAccountRefusalFor(role);

    return reason ? { kind: 'refused', reason } : { kind: 'create' };
  }

  private async readSession(req: Request): Promise<MemorySession | null> {
    const token = req.cookies?.[config.auth.cookies.sessionTokenName] as string | undefined;
    if (!token) {
      return null;
    }

    try {
      const payload = this.authService.validateSessionToken(token);
      const existing = await this.userService.findById({ userId: payload.sub }, payload.sub);

      return { userId: payload.sub, token, email: existing?.email ?? null };
    } catch {
      return null;
    }
  }

  /**
   * The account this browser's session belongs to, when the session is still live. A signed
   * session cookie alone is not enough: logging out deletes the row and leaves the cookie's
   * signature valid. The previous token is live during rotation grace, just as it is for refresh.
   */
  private async liveSessionUserId(session: MemorySession | null): Promise<string | null> {
    if (!session) {
      return null;
    }

    try {
      return (await this.authService.resolveLiveSession(session.token))?.userId ?? null;
    } catch {
      return null;
    }
  }

  /** {@link liveSessionUserId}, looked up the first time a placement asks and remembered after. */
  private signedInAs(session: () => Promise<MemorySession | null>): SignedInAs {
    let answer: Promise<string | null> | null = null;

    return () => (answer ??= session().then((found) => this.liveSessionUserId(found)));
  }

  /**
   * End the session this browser holds, from whatever address and browser it now has: a session
   * being replaced or refused must not stay refreshable. Nothing to end (expired, signed out) is fine.
   */
  private async invalidate(session: MemorySession | null): Promise<void> {
    if (!session) {
      return;
    }

    try {
      await this.authService.invalidateSession(session.userId, session.token);
    } catch (error) {
      // Best effort: whatever replaces or clears the cookie below still wins. Nothing to end is a
      // `false`, not a throw, so this is the database failing and the old row is still refreshable.
      this.logger.warn(
        `could not end this browser's Memory session: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** End whatever session this browser holds: the Hub named someone this Memory will not sign in. */
  private async signOut(req: Request, res: Response, session: MemorySession | null): Promise<void> {
    await this.invalidate(session);
    clearSessionCookie(req, res);
    clearCsrfCookie(req, res);
  }

  private async issueSessionFor(
    req: Request,
    res: Response,
    user: { id: string },
    username: string,
    previous: MemorySession | null,
  ): Promise<HubBridgeResult> {
    const { sessionToken: nextToken, sessionId } = await this.authService.issueSessionToken(
      user.id,
      this.authService.getSessionMetadata(req),
    );

    setSessionCookie(req, res, nextToken);
    setCsrfCookie(req, res, this.csrfService.generateToken(sessionId));

    // Keep this line's shape: with the account's email in "was", it is the only record of which
    // account a person was moved out of, should a stranded one ever need re-pairing.
    this.logger.log(
      `aligned Memory session to Hub user ${username}${previous?.email ? ` (was ${previous.email})` : ''}`,
    );

    return {
      username,
      replaced: true,
      accessToken: this.authService.issueAccessToken(user.id, sessionId),
    };
  }

  /**
   * The account a Hub that sends no stable id signs this person in to: the one their username
   * names, held to the same rules as a first link by stable id ({@link locate}). Refused when
   * several accounts match the address once case is ignored, or when the one that matches has an
   * address nothing proved is theirs: without a stable id the address is the whole link, so a
   * member who typed it into their own account would receive this person's every sign-in. The
   * caller has already kept the session of a browser signed in to that very account.
   */
  private async ensureUser(
    person: Pick<HubIdentity, 'username' | 'role'>,
  ): Promise<Exclude<EmailPlacement, { kind: 'create' }>> {
    const placement = await this.placementByEmail(person.username, person.role);
    if (placement.kind !== 'create') {
      return placement;
    }

    const created = await this.userService.create({ userId: SYSTEM_USER }, this.accountFor(person));

    this.logger.log(`JIT-created Memory user for Hub-invited person ${person.username}`);

    return { kind: 'account', user: created };
  }

  /** What {@link ensureUser} does with the account an address names, decided without writing anything. */
  private async placementByEmail(username: string, role: HubRole | null): Promise<EmailPlacement> {
    const existing = await this.userService.findAccountByEmail(username);

    if (existing === 'ambiguous') {
      return { kind: 'refused', reason: 'account_ambiguous' };
    }

    if (!existing) {
      const reason = await this.firstAccountRefusalFor(role);

      return reason ? { kind: 'refused', reason } : { kind: 'create' };
    }

    return this.userService.isEmailProven(existing)
      ? { kind: 'account', user: existing }
      : { kind: 'refused', reason: 'account_unproven' };
  }

  /** The account the bridge creates for a Hub person: nobody has seen its password, so none is stamped. */
  private accountFor({ username: email, role }: Pick<HubIdentity, 'username' | 'role'>): CreateUserDto {
    return {
      name: email.split('@')[0] || email,
      email,
      password: randomBytes(32).toString('hex'),
      passwordChosenByUser: false,
      // The address is the Hub-signed username of the person it is created for.
      emailProven: true,
      hubAdmin: role === 'admin',
    };
  }
}
