import { createHash, randomBytes } from 'node:crypto';

import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';

import { LoggerService } from '@ci/common/logging';
import config from '@ci/configuration';

import { PortalRegistrationEntity } from '../entities/PortalRegistrationEntity';
import { applianceAudienceFor, isSelfHostedDeviceId } from '../utils/applianceAudience';
import { PORTAL_ACCEPTED_TOKEN_ALGS, PORTAL_ML_DSA_ALG } from '../utils/portalMlDsa';
import {
  defaultMemoryName,
  parseSelfHostedAddress,
  scopeOfOrigin,
  type SelfHostedScope,
} from '../utils/selfHostedAddress';

import { FederatedIdentityService } from './FederatedIdentityService';

/** How long the person has to confirm on the Portal before the callback is refused. */
const REGISTRATION_STATE_TTL_MINUTES = 10;

/** As many as CI-Portal keeps per account. Past this, the oldest row goes. */
export const MAX_REGISTRATIONS_PER_USER = 20;

/** How a callback ended, as the settings page is told. */
export type RegistrationResult = 'added' | 'cancelled' | 'expired' | 'failed';

/** Why this Memory cannot be added to a Companion account. */
export type RegistrationUnavailableReason = 'hub_managed' | 'portal_disabled';

export interface PortalRegistration {
  /** CI-Portal's id for this Memory, `sh-<uuid>`. */
  deviceId: string;
  /** The audience the Portal addresses tokens to it with. */
  resource: string;
  url: string;
  scope: SelfHostedScope;
  /** The Portal it was added to. */
  portalUrl: string;
  createdAt: Date;
  /**
   * False when the Portal holds fewer signatures for this Memory than it now accepts: it was added
   * before it accepted ML-DSA-65, or by a Portal that kept none. Adding it again tells the Portal, which
   * then signs the tokens addressed to it with ML-DSA-65.
   */
  tokenAlgsCurrent: boolean;
  /**
   * True once the Portal said it signs this Memory's tokens with ML-DSA-65: an Ed25519 token addressed
   * to it is refused from then on (ADR 004, decision 4). Removing it is the way back.
   */
  postQuantumOnly: boolean;
}

export interface PortalRegistrationStatus {
  available: boolean;
  unavailableReason: RegistrationUnavailableReason | null;
  /** The Portal this Memory adds itself to. */
  portalUrl: string;
  /** The addresses `start` takes from the page asking, its own first, then `APP_BASE_URL`. */
  allowedUrls: string[];
  /** Whether a Companion sign-in is connected to this account, which the apps sign in with. */
  companionAccountConnected: boolean;
  /** Whether this Memory can connect one at all (`OIDC_ISSUER_URL` is set). */
  companionSignInAvailable: boolean;
  registrations: PortalRegistration[];
}

const UNAVAILABLE_MESSAGES: Record<RegistrationUnavailableReason, string> = {
  hub_managed:
    'This Memory is installed through a Companion Hub, which already lists it in your Companion account.',
  portal_disabled: 'Companion sign-in is turned off on this Memory (PORTAL_OIDC_ENABLED=false).',
};

const NOT_THIS_MEMORY =
  'Only the address you are using Memory at now, or the one in APP_BASE_URL, can be added.';

/** The origin of `APP_BASE_URL`, or the value as it is when it is no URL, for the rules to refuse. */
function configuredOrigin(): string {
  const value = config.auth.oidc.publicBaseUrl?.trim() ?? '';

  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

/**
 * Adding a Memory that no Hub installed to its owner's Companion account.
 *
 * `start` makes a single-use state bound to the signed-in user and one address, and sends the person
 * to the Portal's confirm page. The Portal sends them back to
 * `<address>/api/portal-registration/callback` with that state and the id it minted, and `complete`
 * records the pair. From then on `PortalTokenService` accepts a token addressed to that id, for that
 * user only.
 */
@Injectable()
export class PortalRegistrationService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly federatedIdentityService: FederatedIdentityService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(PortalRegistrationService.name);
  }

  /** The Portal people sign in to this Memory with: the OIDC issuer, else the trusted token issuer. */
  portalOrigin(): string {
    return new URL(config.auth.oidc.issuerUrl?.trim() || config.auth.portal.issuer).origin;
  }

  unavailableReason(): RegistrationUnavailableReason | null {
    if (config.ciPortal.deviceId?.trim()) {
      return 'hub_managed';
    }

    return config.auth.portal.enabled === true ? null : 'portal_disabled';
  }

  /**
   * The origins among `values` that can be added, each once, in the order given. Callers pass the
   * browser's origin and `APP_BASE_URL`'s: an address this Memory is itself reached at.
   */
  private addable(values: Array<string | undefined>): string[] {
    const portalOrigin = this.portalOrigin();
    const origins = values.flatMap((value) => {
      const parsed = parseSelfHostedAddress(value ?? '', portalOrigin);

      return parsed.ok ? [parsed.address.origin] : [];
    });

    return [...new Set(origins)];
  }

  /**
   * Begin adding `url` (default: `APP_BASE_URL`) for `userId`, and answer with the Portal page to
   * send the person to. `url` must be `APP_BASE_URL`'s origin or `browserOrigin`, the request's
   * `Origin` header.
   */
  async start(
    userId: string,
    input: { url?: string; name?: string },
    browserOrigin?: string,
  ): Promise<{ redirectUrl: string }> {
    const unavailable = this.unavailableReason();

    if (unavailable) {
      throw new ConflictException(UNAVAILABLE_MESSAGES[unavailable]);
    }

    const portalOrigin = this.portalOrigin();
    const parsed = parseSelfHostedAddress(input.url?.trim() || configuredOrigin(), portalOrigin);

    if (!parsed.ok) {
      throw new BadRequestException(parsed.reason);
    }

    const { address } = parsed;

    if (!this.addable([browserOrigin, configuredOrigin()]).includes(address.origin)) {
      throw new BadRequestException(NOT_THIS_MEMORY);
    }

    const state = randomBytes(32).toString('base64url');

    // Swept here rather than on a schedule: a state lives minutes and nothing else reads it.
    await this.dataSource.query('DELETE FROM ci.portal_registration_states WHERE expires_at <= now()');
    await this.dataSource.query(
      `INSERT INTO ci.portal_registration_states (user_id, state_hash, url, portal_origin, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
      [userId, hashState(state), address.origin, portalOrigin, REGISTRATION_STATE_TTL_MINUTES],
    );

    const redirect = new URL('/self-hosted/add', portalOrigin);
    redirect.searchParams.set('url', address.origin);
    redirect.searchParams.set('name', input.name?.trim() || defaultMemoryName(address));
    redirect.searchParams.set('state', state);
    // What this Memory checks on a Portal token, so Portal may sign the tokens addressed to it with
    // ML-DSA-65. Portal answers with what it kept (`complete`).
    redirect.searchParams.set('token_algs', PORTAL_ACCEPTED_TOKEN_ALGS.join(','));

    return { redirectUrl: redirect.toString() };
  }

  /**
   * Take the Portal's answer. The state is spent by whatever answer comes with it, and it alone
   * says which user and address the registration is for.
   */
  async complete(answer: {
    state?: string;
    deviceId?: string;
    error?: string;
    /** The signatures the Portal kept for this Memory, comma-separated; absent from an older Portal. */
    tokenAlgs?: string;
    /** `ML-DSA-65` when the Portal signs this Memory's tokens with it from now on; absent otherwise. */
    tokenAlg?: string;
  }): Promise<RegistrationResult> {
    const { state, deviceId, error } = answer;
    const tokenAlgs = parseTokenAlgs(answer.tokenAlgs);
    // Only ML-DSA-65 starts a requirement: it is the one signature beside Ed25519 this Memory checks.
    const mlDsaRequired = answer.tokenAlg === PORTAL_ML_DSA_ALG;

    if (!state) {
      return 'expired';
    }

    const result = await this.dataSource.transaction(async (manager): Promise<RegistrationResult> => {
      // Deleting is what makes the state single-use: of two callbacks, one finds the row.
      const [pending] = await manager.query<
        Array<{ user_id: string; url: string; portal_origin: string; live: boolean }>
      >(
        `WITH spent AS (
           DELETE FROM ci.portal_registration_states
            WHERE state_hash = $1
           RETURNING user_id, url, portal_origin, expires_at
         )
         SELECT user_id, url, portal_origin, expires_at > now() AS live FROM spent`,
        [hashState(state)],
      );

      if (!pending?.live) {
        return 'expired';
      }

      if (error) {
        return error === 'cancelled' ? 'cancelled' : 'failed';
      }

      if (!deviceId || !isSelfHostedDeviceId(deviceId)) {
        return 'failed';
      }

      const { user_id: userId, url, portal_origin: portalOrigin } = pending;

      // One row per address and per id: a Portal that gave this id out before did so for an
      // address that is being replaced.
      await manager.query(
        'DELETE FROM ci.portal_registrations WHERE user_id = $1 AND device_id = $2 AND url <> $3',
        [userId, deviceId, url],
      );
      await manager.query(
        `INSERT INTO ci.portal_registrations (user_id, device_id, url, portal_origin, token_algs, ml_dsa_required)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, url)
         DO UPDATE SET device_id = EXCLUDED.device_id,
                       portal_origin = EXCLUDED.portal_origin,
                       token_algs = EXCLUDED.token_algs,
                       -- Only ever set: a later answer without it must not bring Ed25519 back.
                       ml_dsa_required = ci.portal_registrations.ml_dsa_required OR EXCLUDED.ml_dsa_required,
                       created_at = now()`,
        [userId, deviceId, url, portalOrigin, tokenAlgs, mlDsaRequired],
      );
      await manager.query(
        `DELETE FROM ci.portal_registrations
          WHERE user_id = $1
            AND id NOT IN (
              SELECT id FROM ci.portal_registrations
               WHERE user_id = $1
               ORDER BY created_at DESC, id DESC
               LIMIT $2
            )`,
        [userId, MAX_REGISTRATIONS_PER_USER],
      );

      return 'added';
    });

    this.logger.debug('Companion account registration callback', { result });

    return result;
  }

  async status(userId: string, browserOrigin?: string): Promise<PortalRegistrationStatus> {
    const unavailableReason = this.unavailableReason();
    const companion = await this.federatedIdentityService.listForUser(userId, { oidcOnly: true });
    const rows = await this.dataSource.getRepository(PortalRegistrationEntity).find({
      where: { user_id: userId },
      order: { created_at: 'DESC' },
    });

    return {
      available: unavailableReason === null,
      unavailableReason,
      portalUrl: this.portalOrigin(),
      allowedUrls: this.addable([browserOrigin, configuredOrigin()]),
      companionAccountConnected: companion.length > 0,
      companionSignInAvailable: Boolean(config.auth.oidc.issuerUrl),
      registrations: rows.map((row) => ({
        deviceId: row.device_id,
        resource: applianceAudienceFor(row.device_id),
        url: row.url,
        scope: scopeOfOrigin(row.url),
        portalUrl: row.portal_origin,
        createdAt: row.created_at,
        tokenAlgsCurrent: PORTAL_ACCEPTED_TOKEN_ALGS.every((alg) => row.token_algs?.includes(alg) ?? false),
        postQuantumOnly: row.ml_dsa_required,
      })),
    };
  }

  /** Forget one registration of the user's, or all of them. The Portal keeps its own list. */
  async remove(userId: string, deviceId?: string): Promise<void> {
    await this.dataSource
      .getRepository(PortalRegistrationEntity)
      .delete({ user_id: userId, ...(deviceId !== undefined && { device_id: deviceId }) });
  }

  /** Whether any account here added one of these ids. Asked before the token's user is known. */
  async isRegistered(deviceIds: string[]): Promise<boolean> {
    return this.dataSource.getRepository(PortalRegistrationEntity).existsBy({ device_id: In(deviceIds) });
  }

  /**
   * Whether the Portal said it signs tokens addressed to one of these ids with ML-DSA-65, so an Ed25519
   * one must be refused.
   */
  async requiresMlDsa(deviceIds: string[]): Promise<boolean> {
    return this.dataSource
      .getRepository(PortalRegistrationEntity)
      .existsBy({ device_id: In(deviceIds), ml_dsa_required: true });
  }

  /** Whether any registration here requires ML-DSA-65: then a token without Portal's stamp is refused too. */
  async requiresMlDsaAnywhere(): Promise<boolean> {
    return this.dataSource.getRepository(PortalRegistrationEntity).existsBy({ ml_dsa_required: true });
  }

  /** Whether `userId` added one of these ids. */
  async isRegisteredBy(userId: string, deviceIds: string[]): Promise<boolean> {
    return this.dataSource
      .getRepository(PortalRegistrationEntity)
      .existsBy({ user_id: userId, device_id: In(deviceIds) });
  }
}

/** Most names a callback may give, and the longest: more is not a Portal's answer. */
const MAX_TOKEN_ALGS = 8;
const TOKEN_ALG_NAME = /^[A-Za-z0-9-]{1,32}$/;

/** The callback's `token_algs`: its names, or null when it gives none that fit. */
function parseTokenAlgs(value: string | undefined): string[] | null {
  const names = [...new Set((value ?? '').split(',').map((name) => name.trim()))].filter((name) =>
    TOKEN_ALG_NAME.test(name),
  );

  return names.length > 0 ? names.slice(0, MAX_TOKEN_ALGS) : null;
}

function hashState(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}
