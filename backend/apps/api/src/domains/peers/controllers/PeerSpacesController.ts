import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { z } from 'zod/v3';

import { Context, type RequestContext } from '@ci/common/context';
import { FeatureService } from '@ci/common/feature';
import { JwtOrPortalAuthGuard } from '@ci/common/guards';
import { question } from '@ci/domains/memory/spaces/SpaceStore';

import { PeerIdentityService } from '../services/PeerIdentityService';
import { PeerSignatureService } from '../services/PeerSignatureService';
import { peerEgressFetch } from '../urlPolicy';

const queryInput = z.strictObject({
  peerId: z.string().uuid(),
  request: z.union([
    z.strictObject({ action: z.literal('list') }),
    z.strictObject({
      action: z.literal('ask'),
      id: z.string().uuid(),
      question: question.refine((q) => !!q.revision && q.mode !== 'changes'),
    }),
  ]),
});
const label = z.string().min(1).max(160);
const number = z.number().finite();
const count = number.int().nonnegative();
const time = z.string().datetime({ offset: true });
const confidence = number.min(0).max(1);
const catalog = z.object({
  spaces: z
    .array(
      z.object({
        id: z.string().uuid(),
        name: label,
        owner: z.literal(false),
        revision: count.positive(),
        simulated: z.boolean(),
        publishedAt: time,
      }),
    )
    .max(100),
});
// A remote response is always data. Strip unknown fields, links and privilege flags.
const response = z.object({
  space: z.string().uuid(),
  revision: count.positive(),
  matched: count,
  nextOffset: count.nullable(),
  reviewedObjects: count.optional(),
  unlinkedSightings: count.optional(),
  rows: z
    .array(
      z.object({
        id: label.optional(),
        label,
        positionM: z.tuple([number, number, number]).nullish(),
        geo: z
          .object({
            lat: number.min(-90).max(90),
            lon: number.min(-180).max(180),
            accuracyM: number.nonnegative().nullable(),
            approximate: z.boolean(),
          })
          .nullish(),
        frame: z.union([label, count]).optional(),
        scanId: label.optional(),
        capturedAt: time.nullish(),
        confidence: confidence.nullish(),
        observations: z
          .array(
            z.object({
              observedLabel: label.optional(),
              scanId: label,
              objectId: label,
              source: label,
              capturedAt: time.nullable(),
              confidence: confidence.nullable(),
            }),
          )
          .max(200)
          .optional(),
      }),
    )
    .max(50),
});

@Controller('spaces/peers')
@UseGuards(JwtOrPortalAuthGuard)
export class PeerSpacesController {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly identity: PeerIdentityService,
    private readonly signatures: PeerSignatureService,
    private readonly features: FeatureService,
  ) {}

  private async account(ctx: RequestContext) {
    if (!ctx.userId || !(await this.features.isFeatureEnabled('ask'))) {
      throw new UnauthorizedException();
    }

    return ctx.userId;
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async links(@Context() ctx: RequestContext) {
    const user = await this.account(ctx);

    return this.db.query(
      `SELECT id,coalesce(nullif(display_name,''),peer_handle) AS name,peer_handle AS handle
      FROM ci.peer_links WHERE owner_user_id=$1 AND status='active' AND revoked_at IS NULL
      AND peer_issuer='did:key' AND peer_subject LIKE 'did:key:z6Mk%' ORDER BY peer_handle`,
      [user],
    );
  }

  @Post('query')
  @Header('Cache-Control', 'private, no-store')
  async query(@Context() ctx: RequestContext, @Body() input: unknown) {
    const user = await this.account(ctx);
    const parsed = queryInput.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException('Invalid Place request');
    }

    const { peerId, request } = parsed.data;
    const [peer] = await this.db.query(
      `SELECT memory_endpoint FROM ci.peer_links
      WHERE owner_user_id=$1 AND id=$2 AND status='active' AND revoked_at IS NULL
      AND peer_issuer='did:key' AND peer_subject LIKE 'did:key:z6Mk%'`,
      [user, peerId],
    );
    if (!peer) {
      throw new UnauthorizedException();
    }

    const url = peer.memory_endpoint.replace(/\/+$/, '') + '/scanned-places';
    const body = JSON.stringify(request);
    const { signer } = await this.identity.identityFor(user);
    const signature = this.signatures.signOutbound({ method: 'POST', targetUri: url, body }, signer);
    if (!signature) {
      throw new UnauthorizedException();
    }

    try {
      const reply = await peerEgressFetch(url, {
        method: 'POST',
        body,
        headers: {
          ...signature,
          authorization: 'Bearer keri',
          'content-type': 'application/json',
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(12000),
      });
      const limit = 4 * 1024 * 1024;
      if (!reply.ok || !reply.body || Number(reply.headers.get('content-length')) > limit) {
        await reply.body?.cancel();
        throw new Error('Place unavailable');
      }

      const reader = reply.body.getReader();
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }

          size += value.byteLength;
          if (size > limit) {
            await reader.cancel();
            throw new Error('Place response too large');
          }

          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }

      const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (request.action === 'list') {
        return catalog.parse(data);
      }

      const answer = response.parse(data);
      if (answer.space !== request.id || answer.revision !== request.question.revision) {
        throw new Error('Place changed');
      }

      return answer;
    } catch {
      throw new BadGatewayException('Place unavailable or changed. Refresh the linked Memory.');
    }
  }
}
