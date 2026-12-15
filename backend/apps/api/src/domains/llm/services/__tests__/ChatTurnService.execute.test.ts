import { Channel } from '@ci/common/rpc';
import { Events, INTERACTIVE_JOB_PRIORITY, runInJobDelivery } from '@ci/domains/events';
import { LiveChangesService } from '@ci/domains/live-changes';

import { LLM_BACKGROUND_QUEUE, LLM_QUEUE } from '../../constants';
import { NUM_CTX_ENV_VAR } from '../../contextBudget';
import { LlmFirstResponseTimeoutError } from '../../firstResponseDeadline';
import { TOOLS_LEFT_OUT_NOTE, TOOLS_LEFT_OUT_REFUSAL } from '../../toolsOff';
import { ChatGenerationBroker } from '../ChatGenerationBroker';
import {
  ChatTurnService,
  EMPTY_TURN_FALLBACK_TEXT,
  MAX_FIRST_RESPONSE_ATTEMPTS,
  NO_RESPONSE_TEXT,
  persistedAssistantContent,
} from '../ChatTurnService';

const payload = {
  ownerId: 'user-1',
  threadId: 'thread-1',
  promptMessageId: 'user-msg',
  assistantMessageId: 'assistant-msg',
  model: 'Qwen3.8-27B-Uncensored',
  enableTools: false,
  enableThinking: true,
  capability: 'full' as const,
};

function streamFrom(
  chunks: Array<{ message: { content?: string; thinking?: string; tool_calls?: unknown[] } }>,
  accumulated: Array<{ role: string; content: string; tool_calls?: unknown[] }>,
  error?: Error,
) {
  const generator = (async function* () {
    for (const chunk of chunks) {
      yield chunk;
    }
  })();

  Object.defineProperty(generator, 'messages', {
    get: () => accumulated,
  });

  // Mirrors OllamaService.chatStream: a swallowed backend failure is exposed
  // additively on the stream, never thrown at the consumer.
  Object.defineProperty(generator, 'error', {
    get: () => error,
  });

  return generator;
}

function buildService(
  chatStream: jest.Mock,
  messageService = { findByThreadId: jest.fn(), update: jest.fn() },
  liveChanges?: LiveChangesService,
) {
  const broker = new ChatGenerationBroker();
  const threadService = {
    findById: jest.fn(async (): Promise<{ id: string; name: string | null; generationStatus: string }> => ({
      id: 'thread-1',
      name: null,
      generationStatus: 'queued',
    })),
    update: jest.fn(async () => undefined),
    nameIfUnnamed: jest.fn(async () => true),
  };
  messageService.findByThreadId.mockResolvedValue([
    { id: 'user-msg', role: 'user', content: 'hi', files: [] },
    { id: 'assistant-msg', role: 'assistant', content: '', files: [] },
  ]);
  messageService.update.mockResolvedValue({});

  const ollamaService = {
    resolveModel: jest.fn(async () => ({
      model: payload.model,
      enableThinking: true,
      enableTools: false,
    })),
    chatStream,
  };

  const eventService = { send: jest.fn(async () => ['title-job']) };
  const service = new ChatTurnService(
    eventService as never,
    { findByThreadId: jest.fn(async () => null) } as never,
    messageService as never,
    ollamaService as never,
    threadService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    broker,
    { setContext: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() } as never,
    { isFeatureEnabled: jest.fn(async () => false) } as never,
    undefined,
    undefined,
    liveChanges,
  );

  return { service, broker, messageService, ollamaService, threadService, eventService };
}

describe('persistedAssistantContent', () => {
  it('wraps thinking the same way a reloaded ChatMessage parses it', () => {
    expect(persistedAssistantContent('hmm', 'Hi')).toBe('<think>hmm</think>Hi');
    expect(persistedAssistantContent('', 'Hi')).toBe('Hi');
  });
});

describe('ChatTurnService.execute providers', () => {
  it('fans vLLM-style separate thinking and content deltas into the broker and the assistant row', async () => {
    const accumulated = [{ role: 'assistant', content: '<think>hmm</think>Hello' }];
    const chatStream = jest.fn(async () =>
      streamFrom(
        [{ message: { thinking: 'hmm' } }, { message: { content: 'Hello' } }, { message: { content: '' } }],
        accumulated,
      ),
    );
    const { service, broker, messageService, ollamaService } = buildService(chatStream);
    const published: Array<{ channel: Channel; text: string }> = [];
    const original = broker.publish.bind(broker);
    broker.publish = (threadId, chunk) => {
      published.push(chunk);
      original(threadId, chunk);
    };

    await service.execute(payload);

    expect(ollamaService.chatStream).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      expect.any(Array),
      expect.objectContaining({ signal: expect.any(AbortSignal), model: payload.model }),
    );
    expect(published).toEqual(
      expect.arrayContaining([
        { channel: Channel.THINK, text: 'hmm' },
        { channel: Channel.TEXT, text: 'Hello' },
      ]),
    );
    expect(messageService.update).toHaveBeenCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: '<think>hmm</think>Hello', canceled: false }),
    );
  });

  it('fans a native-Ollama chunk that carries thinking and content together', async () => {
    const accumulated = [{ role: 'assistant', content: '<think>hmm</think>Hello' }];
    const chatStream = jest.fn(async () =>
      streamFrom([{ message: { thinking: 'hmm', content: 'Hello' } }], accumulated),
    );
    const { service, broker } = buildService(chatStream);
    const published: Array<{ channel: Channel; text: string }> = [];
    const original = broker.publish.bind(broker);
    broker.publish = (threadId, chunk) => {
      published.push(chunk);
      original(threadId, chunk);
    };

    await service.execute(payload);

    expect(published).toEqual([
      { channel: Channel.TEXT, text: 'Hello' },
      { channel: Channel.THINK, text: 'hmm' },
    ]);
  });

  it('still writes streamed thinking+text when the provider yields no accumulated messages', async () => {
    const chatStream = jest.fn(async () =>
      streamFrom([{ message: { thinking: 'a' } }, { message: { content: 'b' } }], []),
    );
    const { service, messageService } = buildService(chatStream);

    await service.execute(payload);

    expect(messageService.update).toHaveBeenCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: '<think>a</think>b' }),
    );
  });

  // The measured incident: two tool rounds, both returning [], then the stream
  // ended — all thinking and tool traffic, not one visible character. The
  // viewer's stream closed on a blank bubble, indistinguishable from a hang.
  it('publishes and persists the fallback reply when a turn ends with no visible text', async () => {
    const accumulated = [
      { role: 'assistant', content: '<think>searching</think>' },
      { role: 'tool', content: '[]' },
      { role: 'assistant', content: '<think>retrying</think>' },
      { role: 'tool', content: '[]' },
    ];
    const chatStream = jest.fn(async () =>
      streamFrom(
        [{ message: { thinking: 'searching' } }, { message: { thinking: 'retrying' } }],
        accumulated,
      ),
    );
    const messageService = {
      findByThreadId: jest.fn(),
      update: jest.fn(),
      create: jest.fn(async () => ({})),
    };
    const { service, broker } = buildService(chatStream, messageService);
    const published: Array<{ channel: Channel; text: string }> = [];
    const original = broker.publish.bind(broker);
    broker.publish = (threadId, chunk) => {
      published.push(chunk);
      original(threadId, chunk);
    };

    await service.execute(payload);

    expect(published).toContainEqual({ channel: Channel.TEXT, text: EMPTY_TURN_FALLBACK_TEXT });
    expect(messageService.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ role: 'assistant', content: EMPTY_TURN_FALLBACK_TEXT }),
    );
  });

  it('asks again when the backend never started answering, then ends the turn with a reply that says so', async () => {
    // The measured failure: the request sat in Ollama's scheduler with no
    // response until a timeout tore it down. Fallback prose read as if the
    // model had answered. A failed job was run again by the queue while
    // every account's chat waited behind it. A no-response is now one more
    // ask and then a turn that says what happened, with the thread `failed`
    // and nothing left for the queue to retry.
    const noResponse = new LlmFirstResponseTimeoutError('gemma4:e4b', 90_000);
    const chatStream = jest.fn(async () => streamFrom([], [], noResponse));
    const messageService = {
      findByThreadId: jest.fn(),
      update: jest.fn(),
      create: jest.fn(async () => ({})),
    };
    const { service, broker, ollamaService, eventService } = buildService(chatStream, messageService);
    const published: Array<{ channel: Channel; text: string }> = [];
    const original = broker.publish.bind(broker);
    broker.publish = (threadId, chunk) => {
      published.push(chunk);
      original(threadId, chunk);
    };

    const threadUpdates: unknown[] = [];
    const threadService = (service as unknown as { threadService: { update: jest.Mock } }).threadService;
    threadService.update.mockImplementation(async (_ctx: unknown, _id: string, data: unknown) => {
      threadUpdates.push(data);
    });

    await expect(service.execute(payload)).resolves.toBeUndefined();

    expect(MAX_FIRST_RESPONSE_ATTEMPTS).toBe(2);
    expect(ollamaService.chatStream).toHaveBeenCalledTimes(MAX_FIRST_RESPONSE_ATTEMPTS);
    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: EMPTY_TURN_FALLBACK_TEXT });
    expect(published).toContainEqual({ channel: Channel.TEXT, text: NO_RESPONSE_TEXT });
    expect(messageService.create).not.toHaveBeenCalled();
    expect(messageService.update).toHaveBeenCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: NO_RESPONSE_TEXT }),
    );
    expect(threadUpdates).toContainEqual({ generationStatus: 'failed' });
    expect(threadUpdates).not.toContainEqual({ generationStatus: 'idle' });
    // No title job either: it would wait on the same backend.
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('does not substitute the fallback when the model streamed real text', async () => {
    const accumulated = [{ role: 'assistant', content: 'Hello' }];
    const chatStream = jest.fn(async () => streamFrom([{ message: { content: 'Hello' } }], accumulated));
    const { service, broker } = buildService(chatStream);
    const published: Array<{ channel: Channel; text: string }> = [];
    const original = broker.publish.bind(broker);
    broker.publish = (threadId, chunk) => {
      published.push(chunk);
      original(threadId, chunk);
    };

    await service.execute(payload);

    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: EMPTY_TURN_FALLBACK_TEXT });
  });
});

/**
 * The measured stall: the chat model sat loaded at 4096 tokens (the summary
 * service's calls go through Ollama's OpenAI-compatible API, which always
 * loads the server default), while a turn with tools asked for 32768. Ollama
 * reloads only once nothing else runs on the model. The summary service kept
 * it busy, so the ask got no response. Nor did the two asks after it.
 */
describe('ChatTurnService.execute when the model is loaded at a smaller window than a turn with tools needs', () => {
  // About 9,500 tokens of tool definitions, as measured on the run.
  const TOOL_BYTES = 38_036;
  const toolsPayload = { ...payload, enableTools: true };
  const originalNumCtx = process.env[NUM_CTX_ENV_VAR];

  beforeEach(() => {
    // Every case here plans the first ask's window; a CI-Hub value in the shell would configure it.
    delete process.env[NUM_CTX_ENV_VAR];
  });

  afterEach(() => {
    if (originalNumCtx === undefined) {
      delete process.env[NUM_CTX_ENV_VAR];
    } else {
      process.env[NUM_CTX_ENV_VAR] = originalNumCtx;
    }
  });

  function buildToolsService(
    chatStream: jest.Mock,
    resident: () => number | null,
    userText = 'What do you know about Jordan Lee?',
    // What `resolveModel` answers for the tools it was asked for: a model without them says no, a pinned demo model yes.
    modelTools: (requested: boolean) => boolean = (requested) => requested,
  ) {
    const messageService = {
      findByThreadId: jest.fn(),
      update: jest.fn(),
      create: jest.fn(async () => ({})),
    };
    const built = buildService(chatStream, messageService);

    messageService.findByThreadId.mockResolvedValue([
      { id: 'user-msg', role: 'user', content: userText, files: [] },
      { id: 'assistant-msg', role: 'assistant', content: '', files: [] },
    ]);
    Object.assign(built.ollamaService, {
      resolveModel: jest.fn(async (_ctx: unknown, options: { enableTools: boolean }) => ({
        model: payload.model,
        enableThinking: true,
        enableTools: modelTools(options.enableTools),
      })),
      residentChatContextTokens: jest.fn(async () => resident()),
      resolveChatContextTokens: jest.fn(async () => resident()),
      toolDefinitionBytes: jest.fn(() => TOOL_BYTES),
      chatWindowCanGrow: jest.fn(() => true),
    });

    const published: Array<{ channel: Channel; text: string }> = [];
    const original = built.broker.publish.bind(built.broker);
    built.broker.publish = (threadId, chunk) => {
      published.push(chunk);
      original(threadId, chunk);
    };

    return { ...built, messageService, published };
  }

  const noResponse = () => streamFrom([], [], new LlmFirstResponseTimeoutError(payload.model, 90_000));

  it('answers inside the loaded window, without the tools, once the reload got no response', async () => {
    const chatStream = jest
      .fn()
      .mockImplementationOnce(async () => noResponse())
      .mockImplementationOnce(async () =>
        streamFrom(
          [{ message: { content: 'Jordan Lee is your friend.' } }],
          [{ role: 'assistant', content: 'Jordan Lee is your friend.' }],
        ),
      );
    const { service, published, messageService } = buildToolsService(chatStream, () => 4096);

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(2);
    expect(chatStream.mock.calls[0][2]).toEqual(
      expect.objectContaining({ numCtx: 32_768, enableTools: true }),
    );
    expect(chatStream.mock.calls[1][2]).toEqual(
      expect.objectContaining({ numCtx: 4096, enableTools: false }),
    );
    expect(published.filter((chunk) => chunk.channel === Channel.TEXT).map((chunk) => chunk.text)).toEqual([
      TOOLS_LEFT_OUT_NOTE,
      'Jordan Lee is your friend.',
    ]);
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: `${TOOLS_LEFT_OUT_NOTE}Jordan Lee is your friend.` }),
    );
    // The row saved while the reply streams has the note too, so a reload
    // mid-reply shows what the live view showed.
    const savedContents = messageService.update.mock.calls
      .map((call) => (call[2] as { content?: unknown }).content)
      .filter((content): content is string => typeof content === 'string');

    expect(savedContents.length).toBeGreaterThan(1);
    expect(savedContents.every((content) => content.startsWith(TOOLS_LEFT_OUT_NOTE))).toBe(true);
  });

  it('plans inside the window another caller loaded the model at while the first ask waited', async () => {
    // Not loaded when the turn was planned, so the first ask was not a reload
    // of its own. By the second ask the model sits at the default window.
    let loaded: number | null = null;
    const chatStream = jest
      .fn()
      .mockImplementationOnce(async () => {
        loaded = 4096;

        return noResponse();
      })
      .mockImplementationOnce(async () =>
        streamFrom(
          [{ message: { content: 'Jordan Lee is your friend.' } }],
          [{ role: 'assistant', content: 'Jordan Lee is your friend.' }],
        ),
      );
    const { service, published } = buildToolsService(chatStream, () => loaded);

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(2);
    expect(chatStream.mock.calls[0][2]).toEqual(
      expect.objectContaining({ numCtx: 32_768, enableTools: true }),
    );
    expect(chatStream.mock.calls[1][2]).toEqual(
      expect.objectContaining({ numCtx: 4096, enableTools: false }),
    );
    expect(published).toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_NOTE });
  });

  it('keeps the tools when the reload landed while the first ask waited', async () => {
    const windows = [4096, 32_768];
    const chatStream = jest
      .fn()
      .mockImplementationOnce(async () => noResponse())
      .mockImplementationOnce(async () =>
        streamFrom([{ message: { content: 'Found him.' } }], [{ role: 'assistant', content: 'Found him.' }]),
      );
    const { service, published } = buildToolsService(chatStream, () => windows.shift() ?? 32_768);

    await service.execute(toolsPayload);

    expect(chatStream.mock.calls[1][2]).toEqual(
      expect.objectContaining({ numCtx: 32_768, enableTools: true }),
    );
    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_NOTE });
  });

  it('refuses a change it cannot make without its tools and says why', async () => {
    const chatStream = jest.fn().mockImplementationOnce(async () => noResponse());
    const { service, published, messageService } = buildToolsService(
      chatStream,
      () => 4096,
      'Add a task to buy oat milk',
    );

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(1);
    // The refusal gives the reason itself. No note goes above it in the live view or the stored row.
    expect(published.filter((chunk) => chunk.channel === Channel.TEXT).map((chunk) => chunk.text)).toEqual([
      TOOLS_LEFT_OUT_REFUSAL,
    ]);
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: TOOLS_LEFT_OUT_REFUSAL }),
    );
  });

  it('does not touch a turn whose window the model is already loaded at', async () => {
    const chatStream = jest.fn().mockImplementation(async () => noResponse());
    const { service, published } = buildToolsService(chatStream, () => 32_768);

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(MAX_FIRST_RESPONSE_ATTEMPTS);
    for (const call of chatStream.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ numCtx: 32_768, enableTools: true }));
    }

    expect(published).toContainEqual({ channel: Channel.TEXT, text: NO_RESPONSE_TEXT });
    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_NOTE });
  });

  it('keeps the tools in a configured window the model is loaded at, though they leave it less than the default', async () => {
    // 16384 less ~9,500 tokens of tools is under the 8k a grown window keeps. The first ask used it with
    // tools all the same, so asking again there is no reload and no reason to drop them.
    process.env[NUM_CTX_ENV_VAR] = '16384';
    const chatStream = jest
      .fn()
      .mockImplementationOnce(async () => noResponse())
      .mockImplementationOnce(async () =>
        streamFrom([{ message: { content: 'Found him.' } }], [{ role: 'assistant', content: 'Found him.' }]),
      );
    const { service, published } = buildToolsService(chatStream, () => 16_384);

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(2);
    for (const call of chatStream.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ numCtx: 16_384, enableTools: true }));
    }

    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_NOTE });
  });

  it('sends no tools to a pinned demo model that turns them on whatever it is asked', async () => {
    const chatStream = jest
      .fn()
      .mockImplementationOnce(async () => noResponse())
      .mockImplementationOnce(async () =>
        streamFrom([{ message: { content: 'Hello.' } }], [{ role: 'assistant', content: 'Hello.' }]),
      );
    const { service, published } = buildToolsService(
      chatStream,
      () => 4096,
      undefined,
      () => true,
    );

    await service.execute(toolsPayload);

    expect(chatStream.mock.calls[1][2]).toEqual(
      expect.objectContaining({ numCtx: 4096, enableTools: false }),
    );
    expect(published).toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_NOTE });
  });

  it('says nothing about tools to a model that has none', async () => {
    const chatStream = jest
      .fn()
      .mockImplementationOnce(async () => noResponse())
      .mockImplementationOnce(async () =>
        streamFrom([{ message: { content: 'Hello.' } }], [{ role: 'assistant', content: 'Hello.' }]),
      );
    const { service, published } = buildToolsService(
      chatStream,
      () => 4096,
      undefined,
      () => false,
    );

    await service.execute(toolsPayload);

    expect(chatStream.mock.calls[1][2]).toEqual(
      expect.objectContaining({ numCtx: 4096, enableTools: false }),
    );
    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_NOTE });
    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_REFUSAL });
    expect(published).toContainEqual({ channel: Channel.TEXT, text: 'Hello.' });
  });

  it('neither shows nor stores the note when the ask inside the loaded window gets no response either', async () => {
    const chatStream = jest.fn().mockImplementation(async () => noResponse());
    const { service, messageService, published } = buildToolsService(chatStream, () => 4096);

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(MAX_FIRST_RESPONSE_ATTEMPTS);
    expect(published.filter((chunk) => chunk.channel === Channel.TEXT).map((chunk) => chunk.text)).toEqual([
      NO_RESPONSE_TEXT,
    ]);
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: NO_RESPONSE_TEXT }),
    );
  });

  it('neither shows nor stores the note when the turn is stopped before the model says anything', async () => {
    let stop = () => {};

    const chatStream = jest
      .fn()
      .mockImplementationOnce(async () => noResponse())
      .mockImplementationOnce(async () => {
        stop();

        return streamFrom([], []);
      });
    const { service, broker, messageService, published } = buildToolsService(chatStream, () => 4096);

    stop = () => {
      broker.abort(toolsPayload.threadId, 'stopped');
    };

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(2);
    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: TOOLS_LEFT_OUT_NOTE });
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: '', canceled: true }),
    );
  });

  it('does not replay the note above an earlier reply to the model', async () => {
    const chatStream = jest.fn(async () =>
      streamFrom(
        [{ message: { content: 'Still your friend.' } }],
        [{ role: 'assistant', content: 'Still your friend.' }],
      ),
    );
    const { service, messageService } = buildToolsService(chatStream, () => 32_768);

    messageService.findByThreadId.mockResolvedValue([
      { id: 'user-0', role: 'user', content: 'Who is Jordan Lee?', files: [] },
      {
        id: 'assistant-0',
        role: 'assistant',
        content: `${TOOLS_LEFT_OUT_NOTE}Jordan Lee is your friend.`,
        files: [],
      },
      { id: 'user-msg', role: 'user', content: 'Are they still?', files: [] },
      { id: 'assistant-msg', role: 'assistant', content: '', files: [] },
    ]);

    await service.execute(toolsPayload);

    const sent = (chatStream.mock.calls[0] as unknown[])[1] as Array<{ role: string; content: string }>;

    expect(sent).toContainEqual(
      expect.objectContaining({ role: 'assistant', content: 'Jordan Lee is your friend.' }),
    );
    expect(JSON.stringify(sent)).not.toContain('Tools were left out');
  });

  it('does not ask again once a round ran its tool calls, even when the next round gets no response', async () => {
    // Round one called a tool and it ran; the round after it waited out the deadline. Asking again from the
    // top would run the call twice. A reply saying the model never started would be false.
    const toolCall = { function: { name: 'create_task', arguments: { title: 'Buy oat milk' } } };
    const chatStream = jest.fn(async () =>
      streamFrom(
        [{ message: { tool_calls: [toolCall] } }],
        [
          { role: 'assistant', content: '', tool_calls: [toolCall] },
          { role: 'tool', content: '{"ok":true}' },
          { role: 'assistant', content: '' },
        ],
        new LlmFirstResponseTimeoutError(payload.model, 90_000),
      ),
    );
    const { service, published, threadService } = buildToolsService(chatStream, () => 32_768);

    await service.execute(toolsPayload);

    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(published).not.toContainEqual({ channel: Channel.TEXT, text: NO_RESPONSE_TEXT });
    expect(published).toContainEqual({ channel: Channel.TEXT, text: EMPTY_TURN_FALLBACK_TEXT });
    expect(threadService.update as jest.Mock).not.toHaveBeenCalledWith(expect.anything(), 'thread-1', {
      generationStatus: 'failed',
    });
  });
});

/**
 * Stop keeps what streamed. `canceled` is stored in `is_deleted`, which every read leaves out, so a stopped reply
 * marked canceled vanished on reload while the database still held its text.
 */
describe('ChatTurnService.execute with a reply stopped part way', () => {
  /** A stream that yields `chunks`, then has the person press Stop before it ends. */
  function stoppedStream(
    broker: ChatGenerationBroker,
    chunks: Array<{ message: { content?: string; thinking?: string } }>,
    accumulated: Array<{ role: string; content: string; tool_calls?: unknown[] }>,
  ) {
    const generator = (async function* () {
      for (const chunk of chunks) {
        yield chunk;
      }

      broker.abort(payload.threadId, 'stopped');
    })();

    Object.defineProperty(generator, 'messages', { get: () => accumulated });
    Object.defineProperty(generator, 'error', { get: () => undefined });

    return generator;
  }

  function build(
    stream: (broker: ChatGenerationBroker) => ReturnType<typeof stoppedStream>,
  ): ReturnType<typeof buildService> & { messageService: { create: jest.Mock } } {
    const messageService = {
      findByThreadId: jest.fn(),
      update: jest.fn(),
      create: jest.fn(async () => ({})),
    };
    const chatStream = jest.fn();
    const built = buildService(chatStream, messageService);

    chatStream.mockImplementation(async () => stream(built.broker));

    return { ...built, messageService };
  }

  it('keeps the part that streamed when the stream accumulated no message', async () => {
    const { service, messageService } = build((broker) =>
      stoppedStream(
        broker,
        [{ message: { thinking: 'hmm' } }, { message: { content: 'The first half' } }],
        [],
      ),
    );

    await service.execute(payload);

    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: '<think>hmm</think>The first half', canceled: false }),
    );
  });

  it('keeps the cut-off reply when the stream accumulated it', async () => {
    const { service, messageService } = build((broker) =>
      stoppedStream(
        broker,
        [{ message: { content: 'The first half' } }],
        [{ role: 'assistant', content: 'The first half' }],
      ),
    );

    await service.execute(payload);

    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: 'The first half', canceled: false }),
    );
  });

  it('keeps the last row of a stopped tool turn that has text', async () => {
    const { service, messageService } = build((broker) =>
      stoppedStream(
        broker,
        [{ message: { content: 'Found it, here' } }],
        [
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: 'memory.search', arguments: {} } }],
          },
          { role: 'tool', content: '[]' },
          { role: 'assistant', content: 'Found it, here' },
        ],
      ),
    );

    await service.execute(payload);

    expect(messageService.create).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ role: 'assistant', content: 'Found it, here', canceled: false }),
    );
    // The tool-call row keeps its own (empty) text. Given the streamed text too, the reply showed twice on reload.
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({
        content: '',
        canceled: false,
        toolCalls: [{ function: { name: 'memory.search', arguments: {} } }],
      }),
    );
  });

  it('keeps the thinking of a reply stopped before its tool call ran, without the call', async () => {
    const { service, messageService } = build((broker) =>
      stoppedStream(
        broker,
        [{ message: { thinking: 'I should search' } }],
        [
          {
            role: 'assistant',
            content: '<think>I should search</think>',
            tool_calls: [{ function: { name: 'memory.search', arguments: {} } }],
          },
        ],
      ),
    );

    await service.execute(payload);

    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({
        content: '<think>I should search</think>',
        canceled: false,
        toolCalls: null,
      }),
    );
  });

  it('drops the unrun call of the last row of a stopped tool turn', async () => {
    const { service, messageService } = build((broker) =>
      stoppedStream(
        broker,
        [{ message: { thinking: 'one more' } }],
        [
          {
            role: 'assistant',
            content: '<think>first</think>',
            tool_calls: [{ function: { name: 'memory.search', arguments: {} } }],
          },
          { role: 'tool', content: '[]' },
          {
            role: 'assistant',
            content: '<think>one more</think>',
            tool_calls: [{ function: { name: 'memory.search', arguments: { q: 'x' } } }],
          },
        ],
      ),
    );

    await service.execute(payload);

    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ toolCalls: [{ function: { name: 'memory.search', arguments: {} } }] }),
    );
    expect(messageService.create).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ role: 'assistant', content: '<think>one more</think>', canceled: false }),
    );
    expect(messageService.create).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.not.objectContaining({ toolCalls: expect.anything() }),
    );
  });

  it('hides a stopped reply whose thinking is only whitespace', async () => {
    const { service, messageService } = build((broker) =>
      stoppedStream(broker, [{ message: { thinking: '\n\n' } }], []),
    );

    await service.execute(payload);

    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: '<think>\n\n</think>', canceled: true }),
    );
  });

  it('still hides a stopped reply that has nothing in it', async () => {
    const { service, messageService } = build((broker) => stoppedStream(broker, [], []));

    await service.execute(payload);

    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: '', canceled: true }),
    );
  });

  it('still hides an empty last row of a stopped tool turn', async () => {
    const { service, messageService } = build((broker) =>
      stoppedStream(
        broker,
        [{ message: { content: 'Let me look' } }],
        [
          {
            role: 'assistant',
            content: 'Let me look',
            tool_calls: [{ function: { name: 'memory.search', arguments: {} } }],
          },
          { role: 'tool', content: '[]' },
          { role: 'assistant', content: '' },
        ],
      ),
    );

    await service.execute(payload);

    expect(messageService.update).toHaveBeenCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: 'Let me look', canceled: false }),
    );
    expect(messageService.create).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ role: 'assistant', content: '', canceled: true }),
    );
  });
});

/**
 * Stop can land before the worker runs the job: the thread is already idle, so the turn is closed without a model
 * call. The placeholder row is normally empty and hidden, but a job retried after an API restart may already have
 * streamed into it.
 */
describe('ChatTurnService.execute on a turn stopped before it ran', () => {
  function build(rowContent: string) {
    const messageService = {
      findByThreadId: jest.fn(),
      findById: jest.fn(async () => ({ id: 'assistant-msg', role: 'assistant', content: rowContent })),
      update: jest.fn(),
    };
    const chatStream = jest.fn();
    const built = buildService(chatStream, messageService);

    built.threadService.findById.mockResolvedValue({ id: 'thread-1', name: null, generationStatus: 'idle' });

    return { ...built, chatStream, messageService };
  }

  it('hides the empty placeholder row', async () => {
    const { service, messageService, chatStream } = build('');

    await service.execute(payload);

    expect(chatStream).not.toHaveBeenCalled();
    expect(messageService.update).toHaveBeenCalledWith(expect.anything(), 'assistant-msg', {
      canceled: true,
    });
  });

  it('keeps a row an earlier run already streamed into', async () => {
    const { service, messageService, chatStream } = build('<think>hmm</think>The first half');

    await service.execute(payload);

    expect(chatStream).not.toHaveBeenCalled();
    expect(messageService.update).not.toHaveBeenCalledWith(expect.anything(), 'assistant-msg', {
      canceled: true,
    });
  });
});

describe('ChatTurnService.execute on a finished tool turn', () => {
  it('stores the answer once when the first round was only a tool call', async () => {
    const messageService = {
      findByThreadId: jest.fn(),
      update: jest.fn(),
      create: jest.fn(async () => ({})),
    };
    const chatStream = jest.fn(async () =>
      streamFrom([{ message: { content: 'Nothing about coffee.' } }], [
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'knowledge', arguments: {} } }] },
        { role: 'tool', content: '[]' },
        { role: 'assistant', content: 'Nothing about coffee.' },
      ] as Array<{ role: string; content: string }>),
    );
    const { service } = buildService(chatStream, messageService);

    await service.execute(payload);

    // The tool-call row used to take every round's streamed text, so the answer showed twice after a reload.
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: '', canceled: false }),
    );
    expect(messageService.create).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ role: 'assistant', content: 'Nothing about coffee.', canceled: false }),
    );
  });
});

/**
 * A reply streaming when the key or session that asked for it is revoked (deleted, Sign out, Sign out everywhere, a
 * password change) used to run to its end. It now stops the way Stop stops it.
 */
describe('ChatTurnService.execute when the key or session that asked for it is revoked', () => {
  const asked = { ...payload, credential: { kind: 'session', sessionId: 'sess-1' } as const };
  const signedIn = [{ '?column?': 1 }];

  /**
   * A real LiveChangesService on a fake database, whose lookups answer `rows`. `revoke()` empties them and sends
   * the notice, then waits for the lookup it starts.
   */
  function build(makeStream: (revoke: () => Promise<void>) => jest.Mock, rows: unknown[] = signedIn) {
    const dataSource = { query: jest.fn(async () => rows) };
    const liveChanges = new LiveChangesService(
      dataSource as never,
      { setContext: jest.fn(), log: jest.fn(), warn: jest.fn() } as never,
    );
    const revoke = async () => {
      dataSource.query.mockResolvedValue([]);
      liveChanges.dispatch(JSON.stringify({ userId: asked.ownerId, revoked: true }));
      await new Promise(setImmediate);
    };

    const chatStream = makeStream(revoke);
    const messageService = {
      findByThreadId: jest.fn(),
      findById: jest.fn(async () => ({ id: 'assistant-msg', role: 'assistant', content: '' })),
      update: jest.fn(),
      create: jest.fn(async () => ({})),
    };

    return { ...buildService(chatStream, messageService, liveChanges), chatStream, dataSource, liveChanges };
  }

  /** Streams `first`, has the session signed out, then streams `rest` unless its signal was aborted by then. */
  function revokedPartWay(revoke: () => Promise<void>, first: string, rest: string) {
    return jest.fn(async (_context: unknown, _messages: unknown, { signal }: { signal: AbortSignal }) => {
      const generator = (async function* () {
        yield { message: { content: first } };
        await revoke();

        // OllamaService.chatStream ends once its signal aborts.
        if (!signal.aborted) {
          yield { message: { content: rest } };
        }
      })();

      Object.defineProperty(generator, 'messages', { get: () => [] });
      Object.defineProperty(generator, 'error', { get: () => undefined });

      return generator;
    });
  }

  const finished = () =>
    jest.fn(async () =>
      streamFrom([{ message: { content: 'All of it' } }], [{ role: 'assistant', content: 'All of it' }]),
    );

  it('aborts the model call, ends the reply for whoever watches it and keeps what streamed, like Stop', async () => {
    const { service, broker, chatStream, messageService, threadService, eventService } = build((revoke) =>
      revokedPartWay(revoke, 'The first half', ' and the rest'),
    );
    const viewer = {
      writeHead: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      on: jest.fn(),
      writableEnded: false,
    };
    broker.pipeToResponse(viewer as never, payload.threadId);

    await service.execute(asked);

    const [, , options] = chatStream.mock.calls[0] as unknown as [unknown, unknown, { signal: AbortSignal }];

    expect(options.signal.aborted).toBe(true);
    expect(viewer.end).toHaveBeenCalled();
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: 'The first half', canceled: false }),
    );
    expect(threadService.update).toHaveBeenLastCalledWith(expect.anything(), 'thread-1', {
      generationStatus: 'idle',
    });
    // No title for a new chat cut off this way, unlike one the person stopped.
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('stops a turn whose session was signed out just after the queue check, with no notice heard', async () => {
    const { service, chatStream, dataSource } = build(() =>
      jest.fn(async (_context: unknown, _messages: unknown, { signal }: { signal: AbortSignal }) => {
        const generator = (async function* () {
          yield { message: { content: 'The first half' } };
          await new Promise(setImmediate);

          if (!signal.aborted) {
            yield { message: { content: ' and the rest' } };
          }
        })();

        Object.defineProperty(generator, 'messages', { get: () => [] });
        Object.defineProperty(generator, 'error', { get: () => undefined });

        return generator;
      }),
    );
    // The queue check reads the session as signed in; the sign-out lands right after it, its notice unheard.
    dataSource.query.mockResolvedValueOnce(signedIn).mockResolvedValue([]);

    await service.execute(asked);

    const [, , options] = chatStream.mock.calls[0] as unknown as [unknown, unknown, { signal: AbortSignal }];

    expect(options.signal.aborted).toBe(true);
  });

  it('does not run a turn whose key was deleted while it waited in the queue', async () => {
    const { service, chatStream, messageService, threadService, eventService } = build(() => jest.fn(), []);

    await service.execute({ ...payload, credential: { kind: 'apiKey', keyId: 'key-1' } });

    expect(chatStream).not.toHaveBeenCalled();
    expect(eventService.send).not.toHaveBeenCalled();
    expect(messageService.update).toHaveBeenCalledWith(expect.anything(), 'assistant-msg', {
      canceled: true,
    });
    expect(threadService.update).toHaveBeenLastCalledWith(expect.anything(), 'thread-1', {
      generationStatus: 'idle',
    });
  });

  // A Stop lets a new chat be named. A revoke that came after it while the turn waited still wins.
  it('gives no title to a chat stopped and then signed out while its turn waited in the queue', async () => {
    const { service, broker, chatStream, eventService } = build(() => jest.fn(), []);
    broker.ensure(payload.threadId);
    broker.abort(payload.threadId, 'stopped');

    await service.execute(asked);

    expect(chatStream).not.toHaveBeenCalled();
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('gives no title to a chat stopped before an API restart whose session was signed out since', async () => {
    const { service, chatStream, eventService, threadService } = build(() => jest.fn(), []);
    threadService.findById.mockResolvedValue({ id: 'thread-1', name: null, generationStatus: 'idle' });

    await service.execute(asked);

    expect(chatStream).not.toHaveBeenCalled();
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('runs to the end while the session stays signed in, then stops listening', async () => {
    const { service, messageService, dataSource, liveChanges } = build(finished);

    await service.execute(asked);

    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: 'All of it', canceled: false }),
    );

    const lookups = dataSource.query.mock.calls.length;
    liveChanges.dispatch(JSON.stringify({ userId: asked.ownerId, revoked: true }));
    await new Promise(setImmediate);

    expect(dataSource.query).toHaveBeenCalledTimes(lookups);
  });

  it('runs the turn when the lookup fails', async () => {
    const { service, chatStream, messageService, dataSource } = build(finished);
    dataSource.query.mockRejectedValue(new Error('connection reset'));

    await service.execute(asked);

    expect(chatStream).toHaveBeenCalled();
    expect(messageService.update).toHaveBeenLastCalledWith(
      expect.anything(),
      'assistant-msg',
      expect.objectContaining({ content: 'All of it', canceled: false }),
    );
  });

  it('leaves a job queued before the credential was recorded alone', async () => {
    const { service, chatStream, dataSource } = build(finished, []);

    await service.execute(payload);

    expect(chatStream).toHaveBeenCalled();
    expect(dataSource.query).not.toHaveBeenCalled();
  });
});

/**
 * A new chat is named by a background job once its first turn ends. A turn that was stopped never queued it, so a
 * chat whose first reply the person stopped kept its "Chat · <time>" name for good, as did one whose turn failed.
 * The title comes from what the person asked, so only a revoked key or session, or a deleted chat, goes without.
 */
describe('ChatTurnService.execute names a new chat however its first turn ended', () => {
  /** A stream that yields `first`, then has the turn stopped for `reason`, then yields `rest` unless that ended it. */
  function stoppedPartWay(broker: ChatGenerationBroker, reason: 'stopped' | 'removed') {
    return jest.fn(async (_context: unknown, _messages: unknown, { signal }: { signal: AbortSignal }) => {
      const generator = (async function* () {
        yield { message: { content: 'The first half' } };

        if (reason === 'removed') {
          broker.onThreadRemoved({ threadId: payload.threadId });
        } else {
          broker.abort(payload.threadId, reason);
        }

        if (!signal.aborted) {
          yield { message: { content: ' and the rest' } };
        }
      })();

      Object.defineProperty(generator, 'messages', { get: () => [] });
      Object.defineProperty(generator, 'error', { get: () => undefined });

      return generator;
    });
  }

  function build(
    thread: { name: string | null; generationStatus: string } = { name: null, generationStatus: 'queued' },
  ) {
    const messageService = {
      findByThreadId: jest.fn(),
      findById: jest.fn(async () => ({ id: 'assistant-msg', role: 'assistant', content: '' })),
      update: jest.fn(),
      create: jest.fn(async () => ({})),
    };
    const chatStream = jest.fn();
    const built = buildService(chatStream, messageService);

    built.threadService.findById.mockResolvedValue({ id: 'thread-1', ...thread });

    return { ...built, chatStream };
  }

  const titleJob = (replyCut?: true) => [
    Events.CHAT_SUMMARIZATION,
    { ownerId: payload.ownerId, threadId: payload.threadId, ...(replyCut && { replyCut }) },
    {
      queue: LLM_BACKGROUND_QUEUE,
      singletonKey: `chat-summarize:${payload.threadId}`,
      priority: INTERACTIVE_JOB_PRIORITY,
    },
  ];

  it('names a chat whose reply finished, from the whole exchange', async () => {
    const { service, chatStream, eventService } = build();
    chatStream.mockImplementation(async () =>
      streamFrom([{ message: { content: 'All of it' } }], [{ role: 'assistant', content: 'All of it' }]),
    );

    await service.execute(payload);

    expect(eventService.send.mock.calls).toEqual([titleJob()]);
  });

  it('names a chat whose reply the person stopped part way, from what they asked', async () => {
    const { service, broker, chatStream, eventService, threadService } = build();
    chatStream.mockImplementation(stoppedPartWay(broker, 'stopped'));

    await service.execute(payload);

    expect(threadService.update).toHaveBeenLastCalledWith(expect.anything(), 'thread-1', {
      generationStatus: 'idle',
    });
    expect(eventService.send.mock.calls).toEqual([titleJob(true)]);
  });

  it('names a chat from the whole exchange when Stop lands while the finished reply is stored', async () => {
    const { service, broker, chatStream, eventService, messageService } = build();
    chatStream.mockImplementation(async () =>
      streamFrom([{ message: { content: 'All of it' } }], [{ role: 'assistant', content: 'All of it' }]),
    );
    // The write that stores the turn carries `canceled`; the ones made while the reply streams do not.
    messageService.update.mockImplementation(async (_context: unknown, _id: string, data: object) => {
      if ('canceled' in data) {
        broker.abort(payload.threadId, 'stopped');
      }

      return {};
    });

    await service.execute(payload);

    expect(eventService.send.mock.calls).toEqual([titleJob()]);
  });

  it('lets a turn asked for while the title is queued have a session of its own', async () => {
    const { service, broker, chatStream, eventService } = build();
    chatStream.mockImplementation(stoppedPartWay(broker, 'stopped'));
    // Stop set the thread idle, so the person can ask again before this turn is done.
    let next: AbortSignal | undefined;
    eventService.send.mockImplementation(async () => {
      next = broker.signal(payload.threadId);

      return ['title-job'];
    });

    await service.execute(payload);

    expect(next?.aborted).toBe(false);
  });

  it('names a chat stopped while its turn waited in the queue', async () => {
    const { service, broker, chatStream, eventService } = build();
    broker.ensure(payload.threadId);
    broker.abort(payload.threadId, 'stopped');

    await service.execute(payload);

    expect(chatStream).not.toHaveBeenCalled();
    expect(eventService.send.mock.calls).toEqual([titleJob(true)]);
  });

  it('names a chat stopped before an API restart picked its turn up again', async () => {
    // Stop set the thread idle. The process that heard it is gone, so there is no signal to read.
    const { service, chatStream, eventService } = build({ name: null, generationStatus: 'idle' });

    await service.execute(payload);

    expect(chatStream).not.toHaveBeenCalled();
    expect(eventService.send.mock.calls).toEqual([titleJob(true)]);
  });

  // The turn ends with the no-response text as its reply. A title call would wait on the same backend, so the
  // person's own first words name the chat, with no model call.
  it('names a chat the model never answered from its first words, with no title job', async () => {
    const { service, chatStream, eventService, messageService, threadService } = build();
    chatStream.mockImplementation(async () =>
      streamFrom([], [], new LlmFirstResponseTimeoutError('gemma4:e4b', 90_000)),
    );
    messageService.findByThreadId.mockResolvedValue([
      { id: 'user-msg', role: 'user', content: 'Plan dinner for six on Friday', files: [] },
      { id: 'assistant-msg', role: 'assistant', content: '', files: [] },
    ]);

    await service.execute(payload);

    expect(chatStream).toHaveBeenCalledTimes(MAX_FIRST_RESPONSE_ATTEMPTS);
    expect(eventService.send).not.toHaveBeenCalled();
    expect(threadService.nameIfUnnamed).toHaveBeenCalledWith(
      expect.anything(),
      'thread-1',
      'Plan dinner for six on Friday',
    );
  });

  it('names a chat whose turn failed, from what was asked', async () => {
    const down = new Error('connect ECONNREFUSED 127.0.0.1:11434');
    const { service, chatStream, eventService } = build();
    chatStream.mockRejectedValue(down);

    await expect(service.execute(payload)).rejects.toBe(down);

    expect(eventService.send.mock.calls).toEqual([titleJob(true)]);
  });

  // The queue runs a failed turn again (`LLM_QUEUE_OPTIONS.retryLimit`). A title queued on each failed attempt took
  // the one model slot during the retry's backoff, ahead of the retry itself.
  it('leaves the title of a failed turn the queue runs again to that run', async () => {
    const down = new Error('connect ECONNREFUSED 127.0.0.1:11434');
    const { service, chatStream, eventService } = build();
    chatStream.mockRejectedValue(down);

    await expect(
      runInJobDelivery({ jobId: 'job-1', queue: LLM_QUEUE, retryCount: 2, retryLimit: 3 }, () =>
        service.execute(payload),
      ),
    ).rejects.toBe(down);

    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('names a failed chat on the attempt the queue does not run again', async () => {
    const down = new Error('connect ECONNREFUSED 127.0.0.1:11434');
    const { service, chatStream, eventService } = build();
    chatStream.mockRejectedValue(down);

    await expect(
      runInJobDelivery({ jobId: 'job-1', queue: LLM_QUEUE, retryCount: 3, retryLimit: 3 }, () =>
        service.execute(payload),
      ),
    ).rejects.toBe(down);

    expect(eventService.send.mock.calls).toEqual([titleJob(true)]);
  });

  it('names a stopped chat on an attempt the queue would have run again', async () => {
    const { service, broker, chatStream, eventService } = build();
    chatStream.mockImplementation(stoppedPartWay(broker, 'stopped'));

    await runInJobDelivery({ jobId: 'job-1', queue: LLM_QUEUE, retryCount: 0, retryLimit: 3 }, () =>
      service.execute(payload),
    );

    expect(eventService.send.mock.calls).toEqual([titleJob(true)]);
  });

  it('still fails the turn with its own error when the title cannot be queued', async () => {
    const down = new Error('connect ECONNREFUSED 127.0.0.1:11434');
    const { service, chatStream, eventService } = build();
    chatStream.mockRejectedValue(down);
    eventService.send.mockRejectedValue(new Error('queue down'));

    await expect(service.execute(payload)).rejects.toBe(down);
  });

  it('names a chat from what was asked when the fallback stood in for the reply', async () => {
    const { service, chatStream, eventService } = build();
    chatStream.mockImplementation(async () =>
      streamFrom(
        [{ message: { thinking: 'searching' } }],
        [{ role: 'assistant', content: '<think>searching</think>' }],
      ),
    );

    await service.execute(payload);

    expect(eventService.send.mock.calls).toEqual([titleJob(true)]);
  });

  it('gives no title to a chat deleted while its reply streamed', async () => {
    const { service, broker, chatStream, eventService } = build();
    chatStream.mockImplementation(stoppedPartWay(broker, 'removed'));

    await service.execute(payload);

    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('gives no title to a turn whose session was signed out while it waited in the queue', async () => {
    // The response that asked for it heard the revoke (OllamaController.watchResponse).
    const { service, broker, chatStream, eventService } = build();
    broker.ensure(payload.threadId);
    broker.abort(payload.threadId, 'revoked');

    await service.execute(payload);

    expect(chatStream).not.toHaveBeenCalled();
    expect(eventService.send).not.toHaveBeenCalled();
  });

  it('leaves a chat that already has a name alone when its reply is stopped', async () => {
    const { service, broker, chatStream, eventService } = build({
      name: 'Dinner plans',
      generationStatus: 'queued',
    });
    chatStream.mockImplementation(stoppedPartWay(broker, 'stopped'));

    await service.execute(payload);

    expect(eventService.send).not.toHaveBeenCalled();
  });
});
