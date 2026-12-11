import { Injectable, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { type UserServiceContext } from '@ci/common/context';
import config from '@ci/configuration';
import { EventService } from '@ci/domains/events';
import { ImageDescriptionBackfillRequestEvent } from '@ci/domains/files';
import { PersonService, UserContextService, ensureSelfEntityId } from '@ci/domains/memory';

import { ChatModelPreferenceService } from './ChatModelPreferenceService';
import { OllamaService } from './OllamaService';

/**
 * The model server could not say which model vision work runs on or whether it
 * sees images, so the setting's automatic default is unknown. Background vision
 * work still fails with it, as before; {@link ImageDescriptionPreferenceService.readForSettings}
 * answers with the person's own choice instead.
 */
export class VisionModelUnavailableError extends Error {
  constructor(cause: unknown) {
    super('Could not reach the model server to resolve the vision model', { cause });
    this.name = 'VisionModelUnavailableError';
  }
}

/** What Settings > Model shows for "Describe images". */
export interface ImageDescriptionSetting {
  /** `null` when the model server is down and the person never chose for their model. */
  enabled: boolean | null;
  /** The model server could not be reached, so `enabled` is only what the person chose. */
  modelUnavailable: boolean;
}

/**
 * Settings → Model "Describe images".
 *
 * Defaults to whatever {@link OllamaService.resolveVisionModel} says the
 * user's vision work actually runs on: on when that model reports the
 * `vision` capability, off when it does not — re-evaluated on every call, so
 * switching chat models (or an operator setting/clearing the utility model)
 * changes the default immediately, with nothing to migrate. A user can still
 * override the default for the CURRENT model specifically
 * (`properties.planner.image_description_overrides.<model>`); switching to a
 * different model evaluates that model's own default and its own override,
 * never inheriting the one that was set for a different model.
 *
 * Before this, the setting was a single unconditional boolean
 * (`image_description_enabled`, default false) an operator had to remember to
 * turn on — which is exactly why the images in the first library imported on
 * this appliance carry no description at all.
 *
 * Lives in its own module so vision listeners can gate without importing
 * PersonalizationModule (which already depends on LlmCore → cycle).
 */
@Injectable()
export class ImageDescriptionPreferenceService {
  /**
   * `chatModel` is the user's stored chat-model choice the value was read
   * under. The default and the override both belong to a model, so a value read
   * for one model must not answer for another: it used to, for up to the full
   * 60 s after a switch, and flipping the switch in that window stored the
   * opposite of what the person meant for the new model.
   */
  private readonly cache = new Map<
    string,
    { enabled: boolean; chatModel: string | null; expiresAt: number }
  >();

  /**
   * Bumped by {@link invalidate}. A read that started before a write and
   * finishes after it carries the old answer; without this it put that answer
   * back in the cache right after `setEnabled` cleared it, and background jobs
   * used it for the next 60 s.
   */
  private readonly generations = new Map<string, number>();

  constructor(
    private readonly personService: PersonService,
    private readonly userContextService: UserContextService,
    private readonly eventService: EventService,
    private readonly ollamaService: OllamaService,
    /**
     * For `SELF_ENTITY_PROVISIONER`, resolved lazily by `ensureSelfEntityId`.
     * Optional so a hand-built service (the unit tests) still constructs; without
     * it a user who has no self entity gets the old error rather than a new one.
     */
    @Optional() private readonly moduleRef?: ModuleRef,
    /**
     * Read to tell when the cached value belongs to a different chat model.
     * It keeps its own 60 s cache, cleared in this process when the choice is
     * set, so most checks are a map lookup; when that cache has expired the
     * check reads the self entity once. Optional so hand-built services (the
     * unit tests) still construct; without it the cache only expires.
     */
    @Optional() private readonly chatModelPreference?: ChatModelPreferenceService,
  ) {}

  invalidate(userId: string): void {
    this.cache.delete(userId);
    this.generations.set(userId, (this.generations.get(userId) ?? 0) + 1);
  }

  async isEnabled(userId: string): Promise<boolean> {
    const generation = this.generations.get(userId) ?? 0;
    const chatModel = (await this.chatModelPreference?.getChatModel(userId)) ?? null;
    const cached = this.cache.get(userId);
    if (cached && cached.chatModel === chatModel && cached.expiresAt > Date.now()) {
      return cached.enabled;
    }

    const enabled = await this.readEnabled(userId);

    if ((this.generations.get(userId) ?? 0) === generation) {
      this.cache.set(userId, { enabled, chatModel, expiresAt: Date.now() + 60_000 });
    }

    return enabled;
  }

  /**
   * The setting as Settings > Model shows it.
   *
   * Reading it asks the model server which model vision work runs on. With the
   * server down that read failed, the endpoint answered 500 and the page showed
   * "Could not load image-description setting." under a switch that read off.
   * Now the page gets the person's own choice for the chat model they picked
   * (or the appliance default) marked `modelUnavailable`. When they never chose,
   * `enabled` is `null`. Any other failure still throws.
   */
  async readForSettings(userId: string): Promise<ImageDescriptionSetting> {
    try {
      return { enabled: await this.isEnabled(userId), modelUnavailable: false };
    } catch (err) {
      if (!(err instanceof VisionModelUnavailableError)) {
        throw err;
      }
    }

    const model = (await this.chatModelPreference?.getChatModel(userId)) ?? config.llm.chatModel;
    const override = model ? (await this.readOverrides(userId))[model] : undefined;

    return { enabled: typeof override === 'boolean' ? override : null, modelUnavailable: true };
  }

  /**
   * Sets (or clears, passing `enabled: null`) the explicit override for
   * whichever model {@link OllamaService.resolveVisionModel} currently
   * resolves to. Firing the one-time backfill on a false→true transition is
   * unchanged from before this setting became per-model.
   */
  async setEnabled(context: UserServiceContext, enabled: boolean | null): Promise<boolean> {
    const userId = context.userId!;
    // Read BEFORE the self entity is provisioned. A user with none reads as "off"
    // (`readEnabled` finds no identity), so the first time they turn this on for a
    // vision model is a genuine off→on transition and must fire the backfill; read
    // afterwards it would already show the model's automatic default, and the
    // transition — and the descriptions of every image already imported — would
    // be lost.
    const wasEnabled = await this.readEnabled(userId);
    // Provisioned when the user has none: an imported account has no self entity
    // to store the override on, and this write answered 500 for it.
    const selfEntityId = await ensureSelfEntityId(context, this.userContextService, this.moduleRef);
    const { model } = await this.ollamaService.resolveVisionModel(userId);

    // A true leaf write — `image_description_overrides.<model>`, not the
    // container object — so a concurrent write to a DIFFERENT model's
    // override (or to `chat_model`, `trust_mode`, anything else in `planner`)
    // cannot be clobbered by this one; see jsonbLeafPatch.ts. Model ids can
    // contain `.`/`:` (`qwen3.6:27b`) — safe here because the path travels as
    // a parameterised `text[]`, never interpolated into the path string.
    // `enabled: null` clears the override (readEnabled treats a non-boolean
    // stored value as "automatic"); jsonb_set cannot delete the key, but a
    // stored JSON null reads back as exactly that.
    await this.personService.patchPropertyLeaves(context, selfEntityId, [
      { path: ['planner', 'image_description_overrides', model], value: enabled },
      { path: ['planner', 'source'], value: 'settings' },
    ]);

    this.invalidate(userId);

    const resolvedEnabled = await this.readEnabled(userId);

    if (resolvedEnabled && !wasEnabled) {
      await this.eventService.send(
        ImageDescriptionBackfillRequestEvent,
        { userId },
        { singletonKey: `image-description-backfill:${userId}` },
      );
    }

    return resolvedEnabled;
  }

  private async readEnabled(userId: string): Promise<boolean> {
    const selfIdentity = await this.userContextService.getSelfIdentity(userId);

    if (!selfIdentity) {
      return false;
    }

    const [overrides, { model, supportsVision }] = await Promise.all([
      this.readOverrides(userId, selfIdentity.entityId),
      this.resolveVisionModel(userId),
    ]);
    const override = overrides[model];

    return typeof override === 'boolean' ? override : supportsVision;
  }

  private async resolveVisionModel(userId: string): Promise<{ model: string; supportsVision: boolean }> {
    try {
      return await this.ollamaService.resolveVisionModel(userId);
    } catch (err) {
      throw new VisionModelUnavailableError(err);
    }
  }

  /** The person's per-model choices, keyed by model id. Empty with no self entity. */
  private async readOverrides(userId: string, selfEntityId?: string): Promise<Record<string, unknown>> {
    const entityId = selfEntityId ?? (await this.userContextService.getSelfIdentity(userId))?.entityId;

    if (!entityId) {
      return {};
    }

    const self = await this.personService.findById({ userId } as UserServiceContext, entityId);
    const planner = (self?.properties?.planner ?? {}) as Record<string, unknown>;

    return (planner.image_description_overrides as Record<string, unknown> | undefined) ?? {};
  }
}
