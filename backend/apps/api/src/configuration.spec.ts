import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import config, {
  acceptsUnsignedPeerAsks,
  ConfigSchema,
  isGeocodingConfigured,
  resolveGeocodingPortalBaseUrl,
} from './configuration';

/**
 * Covers the geocoding portalBaseUrl fallback (previously an inline `if` at
 * module-parse time with zero coverage): an explicit GEOCODING_PORTAL_BASE_URL
 * wins, otherwise the box's existing Portal URL (ciPortal.url / CI_CLOUD_URL)
 * is reused so a box that already talks to Portal needs no extra env var.
 */
describe('resolveGeocodingPortalBaseUrl', () => {
  it('keeps an explicitly configured portalBaseUrl as-is', () => {
    expect(resolveGeocodingPortalBaseUrl('https://geocode.example.com', 'https://cloud.example.com')).toBe(
      'https://geocode.example.com',
    );
  });

  it('falls back to ciPortal.url when portalBaseUrl is unset (empty string)', () => {
    expect(resolveGeocodingPortalBaseUrl('', 'https://cloud.example.com')).toBe('https://cloud.example.com');
  });

  it('uses the production Portal when neither is configured', () => {
    expect(resolveGeocodingPortalBaseUrl('', undefined)).toBe('https://hub.ci.computer');
    expect(resolveGeocodingPortalBaseUrl('', '')).toBe('https://hub.ci.computer');
  });

  it('is not overridden by the shipped defaults, which would send a dev Portal key to production', () => {
    const defaults = JSON.parse(readFileSync(join(__dirname, '../config/default.json'), 'utf8'));

    expect(defaults.geocoding.portalBaseUrl).toBe('');
  });

  it('does not fall back when ciPortal.url is undefined but portalBaseUrl is set', () => {
    expect(resolveGeocodingPortalBaseUrl('https://geocode.example.com', undefined)).toBe(
      'https://geocode.example.com',
    );
  });
});

/**
 * A base URL with no device key used to produce zero warnings anywhere except
 * a private, latched, log-only line inside PortalGeocodeProvider — this is
 * the ONE function a boot-time warning, PortalGeocodeProvider's own gate, and
 * a per-place "pending enrichment" signal all share, so they cannot disagree
 * about what "configured" means.
 */
describe('isGeocodingConfigured', () => {
  it('is false for the default (portal) provider with neither a base URL nor a device key', () => {
    expect(
      isGeocodingConfigured({
        geocoding: { provider: 'portal', portalBaseUrl: '' },
        ciPortal: { apiKey: '' },
      }),
    ).toBe(false);
  });

  it('is false for portal with a base URL but no device key — the exact gap that produced zero warnings', () => {
    expect(
      isGeocodingConfigured({
        geocoding: { provider: 'portal', portalBaseUrl: 'https://hub.ci.computer' },
        ciPortal: { apiKey: '' },
      }),
    ).toBe(false);
  });

  it('is false for portal with a device key but no base URL', () => {
    expect(
      isGeocodingConfigured({
        geocoding: { provider: 'portal', portalBaseUrl: '' },
        ciPortal: { apiKey: 'device-key' },
      }),
    ).toBe(false);
  });

  it('is true for portal once both are set', () => {
    expect(
      isGeocodingConfigured({
        geocoding: { provider: 'portal', portalBaseUrl: 'https://hub.ci.computer' },
        ciPortal: { apiKey: 'device-key' },
      }),
    ).toBe(true);
  });

  it('checks apiKey, not the portal fields, when the provider is google', () => {
    expect(
      isGeocodingConfigured({
        geocoding: { provider: 'google', apiKey: '', portalBaseUrl: 'https://hub.ci.computer' },
        ciPortal: { apiKey: 'device-key' },
      }),
    ).toBe(false);
    expect(
      isGeocodingConfigured({
        geocoding: { provider: 'google', apiKey: 'google-key', portalBaseUrl: '' },
        ciPortal: { apiKey: '' },
      }),
    ).toBe(true);
  });

  it('checks only the Photon server address when the provider is photon', () => {
    const ciPortal = { apiKey: '' };
    const portal = { provider: 'photon', portalBaseUrl: 'https://hub.ci.computer' };

    expect(isGeocodingConfigured({ geocoding: { ...portal, photonBaseUrl: '' }, ciPortal })).toBe(false);
    expect(isGeocodingConfigured({ geocoding: { ...portal, photonBaseUrl: 'photon:2322' }, ciPortal })).toBe(
      false,
    );
    expect(
      isGeocodingConfigured({ geocoding: { ...portal, photonBaseUrl: 'http://photon:2322' }, ciPortal }),
    ).toBe(true);
  });
});

/**
 * `scheduled.entity.promotion` gated one cron, `EntityPromotionCron`, whose
 * backing table `ci.promotion_candidates` was dropped by
 * `20260816010000_context_prompts_and_drop_promotion_candidates`. Both are gone.
 *
 * A feature flag lives in three files that have to agree — the default, the
 * env-var mapping and the schema — and only one of the three fails loudly on
 * its own: `booleanStringSchema` carries no default, so a schema entry with
 * nothing behind it is a boot crash. A leftover default or env mapping is
 * silently stripped by zod instead, and survives as a knob that does nothing.
 */
describe('retired feature flags', () => {
  function featureKeysIn(file: string): string[] {
    const contents = JSON.parse(readFileSync(join(__dirname, '..', 'config', file), 'utf8')) as {
      features: Record<string, unknown>;
    };

    return Object.keys(contents.features).sort();
  }

  const resolvedKeys = Object.keys(config.features).sort();

  it('leaves no trace of scheduled.entity.promotion in the resolved config', () => {
    expect(resolvedKeys).not.toContain('scheduled.entity.promotion');
  });

  it('leaves none in the default or the env-var mapping either', () => {
    expect(featureKeysIn('default.json')).not.toContain('scheduled.entity.promotion');
    expect(featureKeysIn('custom-environment-variables.json')).not.toContain('scheduled.entity.promotion');
  });

  it('keeps the three files describing the same set of flags', () => {
    // The stripping is what makes drift invisible, so this holds for every
    // flag rather than only the retired one.
    expect(featureKeysIn('default.json')).toEqual(resolvedKeys);
    expect(featureKeysIn('custom-environment-variables.json')).toEqual(resolvedKeys);
  });
});

describe('media.videoPlayback.maxEdge', () => {
  function mappingIn(file: string): unknown {
    const contents = JSON.parse(readFileSync(join(__dirname, '..', 'config', file), 'utf8')) as {
      media?: { videoPlayback?: { maxEdge?: unknown } };
    };

    return contents.media?.videoPlayback?.maxEdge;
  }

  // 1080p is the measured default (2026-09-22: 4K costs ~4.5× the storage
  // of 1080p and is downscaled on display anyway); the operator override is
  // the one env var, parsed as a number so `0` (original resolution) survives.
  it('defaults to 1920 and is overridable through CI_MEDIA_VIDEO_PLAYBACK_MAX_EDGE', () => {
    expect(config.media.videoPlayback.maxEdge).toBe(1920);
    expect(mappingIn('default.json')).toBe(1920);
    expect(mappingIn('custom-environment-variables.json')).toEqual({
      __name: 'CI_MEDIA_VIDEO_PLAYBACK_MAX_EDGE',
      __format: 'json',
    });
  });
});

/**
 * `peers.localPubEnabled` decides whether this box opens connections to a host somebody typed, so
 * its three moving parts are pinned together: the shipped default is OFF, the env var that sets it
 * is the documented one, and the schema reads the STRING an env var carries correctly. The last is
 * why it is a `booleanStringSchema` and not `z.coerce.boolean()`, which reads the string "false" as
 * true; every other test of the lookup sets the flag by hand on a mocked config and would not notice.
 */
describe('peers.localPubEnabled', () => {
  function peersIn(file: string): Record<string, unknown> {
    const contents = JSON.parse(readFileSync(join(__dirname, '..', 'config', file), 'utf8')) as {
      peers?: Record<string, unknown>;
    };

    return contents.peers ?? {};
  }

  const field = ConfigSchema.shape.peers.shape.localPubEnabled;

  it('ships off, and the real parsed configuration is off unless the environment says otherwise', () => {
    expect(peersIn('default.json').localPubEnabled).toBe(false);
    if (process.env.CI_PEER_LOCAL_PUB_ENABLED === undefined) {
      expect(config.peers.localPubEnabled).toBe(false);
    }
  });

  it('is set through CI_PEER_LOCAL_PUB_ENABLED', () => {
    expect(peersIn('custom-environment-variables.json').localPubEnabled).toBe('CI_PEER_LOCAL_PUB_ENABLED');
  });

  it('reads the strings an environment variable carries', () => {
    expect(field.parse(undefined)).toBe(false);
    expect(field.parse('true')).toBe(true);
    expect(field.parse('false')).toBe(false);
    expect(field.parse(true)).toBe(true);
    expect(field.parse(false)).toBe(false);
  });

  it('refuses anything else rather than guessing, so a typo cannot switch it on', () => {
    for (const value of ['yes', '1', 'TRUE', 'on', '', ' true']) {
      expect(field.safeParse(value).success).toBe(false);
    }
  });
});

/**
 * `auth.hubForwardAuth.requireAudience` decides whether an unbound forward-auth triple (no audience,
 * no nonce, replayable by any sibling app behind the Hub) can sign anyone in. The schema default,
 * the shipped default and the env var are pinned together, so none of them drifts back to `auto`.
 */
describe('auth.hubForwardAuth.requireAudience', () => {
  const field = ConfigSchema.shape.auth.shape.hubForwardAuth.shape.requireAudience;

  function hubForwardAuthIn(file: string): Record<string, unknown> {
    const contents = JSON.parse(readFileSync(join(__dirname, '..', 'config', file), 'utf8')) as {
      auth?: { hubForwardAuth?: Record<string, unknown> };
    };

    return contents.auth?.hubForwardAuth ?? {};
  }

  it('defaults to "true" in the schema when nothing sets it', () => {
    expect(field.parse(undefined)).toBe('true');
  });

  it('ships "true" and is set through CI_HUB_FORWARD_AUTH_REQUIRE_AUDIENCE', () => {
    expect(hubForwardAuthIn('default.json').requireAudience).toBe('true');
    expect(hubForwardAuthIn('custom-environment-variables.json').requireAudience).toBe(
      'CI_HUB_FORWARD_AUTH_REQUIRE_AUDIENCE',
    );
  });

  it('still parses the legacy values, and nothing else', () => {
    for (const value of ['auto', 'true', 'false']) {
      expect(field.parse(value)).toBe(value);
    }

    for (const value of ['TRUE', 'yes', '', 'off']) {
      expect(field.safeParse(value).success).toBe(false);
    }
  });
});

/**
 * The boot-time warning for token-only peer asks. With an audience bound and the signature
 * requirement turned off (it ships on), `PeerAskController` serves a Portal-token ask that carries
 * no signature from a peer whose link records no key, so the token alone authenticates it. The
 * warning is what tells the operator who turned it off.
 */
describe('acceptsUnsignedPeerAsks', () => {
  it('ships with the signature requirement on', () => {
    const contents = JSON.parse(readFileSync(join(__dirname, '..', 'config', 'default.json'), 'utf8')) as {
      peers: { requireHttpSignature: unknown };
    };

    expect(contents.peers.requireHttpSignature).toBe(true);
  });

  it('is true once an audience is bound and signatures are not required', () => {
    expect(acceptsUnsignedPeerAsks({ audience: 'ci-server-box-a', requireHttpSignature: false })).toBe(true);
    expect(acceptsUnsignedPeerAsks({ audience: 'ci-server-box-a' })).toBe(true);
  });

  it('is false when signatures are required', () => {
    expect(acceptsUnsignedPeerAsks({ audience: 'ci-server-box-a', requireHttpSignature: true })).toBe(false);
  });

  it('is false with no audience, where the controller refuses every Portal-token ask anyway', () => {
    expect(acceptsUnsignedPeerAsks({ requireHttpSignature: false })).toBe(false);
    expect(acceptsUnsignedPeerAsks({ audience: '', requireHttpSignature: false })).toBe(false);
    expect(acceptsUnsignedPeerAsks({ audience: '   ', requireHttpSignature: false })).toBe(false);
  });
});
