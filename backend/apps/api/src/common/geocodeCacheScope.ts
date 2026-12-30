import { createHash } from 'node:crypto';

import config from '@ci/configuration';

/**
 * Keep the existing Portal keys so a rollout cannot rebill a whole appliance.
 * A private server, a new map extract or a change of matching rules gets its own
 * namespace. Never persist the endpoint itself (it could contain credentials).
 */
export function geocodeCacheScope(): string {
  const { provider, photonBaseUrl, photonCoverage, portalBaseUrl } = config.geocoding;
  const origin = (provider === 'photon' ? photonBaseUrl : portalBaseUrl)?.trim().replace(/\/+$/, '');
  if (provider === 'google') {
    return 'google:v1';
  }

  if (provider === 'portal' && (!origin || origin === 'https://hub.ci.computer')) {
    return 'portal:v1';
  }

  const fingerprint = createHash('sha256')
    .update(origin ?? '')
    .digest('hex');

  return provider === 'photon' ? `photon:v2:${photonCoverage}:${fingerprint}` : `portal:v1:${fingerprint}`;
}

export function scopedGeocodeHash(canonical: string): string {
  const scope = geocodeCacheScope();

  return createHash('sha256')
    .update(scope === 'portal:v1' ? canonical : scope + '\0' + canonical)
    .digest('hex');
}
