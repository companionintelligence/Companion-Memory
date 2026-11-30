import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { PORTAL_TOKEN_VERIFIER } from '@ci/common/guards/PortalTokenVerifier';
import { UserModule } from '@ci/domains/user';

import { FederatedIdentityEntity } from './entities/FederatedIdentityEntity';
import { PortalRegistrationEntity } from './entities/PortalRegistrationEntity';
import { PortalRegistrationStateEntity } from './entities/PortalRegistrationStateEntity';
import { FederatedIdentityService } from './services/FederatedIdentityService';
import { PortalRegistrationService } from './services/PortalRegistrationService';
import { PortalTokenService } from './services/PortalTokenService';

/**
 * Provides the portal-token verifier globally (under PORTAL_TOKEN_VERIFIER) so
 * JwtOrApiKeyAuthGuard — applied across every domain — can validate portal-issued
 * OIDC tokens everywhere CI-Server auth is enforced. The verifier reads the
 * Companion account registrations, so their service lives here too;
 * `PortalRegistrationController` (AuthModule) uses it.
 */
@Global()
@Module({
  imports: [
    UserModule,
    TypeOrmModule.forFeature([
      FederatedIdentityEntity,
      PortalRegistrationEntity,
      PortalRegistrationStateEntity,
    ]),
  ],
  providers: [
    FederatedIdentityService,
    PortalRegistrationService,
    PortalTokenService,
    { provide: PORTAL_TOKEN_VERIFIER, useExisting: PortalTokenService },
  ],
  exports: [PORTAL_TOKEN_VERIFIER, FederatedIdentityService, PortalRegistrationService],
})
export class PortalAuthModule {}
