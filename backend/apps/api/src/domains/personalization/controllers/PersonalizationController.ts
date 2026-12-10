import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod/v3';

import { Context, type RequestContext, toServiceContext } from '@ci/common/context';
import { JwtOrApiKeyAuthGuard } from '@ci/common/guards';
import { ValidationPipe } from '@ci/common/pipes';
import config from '@ci/configuration';
import { BrowserActivityInsightPreferenceService } from '@ci/domains/llm/browser-activity-insight-preference.module';
import { ChatModelPreferenceService } from '@ci/domains/llm/chat-model-preference.module';
import { ImageDescriptionPreferenceService } from '@ci/domains/llm/image-description-preference.module';

import { PersonalizationService } from '../services/PersonalizationService';
import { TrustModeSchema, type TrustMode } from '../types';

/**
 * The `@Body()` type annotations below are erased at runtime, so without these
 * schemas any string would have been persisted as the trust mode — the setting
 * that decides whether LLM jobs may act unattended. `TrustModeSchema` is derived
 * from `TRUST_MODES`, so the accepted values cannot drift from the type.
 */
export const trustModeSchema = z.object({ trustMode: TrustModeSchema }).strip();

export const enabledSchema = z.object({ enabled: z.boolean() }).strip();

/**
 * `enabled: null` is a real, distinct request from `false` here (unlike
 * {@link enabledSchema} elsewhere): it clears the user's per-model "Describe
 * images" override and returns to that model's automatic default, rather
 * than forcing the setting off for every model going forward.
 */
export const nullableEnabledSchema = z.object({ enabled: z.boolean().nullable() }).strip();

/** `chatModel: null` clears the override and returns to the appliance default. */
export const chatModelSchema = z.object({ chatModel: z.string().trim().min(1).nullable() }).strip();

export const memoryGovernanceSchema = z
  .object({
    memoryGovernanceEnabled: z.boolean().optional(),
    memoryRecencyDecayEnabled: z.boolean().optional(),
  })
  .strip();

export const decisionEngineSchema = z
  .object({
    contrastiveDecisionEnabled: z.boolean().optional(),
    generativeDecisionEnabled: z.boolean().optional(),
    scanFilterEnabled: z.boolean().optional(),
  })
  .strip();

@UseGuards(JwtOrApiKeyAuthGuard)
@Controller('personalization')
export class PersonalizationController {
  constructor(
    private readonly personalizationService: PersonalizationService,
    private readonly imageDescriptionPreference: ImageDescriptionPreferenceService,
    private readonly browserActivityInsightPreference: BrowserActivityInsightPreferenceService,
    private readonly chatModelPreference: ChatModelPreferenceService,
  ) {}

  @Get('profile')
  async getProfile(@Context() context: RequestContext) {
    const profile = await this.personalizationService.getProfile(context.userId!);

    return profile;
  }

  @Post('trust-mode')
  async updateTrustMode(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(trustModeSchema)) body: { trustMode: TrustMode },
  ) {
    const profile = await this.personalizationService.updateTrustMode(
      toServiceContext(context),
      body.trustMode,
    );

    return profile;
  }

  /**
   * Settings → Model "Describe images". Kept off GET /profile so the trust
   * payload stays a trust payload; this flag is an inference preference.
   *
   * With the model server down there is no automatic default to read: the
   * answer is then the person's own choice, `enabled: null` when they made
   * none, with `modelUnavailable: true` (see
   * {@link ImageDescriptionPreferenceService.readForSettings}).
   */
  @Get('image-description')
  async getImageDescription(@Context() context: RequestContext) {
    return this.imageDescriptionPreference.readForSettings(context.userId!);
  }

  /**
   * `enabled: null` clears the explicit override for whichever model the
   * user is currently on and returns to that model's automatic default (on
   * if it reports vision, off otherwise) — see
   * {@link ImageDescriptionPreferenceService}.
   */
  @Post('image-description')
  async updateImageDescription(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(nullableEnabledSchema)) body: { enabled: boolean | null },
  ) {
    const enabled = await this.imageDescriptionPreference.setEnabled(toServiceContext(context), body.enabled);

    return { enabled };
  }

  /**
   * Settings → Model: which chat model this user talks to, and their Tools /
   * Thinking preferences. Moved server-side (from `localStorage`) so they
   * survive a cleared profile, follow the user across devices, and — for the
   * chat model specifically — are visible to background vision work
   * (`OllamaService.resolveVisionModel`), not just to the browser tab that
   * set them.
   *
   * `defaultChatModel` is the appliance default (`LLM_DEFAULT_CHAT_MODEL`, which
   * the Hub sets), the model a turn runs on when the user has no override. The
   * web app needs it to show and send that model instead of whichever entry
   * `/llm/models` happens to list first.
   */
  @Get('chat-model')
  async getChatModel(@Context() context: RequestContext) {
    const chatModel = await this.chatModelPreference.getChatModel(context.userId!);

    return { chatModel, defaultChatModel: config.llm.chatModel };
  }

  @Post('chat-model')
  async updateChatModel(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(chatModelSchema)) body: { chatModel: string | null },
  ) {
    const chatModel = await this.chatModelPreference.setChatModel(toServiceContext(context), body.chatModel);

    return { chatModel };
  }

  @Get('tools')
  async getTools(@Context() context: RequestContext) {
    const enabled = await this.chatModelPreference.getToolsEnabled(context.userId!);

    return { enabled };
  }

  @Post('tools')
  async updateTools(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(enabledSchema)) body: { enabled: boolean },
  ) {
    const enabled = await this.chatModelPreference.setToolsEnabled(toServiceContext(context), body.enabled);

    return { enabled };
  }

  @Get('thinking')
  async getThinking(@Context() context: RequestContext) {
    const enabled = await this.chatModelPreference.getThinkingEnabled(context.userId!);

    return { enabled };
  }

  @Post('thinking')
  async updateThinking(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(enabledSchema)) body: { enabled: boolean },
  ) {
    const enabled = await this.chatModelPreference.setThinkingEnabled(
      toServiceContext(context),
      body.enabled,
    );

    return { enabled };
  }

  /**
   * Settings → Model "Categorize browsing activity". Off by default — see
   * BrowserActivityInsightPreferenceService for why.
   */
  @Get('browser-activity-insight')
  async getBrowserActivityInsight(@Context() context: RequestContext) {
    const enabled = await this.browserActivityInsightPreference.isEnabled(context.userId!);

    return { enabled };
  }

  @Post('browser-activity-insight')
  async updateBrowserActivityInsight(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(enabledSchema)) body: { enabled: boolean },
  ) {
    const enabled = await this.browserActivityInsightPreference.setEnabled(
      toServiceContext(context),
      body.enabled,
    );

    return { enabled };
  }

  /**
   * Settings → Model "Memory governance & recency decay" (`knowl` pattern):
   * controls automatic fact supersession/conflict detection and exponential
   * recency decay during hybrid recall.
   */
  @Get('memory-governance')
  async getMemoryGovernance(@Context() context: RequestContext) {
    return this.chatModelPreference.getMemoryGovernancePreferences(context.userId!);
  }

  @Post('memory-governance')
  async updateMemoryGovernance(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(memoryGovernanceSchema))
    body: { memoryGovernanceEnabled?: boolean; memoryRecencyDecayEnabled?: boolean },
  ) {
    const serviceContext = toServiceContext(context);
    if (body.memoryGovernanceEnabled !== undefined) {
      await this.chatModelPreference.setMemoryGovernanceEnabled(serviceContext, body.memoryGovernanceEnabled);
    }

    if (body.memoryRecencyDecayEnabled !== undefined) {
      await this.chatModelPreference.setMemoryRecencyDecayEnabled(
        serviceContext,
        body.memoryRecencyDecayEnabled,
      );
    }

    return this.chatModelPreference.getMemoryGovernancePreferences(context.userId!);
  }

  /**
   * Settings → Model "Decision engines" (`CLM` Contrastive System 1 +
   * Generative System 2): lets the user toggle the fast embedding-geometry
   * contrastive decision layer and the generative LLM decision layer
   * independently, and the inbox and to-do scans' message filter.
   */
  @Get('decision-engine')
  async getDecisionEngine(@Context() context: RequestContext) {
    return this.chatModelPreference.getDecisionEnginePreferences(context.userId!);
  }

  @Post('decision-engine')
  async updateDecisionEngine(
    @Context() context: RequestContext,
    @Body(new ValidationPipe(decisionEngineSchema))
    body: {
      contrastiveDecisionEnabled?: boolean;
      generativeDecisionEnabled?: boolean;
      scanFilterEnabled?: boolean;
    },
  ) {
    const serviceContext = toServiceContext(context);
    if (body.contrastiveDecisionEnabled !== undefined) {
      await this.chatModelPreference.setContrastiveDecisionEnabled(
        serviceContext,
        body.contrastiveDecisionEnabled,
      );
    }

    if (body.generativeDecisionEnabled !== undefined) {
      await this.chatModelPreference.setGenerativeDecisionEnabled(
        serviceContext,
        body.generativeDecisionEnabled,
      );
    }

    if (body.scanFilterEnabled !== undefined) {
      await this.chatModelPreference.setScanFilterEnabled(serviceContext, body.scanFilterEnabled);
    }

    return this.chatModelPreference.getDecisionEnginePreferences(context.userId!);
  }
}
