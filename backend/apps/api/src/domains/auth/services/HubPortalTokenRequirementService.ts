import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { LoggerService } from '@ci/common/logging';

import { HubPortalTokenRequirementEntity } from '../entities/HubPortalTokenRequirementEntity';

/**
 * What this Memory's Hub says about the Portal tokens addressed here: whether an Ed25519 one must be
 * refused (Companion Hub's docs/adr/004-post-quantum-login-tokens.md, decision 4).
 *
 * The Portal tells the Hub, at its check-in, which clients it signs with ML-DSA-65, and the Hub tells
 * Memory each time (`POST /connect/portal-token-requirement`). The Hub decides, so its last word is
 * what holds, `false` included: that is how `PORTAL_ML_DSA_REQUIRED=off` on the Hub reaches here.
 */
@Injectable()
export class HubPortalTokenRequirementService {
  constructor(
    @InjectRepository(HubPortalTokenRequirementEntity)
    private readonly requirement: Repository<HubPortalTokenRequirementEntity>,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(HubPortalTokenRequirementService.name);
  }

  /** Whether an Ed25519 Portal token must be refused here. False until a Hub has said otherwise. */
  async mlDsaRequired(): Promise<boolean> {
    return this.requirement.existsBy({ ml_dsa_required: true });
  }

  /** Keep what the Hub says. Called at every one of its check-ins, so only a change is logged. */
  async set(mlDsaRequired: boolean): Promise<void> {
    if ((await this.mlDsaRequired()) !== mlDsaRequired) {
      this.logger.log(
        mlDsaRequired
          ? 'The Hub says Portal tokens addressed here are signed ML-DSA-65: Ed25519 ones are refused from now on'
          : 'The Hub no longer requires ML-DSA-65 of Portal tokens addressed here: Ed25519 ones are taken again',
      );
    }

    await this.requirement.upsert({ singleton: true, ml_dsa_required: mlDsaRequired }, ['singleton']);
  }
}
