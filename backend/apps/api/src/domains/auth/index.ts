/**
 * This module encapsulates all authentication and session management functionalities.
 * It is responsible for handling user login, issuing JSON Web Tokens (JWTs),
 * validating tokens for protected routes, and managing user sessions.
 *
 * ### Features:
 * - **JWT-based Authentication**: Uses `@nestjs/jwt` to create and validate JWTs.
 *   The `JwtStrategy` is a Passport strategy that automatically handles token
 *   validation on incoming requests.
 * - **Session Management**: The `SessionController` and `SessionService` manage the
 *   lifecycle of user sessions, persisting them in the database via the `SessionEntity`.
 * - **User Integration**: Integrates with the `UserModule` to authenticate users against
 *   the user database.
 * - **Signup Flow**: Includes services for handling signup codes (`SignupCodeService`),
 *   linking the authentication process with user registration.
 *
 * @module AuthModule
 */

import { Module } from '@nestjs/common';
import { JwtModule, type JwtSignOptions } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';

import config from '@ci/configuration';
import { PortabilityModule } from '@ci/domains/portability';
import { UserModule } from '@ci/domains/user';

import { AccountController } from './controllers/AccountController';
import { AccountDataController } from './controllers/AccountDataController';
import { AccountRecoveryController } from './controllers/AccountRecoveryController';
import { ApiKeyController } from './controllers/ApiKeyController';
import { ConnectController } from './controllers/ConnectController';
import { LanternQuayController } from './controllers/LanternQuayController';
import { OidcController } from './controllers/OidcController';
import { PortalRegistrationController } from './controllers/PortalRegistrationController';
import { SessionController } from './controllers/SessionController';
import { SignupCodeController } from './controllers/SignupCodeController';
import { SignupController } from './controllers/SignupController';
import { AccountRecoveryCodeEntity } from './entities/AccountRecoveryCodeEntity';
import { ApiKeyEntity } from './entities/ApiKeyEntity';
import { ConnectCodeEntity } from './entities/ConnectCodeEntity';
import { SessionEntity } from './entities/SessionEntity';
import { SignupCodeEntity } from './entities/SignupCodeEntity';
import { ConnectRequestAuthGuard } from './guards/ConnectRequestAuthGuard';
import { CookieCsrfGuard, CsrfGuard } from './guards/CsrfGuard';
import { AccountRecoveryService } from './services/AccountRecoveryService';
import { ApiKeyService } from './services/ApiKeyService';
import { ApiKeyStrategy } from './services/ApiKeyStrategy';
import { AuthService } from './services/AuthService';
import { ConnectCodeService } from './services/ConnectCodeService';
import { ConnectService } from './services/ConnectService';
import { CsrfService } from './services/CsrfService';
import { HubForwardAuthBridgeService } from './services/HubForwardAuthBridgeService';
import { JwtStrategy } from './services/JwtStrategy';
import { LanternQuayService } from './services/LanternQuayService';
import { LoginThrottleService } from './services/LoginThrottleService';
import { OidcNativeCodeService } from './services/OidcNativeCodeService';
import { SignupCodeService } from './services/SignupCodeService';

/**
 * @internal
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      SessionEntity,
      SignupCodeEntity,
      ApiKeyEntity,
      ConnectCodeEntity,
      AccountRecoveryCodeEntity,
    ]),
    UserModule,
    PortabilityModule,
    PassportModule,
    JwtModule.register({
      secret: config.auth.jwt.authTokenSecret,
      signOptions: {
        expiresIn: config.auth.jwt.authTokenExpiration as JwtSignOptions['expiresIn'],
      },
    }),
  ],
  providers: [
    AuthService,
    AccountRecoveryService,
    HubForwardAuthBridgeService,
    JwtStrategy,
    SignupCodeService,
    CsrfGuard,
    CookieCsrfGuard,
    CsrfService,
    LanternQuayService,
    LoginThrottleService,
    ApiKeyService,
    ApiKeyStrategy,
    OidcNativeCodeService,
    ConnectCodeService,
    ConnectService,
    ConnectRequestAuthGuard,
  ],
  controllers: [
    SessionController,
    SignupController,
    SignupCodeController,
    AccountController,
    AccountRecoveryController,
    AccountDataController,
    ApiKeyController,
    LanternQuayController,
    OidcController,
    ConnectController,
    PortalRegistrationController,
  ],
  exports: [SignupCodeService, ApiKeyService],
})
export class AuthModule {}

export { SignupCodeService };
export { ApiKeyService };
export { signCompanionLink } from './utils/companionLink';

// Provenance, for the surfaces that must tell an installed app apart from the
// owner: the tool gate (which confirms a managed app before anything
// irreversible) and the approval controller (which refuses to take the owner's
// answer from one). Exported from the barrel because `no-cross-domain-internals`
// forbids reaching into `auth/types` from another domain.
export { connectAppNameOf, isManagedAppPrincipal, CONNECT_PROVENANCE } from './types';
export type { ApiKeyProvenance, ValidatedApiKey } from './types';
