import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { FeatureService } from '@ci/common/feature';
import { LoggerService } from '@ci/common/logging';
import { type RawBodyRequest, transportHasBody } from '@ci/common/middleware/BodyParserMiddleware';
import config from '@ci/configuration';

import { IDENTITY_CHALLENGE_PATTERN, type IdentityProofDocument, signIdentityProof } from '../identityProof';
import { readRotationNotice, readUnlinkNotice } from '../keyNotices';
import { type PeerPublicKeySet, isKeySetId, keySetId, readPublicKeySet } from '../keySet';
import { claimedKeyId, header, parseRawJson, publishedBase, signedTargetUri } from '../peerRequest';
import { PeerIdentityService } from '../services/PeerIdentityService';
import { type InviteAcceptance, PeerInviteService } from '../services/PeerInviteService';
import { PeerNoticeService } from '../services/PeerNoticeService';
import { PeerRateLimitService } from '../services/PeerRateLimitService';
import { PeerSignatureService } from '../services/PeerSignatureService';

/** The one refusal any signature failure on these routes produces; the reason is logged, not returned. */
const SIGNATURE_REFUSED = 'Invalid signature';

/**
 * `/agent/v1` routes for LINKING people, beside the ask routes in
 * `PeerAskController`: the identity proof another box checks before it links
 * someone here.
 *
 * Same gates as the ask surface: dark unless the `ask` feature is on, and
 * refused unless this box publishes the address peers reach it at
 * (`peers.memoryEndpoint`), because every proof names that address.
 */
@Controller('agent/v1')
export class PeerExchangeController {
  constructor(
    private readonly identityService: PeerIdentityService,
    private readonly inviteService: PeerInviteService,
    private readonly noticeService: PeerNoticeService,
    private readonly signatureService: PeerSignatureService,
    private readonly rateLimitService: PeerRateLimitService,
    private readonly featureService: FeatureService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(PeerExchangeController.name);
  }

  /**
   * Prove that this box holds the key set `keyId` names, at the address it
   * publishes, in answer to the caller's `challenge`. See `identityProof.ts`.
   *
   * A key set nobody here holds (or one retired by a rotation) is a 404. That
   * tells the caller only whether a key set THEY ALREADY KNOW lives here, and a
   * `ck1:` id is a 256-bit hash nobody can guess, so it lists no one.
   */
  @Get('identity/:keyId')
  async identity(
    @Param('keyId') keyId: string,
    @Query('challenge') challenge: string | undefined,
  ): Promise<IdentityProofDocument> {
    const endpoint = await this.openEndpoint();

    if (!isKeySetId(keyId) || typeof challenge !== 'string' || !IDENTITY_CHALLENGE_PATTERN.test(challenge)) {
      throw new BadRequestException('Malformed identity request');
    }

    await this.rateLimitService.consumeExchange({ issuer: 'identity', subject: keyId });

    const identity = await this.identityService.findActiveByKeyId(keyId);
    if (identity == null) {
      throw new NotFoundException('Not found');
    }

    return signIdentityProof(identity.signer, { endpoint, challenge });
  }

  /**
   * Another person's box accepting one of this box's invites. The request is
   * signed by the accepting person's own key set, and its body names that same
   * key set and carries its public keys;
   * see {@link PeerInviteService.receive} for what is checked after that.
   */
  @Post('invites/accept')
  @HttpCode(200)
  async acceptInvite(@Req() request: RawBodyRequest): Promise<InviteAcceptance> {
    const endpoint = await this.openEndpoint();
    const body = parseRawJson(request.rawBody);
    const sender = await this.signedBy(request, endpoint, 'invite', senderKeysIn(body, 'keys'));

    return this.inviteService.receive(sender, body);
  }

  /**
   * "I have a new key set": signed by the key set the recipient's link names,
   * carrying a proof made with the new one. The answer is the same whether or not a
   * link matched, so it tells the caller nothing about who is linked here.
   */
  @Post('key-rotation')
  @HttpCode(200)
  async keyRotation(@Req() request: RawBodyRequest): Promise<{ ok: true }> {
    const endpoint = await this.openEndpoint();
    const body = parseRawJson(request.rawBody);
    const sender = await this.signedBy(request, endpoint, 'rotation', senderKeysIn(body, 'oldKeys'));
    const notice = readRotationNotice(body);

    if (notice == null || notice.oldKeyId !== sender) {
      throw new BadRequestException('Malformed key rotation');
    }

    await this.noticeService.applyRotation(notice);

    return { ok: true };
  }

  /** "I ended our link": signed by the sender's key; ends the recipient's link to them. Same answer either way. */
  @Post('unlink')
  @HttpCode(200)
  async unlink(@Req() request: RawBodyRequest): Promise<{ ok: true }> {
    const endpoint = await this.openEndpoint();
    const body = parseRawJson(request.rawBody);
    const sender = await this.signedBy(request, endpoint, 'unlink', senderKeysIn(body, 'keys'));
    const notice = readUnlinkNotice(body);

    if (notice == null) {
      throw new BadRequestException('Malformed unlink');
    }

    await this.noticeService.applyUnlink(sender, notice.recipient);

    return { ok: true };
  }

  /**
   * The `ck1:` id of the key set that signed `request`, once BOTH signatures
   * have been verified against `senderKeys`. These routes are reached before
   * any link exists (an invite) or about a link the sender names, and a `ck1:`
   * id does not spell out its keys, so the body carries them. They count only
   * if they hash to the signature's `keyid`: that is the same check a link's
   * stored keys passed when the link was made, so verifying against them is
   * verifying against the key set the id names.
   */
  private async signedBy(
    request: RawBodyRequest,
    endpoint: string,
    bucket: string,
    senderKeys: PeerPublicKeySet | null,
  ): Promise<string> {
    const keyid = claimedKeyId(request);
    if (keyid == null || !isKeySetId(keyid)) {
      throw new UnauthorizedException(SIGNATURE_REFUSED);
    }

    await this.rateLimitService.consumeExchange({ issuer: bucket, subject: keyid });

    const targetUri = signedTargetUri(endpoint, request.originalUrl ?? request.url);
    if (targetUri == null || senderKeys == null || keySetId(senderKeys) !== keyid) {
      throw new UnauthorizedException(SIGNATURE_REFUSED);
    }

    const verification = await this.signatureService.verifyInbound({
      method: request.method,
      targetUri,
      signatureInput: header(request, 'signature-input'),
      signature: header(request, 'signature'),
      contentDigestHeader: header(request, 'content-digest'),
      transportHasBody: transportHasBody(request.headers),
      rawBody: request.rawBody,
      peerKeySet: senderKeys,
    });

    if (!verification.ok) {
      this.logger.warn(`peer ${bucket} refused: signature ${verification.reason}`);
      throw new UnauthorizedException(SIGNATURE_REFUSED);
    }

    return keyid;
  }

  private async openEndpoint(): Promise<string> {
    if (!(await this.featureService.isFeatureEnabled('ask'))) {
      throw new ServiceUnavailableException('Peer asks are not enabled');
    }

    const endpoint = publishedBase(config.peers?.memoryEndpoint);
    if (endpoint == null) {
      throw new ServiceUnavailableException('Peer asks are not enabled');
    }

    return endpoint;
  }
}

/** The sender's public keys from `body[field]`, or null when they are not a key set. */
function senderKeysIn(body: unknown, field: string): PeerPublicKeySet | null {
  return typeof body === 'object' && body != null
    ? readPublicKeySet((body as Record<string, unknown>)[field])
    : null;
}
