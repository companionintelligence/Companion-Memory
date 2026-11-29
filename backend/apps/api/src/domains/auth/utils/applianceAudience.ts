import config from '@ci/configuration';

/**
 * The contract CI-Portal and Memory share for addressing a Portal token to one appliance.
 *
 * CI-Portal's `apps/hono-app/src/domains/core/services/applianceAudience.ts` holds the other half.
 * The two must agree on every value here:
 *
 * - An appliance is named by `urn:ci:device:<device id>`, where the device id is the Hub's own id,
 *   the one the Hub pairs with and passes to its apps as `HUB_DEVICE_ID`.
 * - A token addressed to an appliance carries that URN as a second `aud` value, after the client id:
 *   `"aud": ["ci-server", "urn:ci:device:<id>"]`, with `"azp"` naming the client.
 * - Every token a Portal mints once it can address tokens carries `"ci_appliance_binding": 1`, so a
 *   token without an appliance audience from that Portal is known to be unaddressed rather than
 *   older than the feature.
 * - The phone signs in once and holds the authorization code. It lists the person's Memories with
 *   that unspent code (`POST /api/users/me/apps/by-code`, body `{"code", "code_verifier"}`), then
 *   spends the code on the one picked, adding `resource=urn:ci:device:<device id>` (the value the
 *   list gives for it) to the code exchange. The Portal honours the resource only for client
 *   `ci-server` with the on-device redirect `companion://auth/callback`, and only for a person in an
 *   organization that device is registered to. A resource it won't honour is 400 `invalid_target`,
 *   before the code is spent; an unknown, expired or spent code is `invalid_grant`. No refresh grant
 *   returns an id_token, so a code exchange is the only way to get one. The phone side is in
 *   `frontend/apps/web/src/pages/DeviceConnectPage/oidc.ts`.
 * - A Memory's own "Sign in with Companion" gets a stamped id_token with no appliance audience. It
 *   is a credential at no Memory: a stamped token issued to {@link MEMORY_SIGN_IN_CLIENT} and not
 *   addressed to this appliance is refused (`PortalTokenService.authorityFor`).
 * - A Memory no Hub installed can be added to one person's Companion account
 *   (`PortalRegistrationService`). The Portal gives it an id of the form `sh-<uuid>` and names it
 *   `urn:ci:device:sh-<uuid>`; for that kind of entry it also honours `resource` for the browser
 *   extension and Companion Capture. Such an audience names this appliance only for the person who
 *   added it.
 */
export const APPLIANCE_AUDIENCE_PREFIX = 'urn:ci:device:';

/**
 * The client every Memory signs its users in as, and the phone app too (`OidcController`,
 * `DeviceConnectPage/oidc.ts`). A token issued to it is only ever meant for one Memory, so from a
 * Portal that addresses tokens it counts here only when it is addressed here.
 */
export const MEMORY_SIGN_IN_CLIENT = 'ci-server';

/** The claim a Portal that addresses tokens to appliances puts on every token it mints. */
export const APPLIANCE_BINDING_CLAIM = 'ci_appliance_binding';

/** The audience value naming the appliance with this Hub device id. */
export function applianceAudienceFor(deviceId: string): string {
  return `${APPLIANCE_AUDIENCE_PREFIX}${deviceId}`;
}

/** Whether an `aud` value names an appliance (any appliance), rather than a client. */
export function isApplianceAudience(value: string): boolean {
  return value.startsWith(APPLIANCE_AUDIENCE_PREFIX) && value.length > APPLIANCE_AUDIENCE_PREFIX.length;
}

/** The ids CI-Portal mints for a Memory its owner added to their account: `sh-<uuid>`. */
const SELF_HOSTED_DEVICE_ID = /^sh-[0-9a-f-]{36}$/;

/** Whether `value` is an id of that kind. A Hub's device id never is. */
export function isSelfHostedDeviceId(value: string): boolean {
  return SELF_HOSTED_DEVICE_ID.test(value);
}

/** The self-hosted device id an `aud` value names, or null for any other value. */
export function selfHostedDeviceIdOf(audience: string): string | null {
  if (!isApplianceAudience(audience)) {
    return null;
  }

  const deviceId = audience.slice(APPLIANCE_AUDIENCE_PREFIX.length);

  return isSelfHostedDeviceId(deviceId) ? deviceId : null;
}

/**
 * This appliance's own audience, or null when it has none.
 *
 * `auth.portal.applianceAudience` (`PORTAL_APPLIANCE_AUDIENCE`) wins when set. Otherwise it is
 * derived from the Hub device id the Hub already passes in (`HUB_DEVICE_ID`). An install without a
 * Hub has neither, so no Portal token is ever addressed to it.
 *
 * A configured bare device id is read as that device's audience. Taken as it stands it could
 * never equal an `aud` value the Portal writes, and every token addressed here would be refused
 * as addressed elsewhere.
 */
export function thisApplianceAudience(): string | null {
  const configured = config.auth.portal.applianceAudience?.trim();
  if (configured) {
    return isApplianceAudience(configured) ? configured : applianceAudienceFor(configured);
  }

  const deviceId = config.ciPortal.deviceId?.trim();

  return deviceId ? applianceAudienceFor(deviceId) : null;
}

/** Whether a verified token's claims say the Portal that minted it addresses tokens to appliances. */
export function mintedByAddressingPortal(payload: Record<string, unknown>): boolean {
  const marker = payload[APPLIANCE_BINDING_CLAIM];

  return typeof marker === 'number' && marker >= 1;
}
