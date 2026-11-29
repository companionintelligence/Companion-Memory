import { Injectable } from '@nestjs/common';

import { JwtOrPortalAuthGuard } from './JwtOrPortalAuthGuard';
import type { PortalPrincipal } from './PortalTokenVerifier';

/**
 * `POST /keys`: everyone {@link JwtOrPortalAuthGuard} admits, and a capture client's Portal token
 * addressed to this appliance (the browser extension or Companion Capture signing in to a Memory
 * its person added to their account).
 *
 * That token may mint a key confined to the capture scope and nothing more
 * (`captureKeyRequest`), which is what it can already do itself; the handler reads
 * `request.portalPrincipal.captureKeysOnly` and confines the key. Use it on key creation only:
 * listing, changing and revoking keys stay behind {@link JwtOrPortalAuthGuard}.
 */
@Injectable()
export class KeyMintAuthGuard extends JwtOrPortalAuthGuard {
  protected admits(principal: PortalPrincipal): boolean {
    return super.admits(principal) || principal.mintsCaptureKeys === true;
  }
}
