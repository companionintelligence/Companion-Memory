/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Every caller of the chat model asks Ollama for the window a chat turn with
 * tools plans.
 *
 * Ollama reloads a model to change its window, but only once nothing is running
 * on it. Background jobs used to ask for the window the model happened to be
 * loaded at. When the planner could not size the card they asked for none at
 * all and got Ollama's default (4096 on an 8 GB card). A chat turn with its
 * tools needs 32768, so every turn waited for a reload that the background work
 * never let happen until it timed out.
 */
import config from '@ci/configuration';
import { ModelTierRouter } from '@ci/domains/model-routing';
import { ToolRegistry } from '@ci/domains/tools';

import { CHAT_CONTEXT_LADDER } from '../../residency/footprint';
import { OllamaService, type ChatRequestContext } from '../OllamaService';

const CHAT_MODEL = config.llm.chatModel;
const OTHER_MODEL = 'other-model:latest';

/**
 * The tool definitions a chat turn offers today, as `toolDefinitionBytes`
 * measures them: about 9,200 tokens at the budget's 4 bytes a token.
 */
const TOOL_DEFINITION_BYTES = 36_836;

const chatMock = jest.fn();
const listMock = jest.fn();

jest.mock('ollama', () => ({
  Ollama: jest.fn().mockImplementation(() => ({
    chat: (...args: any[]) => chatMock(...args),
    list: (...args: any[]) => listMock(...args),
  })),
}));

function makeLogger() {
  return {
    setContext: jest.fn(),
    debug: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  } as any;
}

/** A native-Ollama service whose planner sees the chat model at `planned` (null: cannot size the card). */
function makeService({
  planned,
  utility,
}: {
  planned: number | null;
  utility?: { model: string; numCtx?: number; kind?: 'resident' | 'load' | 'routed' };
}) {
  const planner = {
    resolveChatContextTokens: jest.fn(async () => planned),
    resolveUtilityModel: jest.fn(async () => utility ?? { model: CHAT_MODEL }),
    noteUtilityOutcome: jest.fn(),
  };
  const logger = makeLogger();
  const service = new OllamaService(
    { getOpenAiDriver: () => null, getOllamaHost: () => 'http://localhost:11434' } as any,
    new ToolRegistry(
      makeLogger(),
      { send: jest.fn().mockResolvedValue([]) } as any,
      { evaluate: jest.fn(), propose: jest.fn() } as any,
    ),
    logger,
    { isFeatureEnabled: jest.fn(async () => false) } as any,
    new ModelTierRouter(),
    undefined,
    planner as any,
  );

  jest.spyOn(service, 'toolDefinitionBytes').mockReturnValue(TOOL_DEFINITION_BYTES);

  return { service, planner, logger };
}

const context: ChatRequestContext = { userId: 'user-1' };
const messages = [{ role: 'user' as const, content: 'hi' }];

let savedNumCtx: string | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  savedNumCtx = process.env.CI_LLM_NUM_CTX;
  delete process.env.CI_LLM_NUM_CTX;
  listMock.mockResolvedValue({ models: [{ name: CHAT_MODEL }, { name: OTHER_MODEL }] });
  chatMock.mockResolvedValue({ model: CHAT_MODEL, message: { role: 'assistant', content: '{}' } });
});

afterEach(() => {
  if (savedNumCtx == null) {
    delete process.env.CI_LLM_NUM_CTX;
  } else {
    process.env.CI_LLM_NUM_CTX = savedNumCtx;
  }
});

describe("a background call to the chat model asks for chat's window", () => {
  it('asks 32768 when the planner cannot size the card, where it used to send no window', async () => {
    const { service } = makeService({ planned: null });

    await service.chat(context, messages, { model: CHAT_MODEL });

    expect(chatMock.mock.calls[0]![0]).toMatchObject({
      model: CHAT_MODEL,
      options: { num_ctx: CHAT_CONTEXT_LADDER[0] },
    });
  });

  it('asks 32768 while the model is loaded at 4096, so chat never waits for a reload', async () => {
    const { service } = makeService({ planned: 4_096 });

    await service.chat(context, messages, { model: CHAT_MODEL });

    expect(chatMock.mock.calls[0]![0]).toMatchObject({ options: { num_ctx: 32_768 } });
  });

  it('keeps a loaded window that already leaves the tools their room', async () => {
    const { service } = makeService({ planned: 65_536 });

    await service.chat(context, messages, { model: CHAT_MODEL });

    expect(chatMock.mock.calls[0]![0]).toMatchObject({ options: { num_ctx: 65_536 } });
  });

  it('asks the same for a utility call routed to the chat model, not the window it is loaded at', async () => {
    const { service } = makeService({
      planned: 4_096,
      utility: { model: CHAT_MODEL, numCtx: 4_096, kind: 'routed' },
    });

    await service.chat(context, messages, { tier: 'utility' });

    expect(chatMock.mock.calls[0]![0]).toMatchObject({ model: CHAT_MODEL, options: { num_ctx: 32_768 } });
  });

  it('tells the residency watchdog the window a load of the chat model asked for', async () => {
    const { service, planner } = makeService({
      planned: 4_096,
      utility: { model: CHAT_MODEL, numCtx: 4_096, kind: 'load' },
    });

    await service.chat(context, messages, { tier: 'utility' });

    expect(planner.noteUtilityOutcome).toHaveBeenCalledWith(
      { model: CHAT_MODEL, numCtx: 32_768, kind: 'load' },
      { ok: true },
    );
  });

  it('leaves a separate utility model on the window its plan chose', async () => {
    const { service } = makeService({
      planned: 4_096,
      utility: { model: OTHER_MODEL, numCtx: 8_192, kind: 'load' },
    });

    await service.chat(context, messages, { tier: 'utility' });

    expect(chatMock.mock.calls[0]![0]).toMatchObject({ model: OTHER_MODEL, options: { num_ctx: 8_192 } });
  });

  it('leaves a model other than the chat model on its planned window', async () => {
    const { service } = makeService({ planned: 4_096 });

    await service.chat(context, messages, { model: OTHER_MODEL });

    expect(chatMock.mock.calls[0]![0]).toMatchObject({ model: OTHER_MODEL, options: { num_ctx: 4_096 } });
  });

  it('lets CI_LLM_NUM_CTX decide, as it does for a chat turn', async () => {
    process.env.CI_LLM_NUM_CTX = '16384';
    const { service } = makeService({ planned: 4_096 });

    await service.chat(context, messages, { model: CHAT_MODEL });

    expect(chatMock.mock.calls[0]![0]).toMatchObject({ options: { num_ctx: 16_384 } });
  });
});

describe('resolveChatContextTokens', () => {
  it('hands every caller of the chat model the window a turn with tools plans', async () => {
    const { service } = makeService({ planned: 4_096 });

    await expect(service.resolveChatContextTokens(CHAT_MODEL)).resolves.toBe(32_768);
    await expect(service.resolveChatContextTokens()).resolves.toBe(32_768);
  });

  it('hands a configured CI_LLM_NUM_CTX to callers that name the window themselves', async () => {
    process.env.CI_LLM_NUM_CTX = '16384';
    const { service } = makeService({ planned: 4_096 });

    await expect(service.resolveChatContextTokens(CHAT_MODEL)).resolves.toBe(16_384);
  });

  it('logs the grown window once, next to the window the planner chose', async () => {
    const { service, logger } = makeService({ planned: 4_096 });

    await service.resolveChatContextTokens();
    await service.resolveChatContextTokens();

    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith(
      `Chat window for "${CHAT_MODEL}": 32768 tokens for every caller, grown from the planner's 4096 to leave room for 9209 tokens of tool definitions`,
    );
  });

  it('says when the planner could not size the card', async () => {
    const { service, logger } = makeService({ planned: null });

    await service.resolveChatContextTokens();

    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('(the planner could not size it)'));
  });

  it('keeps answering when the tool definitions cannot be measured', async () => {
    const { service, logger } = makeService({ planned: 8_192 });

    jest.spyOn(service, 'toolDefinitionBytes').mockImplementation(() => {
      throw new TypeError('Do not know how to serialize a BigInt');
    });

    await expect(service.resolveChatContextTokens()).resolves.toBe(8_192);
    expect(logger.warn).toHaveBeenCalledWith(
      'Could not measure the tool definitions; the chat window is not grown for them',
      { error: 'Do not know how to serialize a BigInt' },
    );
  });

  it("answers the planner's window for any other model", async () => {
    const { service } = makeService({ planned: 8_192 });

    await expect(service.resolveChatContextTokens(OTHER_MODEL)).resolves.toBe(8_192);
  });
});
