/**
 * The geocode domain resolves free-text location names into PostGIS coordinates
 * and coordinates back into readable place names (geodata-plan Phase 1).
 *
 * ### Key components
 * - **GeocodeService**: cache-aware orchestration — canonicalizes the query,
 *   checks ci.geocode_cache, calls the provider on a miss, branches on the
 *   provider `status` (NOT HTTP code), writes the (possibly negative) cache row,
 *   and returns a PostGIS-ready Point with a precision-derived confidence.
 * - **PortalGeocodeProvider**: the default. All egress goes through CI-Portal,
 *   which holds the provider key and fronts a cache shared by every appliance —
 *   the appliance's own cache kills repeats within one user, Portal's kills them
 *   across all users.
 * - **GoogleGeocodeProvider**: direct-key fallback for deployments with no
 *   Portal reachability.
 * - **PhotonGeocodeProvider**: a Photon server we run ourselves, so lookups cost
 *   nothing and stay on our own machines (infrastructure/photon).
 * - **GeocodeBatchListener**: PGBoss `@OnEvent` worker for
 *   {@link GeocodeBatchRequestEvent}; concurrency-capped backfill that writes
 *   coordinates + confidence back onto events.
 *
 * Exactly one provider is bound to the {@link GEOCODE_PROVIDER} token, chosen by
 * `config.geocoding.provider`, so the orchestration stays provider-agnostic.
 *
 * @module GeocodeModule
 */

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import config from '@ci/configuration';
import { EventsModule } from '@ci/domains/events';
import { MemoryModule } from '@ci/domains/memory';

import { GeocodeCacheEntity } from './entities/GeocodeCacheEntity';
import { GeocodeBatchListener } from './listeners/GeocodeBatchListener';
import { GEOCODE_PROVIDER } from './services/GeocodeProvider';
import { GeocodeService } from './services/GeocodeService';
import { GoogleGeocodeProvider } from './services/GoogleGeocodeProvider';
import { PhotonGeocodeProvider } from './services/PhotonGeocodeProvider';
import { PortalGeocodeProvider } from './services/PortalGeocodeProvider';

/**
 * Picks which provider class backs {@link GEOCODE_PROVIDER}. Portal by default:
 * the appliance must not hold a provider key or call Google directly. `google`
 * stays reachable via GEOCODING_PROVIDER for a box that cannot reach Portal, and
 * `photon` for one that can reach a Photon server of our own.
 * Pulled out to a pure function (rather than inlined in the `providers` array
 * below) so the real DI wiring's selection logic is unit-testable without
 * booting Nest.
 */
export function selectGeocodeProviderClass(
  provider: string,
): typeof GoogleGeocodeProvider | typeof PhotonGeocodeProvider | typeof PortalGeocodeProvider {
  switch (provider) {
    case 'google':
      return GoogleGeocodeProvider;
    case 'photon':
      return PhotonGeocodeProvider;
    default:
      return PortalGeocodeProvider;
  }
}

/**
 * @internal
 */
@Module({
  imports: [TypeOrmModule.forFeature([GeocodeCacheEntity]), EventsModule, MemoryModule],
  providers: [
    GeocodeService,
    GeocodeBatchListener,
    // All are registered so any can be selected without a module rebuild; only
    // the one bound below is ever asked for a lookup, and constructing the others
    // costs nothing (they only read config in their constructor).
    GoogleGeocodeProvider,
    PhotonGeocodeProvider,
    PortalGeocodeProvider,
    {
      provide: GEOCODE_PROVIDER,
      useExisting: selectGeocodeProviderClass(config.geocoding.provider),
    },
  ],
  exports: [GeocodeService],
})
export class GeocodeModule {}

export { GeocodeService } from './services/GeocodeService';
export { GeocodeCacheEntity } from './entities/GeocodeCacheEntity';
export { GEOCODE_PROVIDER } from './services/GeocodeProvider';
export type { GeocodePoint, GeocodeProvider, GeocodeProviderResult } from './services/GeocodeProvider';
export { PortalGeocodeProvider } from './services/PortalGeocodeProvider';
export { isVirtualLocation, isUriLocation } from './util/virtualLocations';
export {
  hasPrivateLabel,
  isPrivateSemanticType,
  metersBetween,
  nearPrivatePoint,
  PLACE_ID_METADATA_KEY,
  placeIdSql,
  PRIVATE_PLACE_METADATA_KEY,
  PRIVATE_PLACE_RADIUS_METERS,
  PRIVATE_POINTS_SQL,
  PRIVATE_SEMANTIC_TYPES,
  type PrivatePoint,
  privateLabelSql,
  privateSemanticTypeSql,
  reverseBackfillSql,
  SEMANTIC_TYPE_METADATA_KEY,
  sharesPrivatePlaceSql,
} from './util/privatePlaces';
