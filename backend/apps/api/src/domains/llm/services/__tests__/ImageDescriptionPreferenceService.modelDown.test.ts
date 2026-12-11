import config from '@ci/configuration';

import {
  ImageDescriptionPreferenceService,
  VisionModelUnavailableError,
} from '../ImageDescriptionPreferenceService';

/**
 * With the Ollama that Memory uses stopped, `GET /personalization/image-description` answered 500 in about 15 ms and
 * Settings > Model showed "Could not load image-description setting." under a switch that then read off, whatever
 * the person had chosen. Reading the setting asks the model server which model vision work runs on.
 */
const USER_ID = 'user-1';
const SELF_ID = 'self-entity-1';

function harness(
  opts: { overrides?: Record<string, unknown>; chatModel?: string | null; serverUp?: boolean } = {},
) {
  const personService = {
    findById: jest.fn(async () => ({
      id: SELF_ID,
      properties: { planner: { image_description_overrides: opts.overrides ?? {} } },
    })),
  };
  const userContextService = { getSelfIdentity: jest.fn(async () => ({ entityId: SELF_ID })) };
  const ollamaService = {
    resolveVisionModel: jest.fn(async () => {
      if (!opts.serverUp) {
        throw new TypeError('fetch failed');
      }

      return { model: opts.chatModel ?? 'llama3.2:latest', supportsVision: false };
    }),
  };
  const chatModelPreference = {
    getChatModel: jest.fn(async () => (opts.chatModel === undefined ? 'llama3.2:latest' : opts.chatModel)),
  };

  const service = new ImageDescriptionPreferenceService(
    personService as never,
    userContextService as never,
    {} as never,
    ollamaService as never,
    undefined,
    chatModelPreference as never,
  );

  return { service, userContextService };
}

describe('ImageDescriptionPreferenceService with the model server down', () => {
  it("shows the person's saved choice for their chat model", async () => {
    const { service } = harness({ overrides: { 'llama3.2:latest': true } });

    await expect(service.readForSettings(USER_ID)).resolves.toEqual({
      enabled: true,
      modelUnavailable: true,
    });
  });

  it('says nothing was chosen when the person never chose for that model', async () => {
    const { service } = harness({ overrides: { 'gemma4:e2b': true } });

    await expect(service.readForSettings(USER_ID)).resolves.toEqual({
      enabled: null,
      modelUnavailable: true,
    });
  });

  it('reads the choice for the appliance default when the person never picked a chat model', async () => {
    const { service } = harness({ chatModel: null, overrides: { [config.llm.chatModel]: false } });

    await expect(service.readForSettings(USER_ID)).resolves.toEqual({
      enabled: false,
      modelUnavailable: true,
    });
  });

  it('answers as before while the model server is up', async () => {
    const { service } = harness({ serverUp: true, overrides: { 'llama3.2:latest': true } });

    await expect(service.readForSettings(USER_ID)).resolves.toEqual({
      enabled: true,
      modelUnavailable: false,
    });
  });

  it('still fails the read background vision work makes, so its jobs retry instead of skipping', async () => {
    const { service } = harness({ overrides: { 'llama3.2:latest': false } });

    await expect(service.isEnabled(USER_ID)).rejects.toBeInstanceOf(VisionModelUnavailableError);
  });

  it('passes any other failure on', async () => {
    const { service, userContextService } = harness();
    userContextService.getSelfIdentity.mockRejectedValue(new Error('connection terminated'));

    await expect(service.readForSettings(USER_ID)).rejects.toThrow('connection terminated');
  });
});
