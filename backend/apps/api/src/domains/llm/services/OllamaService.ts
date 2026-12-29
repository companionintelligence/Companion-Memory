import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type ChatResponse,
  type GenerateResponse,
  type Message as OllamaMessage,
  type Tool,
  type ToolCall,
  Ollama,
} from 'ollama';

import type { RequestContext } from '@ci/common/context';
import { type ApiKeyCapability, FULL_CAPABILITY } from '@ci/common/decorators';
import { FeatureService } from '@ci/common/feature';
import { LoggerService } from '@ci/common/logging';
import {
  UNTRUSTED_TOOL_RESULTS_GUARD,
  fenceUntrusted,
  guardToolResultRound,
  unguardToolResult,
  untrustedBlock,
} from '@ci/common/prompt/untrustedBlock';
import { stableJson } from '@ci/common/stableJson';
import config, { UTILITY_MODEL_EXPLICITLY_CONFIGURED } from '@ci/configuration';
import { ModelTierRouter, TIER_PROFILES, type RoutingDecision } from '@ci/domains/model-routing';
import {
  ToolRegistry,
  capabilityAllows,
  intentToolName,
  canonicalizeExecutableToolName,
  type ToolInvocationContext,
  type ToolSchema,
} from '@ci/domains/tools';

import { ChatModelPreferenceService } from '../chat-model-preference.module';
import {
  type ContextBudget,
  NUM_CTX_ENV_VAR,
  messageBytes,
  parseNumCtx,
  resolveContextBudget,
} from '../contextBudget';
import {
  createFirstResponseFetch,
  type FirstResponseFetch,
  isFirstResponseTimeout,
} from '../firstResponseDeadline';
import { sameModel, type UtilityModelChoice } from '../residency/footprint';
import { boundToolResultForPrompt, extraRoundByteBudget, toolResultByteBudget } from '../toolResultBudget';
import type { OllamaModel } from '../types';

import { dropToolMarkup } from './dropToolMarkup';
import { LlmEndpointService } from './LlmEndpointService';
import { OllamaPriorityQueue, type OllamaPriority, type OllamaQueueSnapshot } from './OllamaPriorityQueue';
import type { DriverChatResponse, OpenAiCompatChatDriver } from './OpenAiCompatChatDriver';
import { ResidencyPlannerService } from './ResidencyPlannerService';
import {
  isChatCapableModel,
  type ServedModel,
  type ServerProps,
  servedModelSeesImages,
} from './servedModels';

/**
 * Added to the REQUEST (never stored) for a round that closes a tools turn:
 * the round after the tool budget is spent and the forced prose round, the one
 * extra generation granted when that round has to be asked again in prose.
 * Withholding the tools alone does not stop the loop on the native path:
 * Ollama parses the model's tool-call template tokens whether or not tools
 * were advertised, so an eager model keeps searching until the cap kills the
 * turn with no prose (measured live: three knowledge_search rounds, then the
 * empty-turn fallback). The instruction is what turns the final round into an
 * answer; the discard in the round's `finally` is what makes it final either way.
 *
 * It goes at the end of the system prompt ({@link withClosingInstruction}), not
 * after the tool results. Sent as the last message, nemotron-3-nano read it as
 * the user's turn ("the user just says: Tool use for this turn is over") and
 * answered a question nobody asked: Apple's Wikipedia page after a photo
 * search, the Statue of Liberty after a lookup for a person. Dropping it is no
 * fix either: replayed without it, the model reached for a third lookup.
 */
const FORCED_PROSE_NUDGE =
  "Tool use for this turn is over: do not call any more tools. Answer the user's last message now in " +
  'plain prose, grounded in the tool results in this conversation. If the results do not fully answer ' +
  'it, summarize what was found and say what is missing.';

/**
 * The same instruction for a turn that has no tool results to point at: chat with tools off, or no
 * tool registered, where the native engine still parsed a call and the round has to be asked again.
 * Telling the model to ground its answer in results that are not there invites it to make some up.
 */
const FORCED_PROSE_NUDGE_NO_RESULTS =
  "Do not call any tools. Answer the user's last message now in plain prose.";

/** The closing instruction for {@link withLookupsAsText}, whose results sit in the user's message. */
const LOOKUPS_AS_TEXT_NUDGE =
  "You have no tools in this reply: do not write a tool call. Answer the user's last message now in plain " +
  'prose, grounded in the lookups quoted above it. If they do not fully answer it, summarize what was ' +
  'found and say what is missing.';

/**
 * Ends a turn whose last round still asked for a lookup instead of answering. Without it the reply
 * stopped on whatever the model wrote before the call ("Let me check Oslo too."), which reads as a
 * chat that froze.
 */
export const UNFINISHED_TURN_TEXT =
  "I couldn't finish this answer: it needed more lookups than I can make in one reply. " +
  'Try asking about one part at a time.';

/**
 * A round's messages with a closing instruction at the end of the system prompt.
 *
 * The instruction used to be a system message of its own after the last tool result, where a small
 * model takes whatever comes last for what the user said. The system prompt is the one place it
 * can't be mistaken for the user. A request with no system prompt gets one holding the instruction.
 * The OpenAI-compatible driver already joined every system message into the first one
 * (`hoistSystemMessages`), so this moves the instruction on native Ollama only.
 *
 * A round asked again after a preamble, or after a round of thinking only, would now end on that
 * row of the model's own. The request leaves it out, so the round answers from the tool results.
 * Its answer takes the row's place in the stored turn, so it has to stand on its own. Sent, the row
 * also broke nemotron-3-nano with thinking on. Ollama's renderer for it opens a new turn after the
 * row, with a fresh thinking block, but its parser takes a request that ends on an assistant row
 * with text for one that continues the row. It reads all it gets as answer text, so the new round's
 * thinking came out as the reply.
 *
 * After rounds that offered tools, a closing round already leaves the tools list out. The templates
 * in use render that list inside the system turn, so this edit costs no cached prefix the round
 * still had. A tools-off turn asked again in prose had no tools list to drop: that rare round reads
 * its prompt afresh. So does the turn after it on a single-slot Ollama, because the request left in
 * the cache now differs from the next turn's inside the system prompt.
 */
function withClosingInstruction(messages: OllamaMessage[], instruction: string): OllamaMessage[] {
  const last = messages[messages.length - 1];
  const asked = last?.role === 'assistant' && !last.tool_calls?.length ? messages.slice(0, -1) : messages;
  const [first, ...rest] = asked;

  if (first?.role === 'system') {
    return [{ ...first, content: `${first.content}\n\n${instruction}` }, ...rest];
  }

  return [{ role: 'system', content: instruction }, ...asked];
}

/**
 * The turn's request with its lookups written out as quoted text in front of the question, and no
 * tool call or tool result of this turn left in it.
 *
 * For the round asked again after a closing round wrote another call. A transcript full of calls
 * invites one more, whatever the system prompt says. Replayed on Qwen3.8 27B with seven searches
 * behind it, the closing request came back as a call in 3 of 6 rounds. Written this way it was
 * answered in all 5.
 *
 * The lookups go before the question, so the question stays the last thing the user says. They are
 * fenced: moved out of a `tool` message into the user's own, a mail body would otherwise speak with
 * the user's authority.
 */
function withLookupsAsText(input: OllamaMessage[], turn: OllamaMessage[]): OllamaMessage[] {
  const askedAt = input.findLastIndex((message) => message.role === 'user');

  if (askedAt < 0) {
    return withClosingInstruction(input.concat(turn), FORCED_PROSE_NUDGE);
  }

  const lookups: string[] = [];
  const waiting: ToolCall[] = [];

  for (const message of turn) {
    if (message.role === 'assistant') {
      waiting.push(...(message.tool_calls ?? []));
    } else if (message.role === 'tool') {
      const call = waiting.shift();
      const asked = call ? `${call.function.name} ${stableJson(call.function.arguments ?? {})}` : 'lookup';

      lookups.push(`${fenceUntrusted(asked)}\n${fenceUntrusted(unguardToolResult(message.content))}`);
    }
  }

  const quoted = untrustedBlock(lookups.join('\n\n'), 'Already looked up for the message below:');
  const messages = input.map((message, index) =>
    index === askedAt ? { ...message, content: `${quoted}\n\n${message.content}` } : message,
  );

  return withClosingInstruction(messages, LOOKUPS_AS_TEXT_NUDGE);
}

/**
 * What a `TOOL_QUEUED` result means, put next to the result itself.
 *
 * The chat is the dispatcher that most often meets the confirmation gate and
 * the only one never told what it means: the harness's dispatch packet says
 * "never re-issue a queued call", the chat prompt said nothing. A small model
 * reads `success: false` as a failure to retry, and the loop gives it a second
 * round to retry in. `PendingActionService.propose` hands back the same open
 * card for an identical retry, so a repeat no longer queues a second one — but
 * the model still has to tell the user the truth, which is that nothing has
 * happened yet. In the result rather than the system prompt, so it is paid for
 * only in a turn where something queued, and read at the moment the model
 * decides what to do next. Under `toolResultBudget`'s per-string cap.
 */
export const TOOL_QUEUED_NOTE =
  'Not done yet: this action is waiting for the user to approve it on the Approvals page, and runs only ' +
  'if they do. Tell the user it is awaiting their approval. Do not call this tool again for it — a repeat ' +
  'cannot run it.';

/**
 * The model a PERSON is talking to.
 *
 * Despite the name this is `llm.chatModel`, the operator's interactive-chat
 * choice — so it can be, and on real appliances is, a very large model. Prefer
 * {@link UTILITY_MODEL} for anything running on a cron or a queue; see its doc
 * for why sharing one setting between the two silently breaks background work.
 */
export const PROMPT_MODEL = config.llm.chatModel;

/**
 * How many generations of one chat turn are always offered tools (see
 * `chatStream` for what withdraws them). Two, so a turn can
 * look something up and then act on what it found: "Forget everything about
 * Test Café Delete" needs `knowledge_search` to find the entity and then
 * `memory_forget` on it, and with one round the model searched, was handed no
 * tools for the follow-up, and could only say it couldn't delete. One more
 * generation without tools always follows, so the turn ends in prose.
 */
export const TOOL_OFFER_ROUNDS = 2;

/**
 * The most generations of one turn that are offered tools. A question about several people, places
 * or years needs more than two rounds: stopped at two, Qwen3.8 27B kept asking for searches in the
 * rounds that had to answer, and the reply ended on its preamble. A round past
 * {@link TOOL_OFFER_ROUNDS} needs room in the prompt (`extraRoundByteBudget`) and time
 * ({@link EXTRA_ROUNDS_WITHIN_MS}).
 */
export const MAX_TOOL_OFFER_ROUNDS = 5;

/**
 * How long into a turn an extra round may still start. A slow machine then answers from what it has
 * instead of spending the job's 15 minutes (`expireInSeconds`) on lookups.
 */
export const EXTRA_ROUNDS_WITHIN_MS = 120_000;

/**
 * A tool call's identity within a turn: the same tool with the same arguments is the same call.
 * The name is the one the registry executes, so `knowledge.search` salvaged from markup and a
 * native `knowledge_search` are one tool, and the arguments compare regardless of key order.
 */
function toolCallKey(call: ToolCall): string {
  return `${canonicalizeExecutableToolName(call.function.name)}:${stableJson(call.function.arguments ?? {})}`;
}

/**
 * The model BACKGROUND work should use — extraction, classification, anything
 * whose output is parsed rather than read.
 *
 * Separate from {@link PROMPT_MODEL} because the two jobs want opposite things,
 * and sharing one setting made raising the chat model for quality silently
 * disable every background job on the box: an identical ~1170-token extraction
 * prompt measured over 170s on a 31B model versus 3.6s on a 1B one, cold load
 * included. Prompt evaluation dominates that cost, so neither a longer timeout
 * nor an output cap can recover it — only a smaller model.
 */
export const UTILITY_MODEL = config.llm.utilityModel;
const DEMO_VISION_MODEL = 'gemma3:27b';
const DEMO_TEXT_MODEL = 'qwen3:14b';
const INTERNAL_MODELS = new Set(['nomic-embed-text', 'nomic-embed-text-v2-moe']);

// vLLM / Qwen honor `chat_template_kwargs.enable_thinking`; tool-call parsers
// cover structured tools plus the `<toolcall>` salvage path. Advertise both so
// Chat and Settings can toggle them the same way they do for Ollama.
const OPENAI_MODE_CAPABILITIES = ['completion', 'tools', 'thinking'];

/** How long the boot-time model check waits on the inference backend. */
const PREFLIGHT_TIMEOUT_MS = 5_000;

/**
 * How long one `/api/tags` answer is reused. `resolveModel` lists the served
 * models, then `chatStream` lists them again to validate the one it was handed,
 * so every chat turn asked Ollama to stat every blob on disk twice. The list
 * changes only on a pull or a delete, and ten seconds is short enough that a
 * model pulled through the Hub is selectable before the user has found it in
 * the picker. Shorter than `ResidencyPlannerService.CATALOG_TTL_MS` on purpose:
 * that cache feeds residency planning; this one gates "is this model served",
 * where a stale miss is a visible error.
 */
const MODEL_LIST_TTL_MS = 10_000;

/**
 * How long one `/api/show` answer is reused, per model. `show` parses the GGUF
 * manifest (tens to hundreds of milliseconds on a large model) and reports
 * capabilities that change only when the tag is re-pulled.
 */
const MODEL_SHOW_TTL_MS = 60_000;

type Memo<T> = { key: string; at: number; value: Promise<T> };

/**
 * Bound a promise. The timer is cleared on settle and unref'd meanwhile, so a
 * preflight can never be the reason a process refuses to exit.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        handle = setTimeout(() => reject(new Error(message)), ms);
        handle.unref?.();
      }),
    ]);
  } finally {
    if (handle) {
      clearTimeout(handle);
    }
  }
}

/** Outcome of the boot-time check of {@link PROMPT_MODEL} against the served list. */
export interface ChatModelPreflight {
  /** The configured id — `LLM_DEFAULT_CHAT_MODEL`, or the compiled-in default. */
  model: string;

  /** The backend answered AND the configured id is in its list. */
  available: boolean;

  /**
   * The backend answered at all. `false` separates "your model id is wrong" from
   * "the inference server is not up" — two very different operator actions.
   */
  reachable: boolean;

  servedModels: string[];

  /** Served ids that look like a misspelling of {@link model}. Empty when none do. */
  suggestions?: string[];

  /** Why the backend could not be reached. Only set when `reachable` is false. */
  reason?: string;
}

/**
 * Served ids that plausibly are what the configured id MEANT.
 *
 * Deliberately crude — it compares the alphanumeric skeleton, so `qwen/qwen3-vl-30b`
 * and `qwen3-vl:4b` match on `qwen3vl` while `gemma4:e4b` does not. The goal is to
 * turn "that id is wrong" into "here is the one you meant"; anything cleverer would
 * be a fuzzy-matching library's job and would still only be printing a hint.
 */
export function nearestModelIds(configured: string, served: string[]): string[] {
  const skeleton = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, '');
  const target = skeleton(configured.split('/').pop() ?? configured);

  if (target.length === 0) {
    return [];
  }

  const sharedPrefix = (candidate: string): number => {
    let shared = 0;

    while (shared < candidate.length && shared < target.length && candidate[shared] === target[shared]) {
      shared += 1;
    }

    return shared;
  };

  return (
    served
      .map((id) => ({ id, shared: sharedPrefix(skeleton(id)) }))
      // At least 4 shared characters: enough to bind a model FAMILY (`qwen3`,
      // `gemma`, `llava`) without matching every id that happens to start with `q`.
      .filter((entry) => entry.shared >= 4)
      // Longest shared prefix first, so `qwen3-vl:4b` outranks `qwen3.5:9b` for a
      // configured `qwen/qwen3-vl-30b` rather than losing to it on list order.
      .sort((a, b) => b.shared - a.shared || a.id.localeCompare(b.id))
      .slice(0, 3)
      .map((entry) => entry.id)
  );
}

function chatChunkToGenerateResponse(chunk: ChatResponse): GenerateResponse {
  return {
    model: chunk.model,
    created_at: chunk.created_at,
    response: chunk.message.content,
    done: chunk.done,
    done_reason: chunk.done_reason,
    context: [],
    total_duration: chunk.total_duration,
    load_duration: chunk.load_duration,
    prompt_eval_count: chunk.prompt_eval_count,
    prompt_eval_duration: chunk.prompt_eval_duration,
    eval_count: chunk.eval_count,
    eval_duration: chunk.eval_duration,
  };
}

/**
 * A request context that may also carry the **authority of the principal driving the chat**.
 *
 * Tool calls made from a chat turn are made on behalf of whoever opened that chat, and the model
 * choosing to call `memory.forget` does not grant authority the caller never had. This is how the
 * caller's capability reaches {@link ToolRegistry.executeTool} — which is where it is enforced.
 *
 * Optional so the many in-process callers (`persona`, `schedule`, the listeners) that pass a bare
 * `RequestContext` keep compiling: every one of them passes `enableTools: false` and is the
 * appliance acting as itself, which is full authority. {@link resolveInvocationCapability} makes
 * that reading explicit rather than accidental.
 */
export interface ChatRequestContext extends RequestContext {
  capability?: ApiKeyCapability;
}

/**
 * The authority a chat turn's tool calls run with.
 *
 * Absent means "not an outside caller" — the same reading `apiKeyCapabilityOf` gives a session:
 * a background job or an internal service is the appliance acting on its own behalf. Any surface
 * that accepts an outside request MUST set it (see OllamaController, which reads it off the
 * express request); leaving it unset there is what the ungated-LLM-path bug was.
 */
function resolveInvocationCapability(context: ChatRequestContext): ApiKeyCapability {
  return context.capability ?? FULL_CAPABILITY;
}

interface BasePromptOptions {
  signal?: AbortSignal;
  enableTools?: boolean;
  enableThinking?: boolean;
  /**
   * Explicit priority tier for the local LLM scheduler (`interactive` > `user_job` > `background`).
   * Defaults to `'background'` when `tier === 'utility'` or `model === UTILITY_MODEL`,
   * and `'interactive'` otherwise.
   */
  priority?: OllamaPriority;
  /**
   * Context window to ask the backend for, in tokens (Ollama `options.num_ctx`).
   * Absent leaves the backend's own default alone, which is what every caller
   * did before {@link ContextBudget} existed.
   */
  numCtx?: number;
  /**
   * Cap on the model's own answer, in tokens. Maps to OpenAI `max_tokens` on
   * the compat path and to Ollama `options.num_predict` on the native one.
   *
   * An earlier revision of this comment claimed native Ollama had no separate
   * output cap and that `num_ctx` bounding the whole transcript was the only
   * lever, so this was sent on the OpenAI-compat path alone. That is wrong:
   * `options.num_predict` is exactly an output cap and the pinned client
   * declares it (`ollama@0.5.17`, `Options.num_predict: number`). The mistake
   * had teeth, because the native path is the one that runs here — an
   * unbounded `num_predict` combined with a grammar-constrained unbounded
   * array (`format` holding a JSON Schema whose `items` has no `maxItems`)
   * lets a single call generate until the context window is full. That is
   * what made a 60s budget unmeetable for the planning scan, on a prompt of
   * only ~1.6k tokens.
   */
  maxOutputTokens?: number;
  /**
   * How long this call may wait for the backend's first response, in ms,
   * replacing `llm.firstResponseTimeoutMs` for it. For a non-streaming call
   * the first response is the whole answer, so a caller whose generations
   * legitimately outlast the default (background inference through a pool, on
   * a slow node) raises it here rather than raising it for everyone.
   */
  firstResponseTimeoutMs?: number;
  /**
   * `'json'` asks for syntactically valid JSON and nothing more — the model is
   * still free to invent key names, which small models reliably do. A JSON
   * Schema object instead constrains generation to that shape via grammar, so
   * the caller gets the fields it asked for rather than valid-but-unusable
   * JSON. Prefer the schema form for anything that will be parsed.
   */
  format?: string | Record<string, unknown>;
  /**
   * How long the backend should keep this model resident after the call
   * (Ollama `keep_alive`; a duration string like `'30m'`, or seconds).
   *
   * Absent leaves the server default alone (`OLLAMA_KEEP_ALIVE`, 5 minutes).
   * That default is the reason a periodic job pays a cold model load on most
   * runs: a scan that fires less often than the eviction window always finds
   * the model gone, and reloading a large one costs far more than the call
   * itself. Worse, the load happens INSIDE the caller's timeout budget, so a
   * job whose generation would comfortably fit still fails.
   */
  keepAlive?: string | number;
}

/**
 * Which model a call runs on: a specific id, or the UTILITY tier.
 *
 * `tier: 'utility'` replaces the old `model: UTILITY_MODEL` at every background
 * call site. The difference is that the tier is RESOLVED per call by
 * {@link OllamaService.resolveUtilityModel} — into the utility model at a
 * context that provably fits beside what is already on the GPU, or into the
 * resident chat model when it cannot — instead of being a constant that asked
 * Ollama to load whatever was configured and hoped it fit. See
 * `residency/footprint.ts` for the wedge that hope produced.
 */
type ModelSelection = { model: string; tier?: undefined } | { tier: 'utility'; model?: undefined };

type PromptOptions = BasePromptOptions & ModelSelection;

/**
 * Options for the paths that always name their model — the streaming chat
 * path and the two `/api/generate` wrappers. Only {@link chat} resolves a tier.
 */
type NamedModelPromptOptions = BasePromptOptions & { model: string };

/** Characters per token, the usual rough English/code ratio. */
const CHARS_PER_TOKEN = 4;

/**
 * Cheap prompt-size estimate for tier routing. Deliberately a character count and
 * not a real tokenizer: the router only needs to know which side of a context
 * window a turn lands on, and loading a tokenizer per turn would cost more than
 * the decision is worth. Rounds up, so a turn is never reported as smaller than
 * it is.
 */
export function estimateInputTokens(messages: OllamaMessage[]): number {
  const characters = messages.reduce((total, message) => total + (message.content?.length ?? 0), 0);

  return Math.ceil(characters / CHARS_PER_TOKEN);
}

interface ValidateModelOptions {
  messages?: OllamaMessage[];
  requestedModel?: string | null;
  enableThinking?: boolean;
  enableTools?: boolean;
}

interface ValidateModelResult {
  model: string;
  enableThinking: boolean;
  enableTools: boolean;
}

/**
 * Served models with their `/v1/models` labels and context window. Falls back to bare ids for a
 * driver without {@link OpenAiCompatChatDriver.listServedModels}, which is what a test double built
 * before it existed provides.
 */
async function servedModels(driver: OpenAiCompatChatDriver): Promise<ServedModel[]> {
  if (typeof driver.listServedModels === 'function') {
    return driver.listServedModels();
  }

  return (await driver.listModels()).map((id) => ({ id, labels: [], contextTokens: null }));
}

/** The server's `/props`, or `null` for a driver (or test double) that cannot ask. Never throws. */
async function serverProps(driver: OpenAiCompatChatDriver): Promise<ServerProps | null> {
  if (typeof driver.serverProps !== 'function') {
    return null;
  }

  return driver.serverProps().catch(() => null);
}

/**
 * Whether a served model can take a chat request: never the configured embedder, the Ollama
 * embedders the appliance has shipped, or anything {@link isChatCapableModel} rules out by its
 * labels or name (Lemonade lists rerankers, Whisper and TTS models beside its chat models).
 */
function isChatModel(model: { id: string; labels?: string[] }, name: string): boolean {
  return !INTERNAL_MODELS.has(name) && isChatCapableModel(model, config.embedding.model);
}

/**
 * Settle with `promise`, or reject the moment `signal` aborts — whichever comes
 * first. Without a signal the promise is handed back untouched, so a caller that
 * passes none is completely unaffected.
 *
 * This races; it does not cancel. It is what bounds the parts of a turn that
 * are not a single client call — notably the `validateModel` round trip — and
 * what stops a caller waiting on a host that is down.
 *
 * It is NOT what stops the generation itself. The ollama client posts a
 * one-shot non-streaming request with no signal, so a race here would leave
 * the server generating to completion on an abandoned request; see
 * {@link OllamaService.runNativeChat}, which routes the signal into the
 * client's `fetch` so the socket is genuinely torn down. Both are needed: this
 * bounds the turn, that releases the backend.
 */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));

    if (signal.aborted) {
      onAbort();

      // `promise` is already running and nothing downstream will ever look at
      // it, so it still needs a handler or its eventual failure surfaces as an
      // unhandled rejection and takes the process down. The old early return
      // skipped straight past the one below and left exactly that hole: it went
      // unnoticed only because the inner promise usually settled by RESOLVING,
      // which needs no handler. Anything that makes the aborted path fail
      // promptly — a caller that checks the signal before doing work — turns it
      // into a crash.
      promise.catch(() => undefined);

      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });

    // Attaching a rejection handler here also keeps a late failure on an
    // already-abandoned request from surfacing as an unhandled rejection.
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

@Injectable()
export class OllamaService implements OnModuleInit {
  /** `${userId}:${storedModel}` pairs already warned about by resolveEffectiveChatModel. */
  private readonly staleChatModelOverridesWarned = new Set<string>();

  private lastPreflight: ChatModelPreflight | null = null;

  /** See MODEL_LIST_TTL_MS / MODEL_SHOW_TTL_MS. Keyed by host so an endpoint change never serves the old catalog. */
  private modelListMemo: Memo<Awaited<ReturnType<Ollama['list']>>> | null = null;

  private readonly modelShowMemo = new Map<string, Memo<Awaited<ReturnType<Ollama['show']>>>>();

  private readonly priorityQueue = new OllamaPriorityQueue();

  /** The last line {@link noteChatWindowGrowth} logged, so a window is logged when it changes and not on every call. */
  private lastChatWindowGrowth: string | null = null;

  getQueueSnapshot(): OllamaQueueSnapshot {
    return this.priorityQueue.getSnapshot();
  }

  constructor(
    private readonly llmEndpointService: LlmEndpointService,
    private readonly toolRegistry: ToolRegistry,
    private readonly logger: LoggerService,
    private readonly featureService: FeatureService,
    private readonly modelTierRouter: ModelTierRouter,
    // Optional so the many direct `new OllamaService(...)` unit tests that
    // predate this preference keep compiling unchanged. Nest always supplies
    // it in the real app (see LlmCoreModule); its absence degrades exactly to
    // the OLD behaviour — every user gets the single appliance constant,
    // PROMPT_MODEL — which is what those tests already assert.
    private readonly chatModelPreference?: ChatModelPreferenceService,
    // Optional for the same reason. Absent, `tier: 'utility'` resolves to the
    // bare configured UTILITY_MODEL with no context window — the old behaviour.
    private readonly residencyPlanner?: ResidencyPlannerService,
  ) {
    this.logger.setContext(OllamaService.name);
  }

  /**
   * Check the configured chat model against what the backend actually serves,
   * at boot, and say so LOUDLY when it is not there.
   *
   * ── Why ────────────────────────────────────────────────────────────────────
   *
   * `PROMPT_MODEL` is `LLM_DEFAULT_CHAT_MODEL`, resolved once at import. Every
   * background inference path passes it straight to
   * {@link OllamaService.validateModel}, which throws `Invalid model specified:
   * <id>` — per job, forever, with nothing at boot to say the id was wrong. On a
   * live appliance that produced 36 identical dead letters from
   * `infer.question.answer` alone, all of them `Invalid model specified:
   * qwen/qwen3-vl-30b` — a vLLM/HuggingFace-style repo id set against an Ollama
   * backend that has never had a tag by that name. One ERROR line at boot turns
   * that from a slow leak into a thing an operator reads once.
   *
   * ── Failure handling ───────────────────────────────────────────────────────
   *
   * Never throws. A misconfigured model must not stop the server from booting —
   * chat is one feature of an appliance whose job is to keep ingesting — and the
   * whole point is that the operator gets to READ the diagnosis.
   *
   * An UNREACHABLE backend is a warn, not an error: at boot the inference server
   * routinely has not accepted connections yet, and "could not verify" is a
   * different claim from "your model id is wrong". Only a backend that answered,
   * with a list that does not contain the configured id, is an ERROR.
   *
   * The list call is bounded by {@link PREFLIGHT_TIMEOUT_MS}. A refused
   * connection fails instantly, but a host that ACCEPTS and then never answers
   * would otherwise hold `onModuleInit` — and therefore the whole boot — open
   * indefinitely, which is a far worse failure than the one being diagnosed.
   */
  async onModuleInit(): Promise<void> {
    await this.preflightChatModel();
  }

  /** The most recent {@link preflightChatModel} result, or null before the first run. */
  get chatModelPreflight(): ChatModelPreflight | null {
    return this.lastPreflight;
  }

  /**
   * The SILENT half of {@link preflightChatModel}: ask the backend what it
   * serves, compare it with the configured id, and return the verdict — with no
   * log line and no write to {@link lastPreflight}.
   *
   * Split out because the diagnosis and the check have opposite audiences. The
   * boot check wants to be loud exactly once; a REPEATED caller — the deep
   * health route polls this on every request, and that route is unauthenticated
   * — must not be able to spam the log or overwrite the boot-time record that
   * {@link chatModelPreflight} publishes.
   *
   * `timeoutMs` is a parameter for the same reason: a poller's budget is much
   * shorter than boot's, and a check that outlives its caller's budget can only
   * ever report the caller's timeout instead of naming the backend.
   */
  async checkChatModel(timeoutMs: number = PREFLIGHT_TIMEOUT_MS): Promise<ChatModelPreflight> {
    const model = PROMPT_MODEL;
    let served: string[];

    try {
      served = await withTimeout(
        this.listServedChatModelIds(),
        timeoutMs,
        `the LLM backend did not list its models within ${timeoutMs}ms`,
      );
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);

      return { model, available: false, reachable: false, servedModels: [], reason };
    }

    if (served.includes(model)) {
      return { model, available: true, reachable: true, servedModels: served };
    }

    // `qwen/qwen3-vl-30b` vs the served `qwen3-vl:4b` is the real case: the
    // family is right and the spelling is not, so the near-misses travel with
    // the verdict — they are what make the boot ERROR below actionable rather
    // than just accusatory.
    return {
      model,
      available: false,
      reachable: true,
      servedModels: served,
      suggestions: nearestModelIds(model, served),
    };
  }

  async preflightChatModel(): Promise<ChatModelPreflight> {
    const preflight = await this.checkChatModel();
    const { model, servedModels: served, suggestions = [] } = preflight;

    if (!preflight.reachable) {
      this.logger.warn(
        `Could not verify the configured chat model "${model}" — the inference backend did not answer. ` +
          `If it is still starting this is expected; if it stays unreachable, every LLM job will fail.`,
        { model, reason: preflight.reason },
      );
    } else if (preflight.available) {
      this.logger.log(`Chat model "${model}" is served by the active LLM backend`, {
        model,
        servedModels: served.length,
      });
    } else {
      this.logger.error(
        `Configured chat model "${model}" is NOT served by the active LLM backend. ` +
          `Every background inference job (question answering, summaries, titles) will fail with ` +
          `"Invalid model specified: ${model}" and land in ci.pipeline_dead_letters. ` +
          `Set LLM_DEFAULT_CHAT_MODEL to one of the ${served.length} served ids` +
          `${suggestions.length > 0 ? ` — did you mean ${suggestions.map((id) => `"${id}"`).join(' or ')}?` : ''}` +
          `${served.length > 0 ? ` Served: ${served.join(', ')}.` : ' The backend is serving no chat models at all.'}`,
      );
    }

    return (this.lastPreflight = preflight);
  }

  private get ollama(): Ollama {
    return new Ollama({ host: this.llmEndpointService.getOllamaHost() });
  }

  /**
   * `/api/tags`, memoised for MODEL_LIST_TTL_MS per host. A rejected call is
   * dropped from the memo at once so the next caller retries rather than
   * inheriting the failure for the rest of the window.
   */
  private listModels(): Promise<Awaited<ReturnType<Ollama['list']>>> {
    const key = this.llmEndpointService.getOllamaHost();
    const now = Date.now();
    const memo = this.modelListMemo;

    if (memo && memo.key === key && now - memo.at < MODEL_LIST_TTL_MS) {
      return memo.value;
    }

    const value = this.ollama.list();
    const entry: Memo<Awaited<ReturnType<Ollama['list']>>> = { key, at: now, value };

    this.modelListMemo = entry;
    value.catch(() => {
      if (this.modelListMemo === entry) {
        this.modelListMemo = null;
      }
    });

    return value;
  }

  /** `/api/show` for one model, memoised for MODEL_SHOW_TTL_MS per host; same failure rule as {@link listModels}. */
  private showModel(model: string): Promise<Awaited<ReturnType<Ollama['show']>>> {
    const key = `${this.llmEndpointService.getOllamaHost()}\n${model}`;
    const now = Date.now();
    const memo = this.modelShowMemo.get(key);

    if (memo && now - memo.at < MODEL_SHOW_TTL_MS) {
      return memo.value;
    }

    const value = this.ollama.show({ model });
    const entry: Memo<Awaited<ReturnType<Ollama['show']>>> = { key, at: now, value };

    this.modelShowMemo.set(key, entry);
    value.catch(() => {
      if (this.modelShowMemo.get(key) === entry) {
        this.modelShowMemo.delete(key);
      }
    });

    return value;
  }

  /**
   * A per-request client whose wait for the backend's FIRST response is
   * bounded by `llm.firstResponseTimeoutMs` — see `firstResponseDeadline.ts`
   * for the failure this closes. Every generation goes through one of these;
   * only the metadata calls (`list`, `show`, `ps`) use the bare getter above.
   *
   * `Config.fetch` is the one seam the client leaves open (see runNativeChat's
   * doc comment for the measurements), so the deadline and the caller's
   * signal both reach the socket through it. Construction is trivial and
   * undici pools sockets process-wide, so a client per request costs nothing.
   */
  private boundedClient(
    model: string,
    signal?: AbortSignal,
    deadlineMs: number = config.llm.firstResponseTimeoutMs,
  ): { client: Ollama; deadline: FirstResponseFetch } {
    const deadline = createFirstResponseFetch({
      model,
      deadlineMs,
      signal,
    });

    return {
      client: new Ollama({ host: this.llmEndpointService.getOllamaHost(), fetch: deadline.fetch }),
      deadline,
    };
  }

  /**
   * The error a caller should see when a request went through
   * {@link boundedClient} and failed: the typed deadline error when the
   * deadline fired (however the client re-wrapped the abort), the original
   * otherwise.
   */
  private static surfaceDeadline(deadline: FirstResponseFetch, err: unknown): unknown {
    const fired = deadline.error();

    if (fired == null || isFirstResponseTimeout(err)) {
      return err;
    }

    fired.cause = err;

    return fired;
  }

  /**
   * One non-streaming native `/api/chat` turn that a signal can actually stop.
   *
   * {@link abortable} alone cannot stop one. It races the caller's promise
   * against the signal, so an abort frees the CALLER while the request stays
   * in flight and the server generates to completion, holding its model slot
   * the whole time. For a periodic job that retries on timeout that is
   * actively harmful rather than merely wasteful: every timed-out attempt
   * leaves a full-length generation running, and the next attempt queues
   * behind the pile its predecessors left. A run of retries can therefore make
   * a loaded backend progressively LESS able to answer, which is exactly the
   * failure that motivated this method — observed as ten consecutive planning
   * scans aborting at their 60s budget while the backend never went idle.
   *
   * The signal reaches the socket through a wrapped `fetch`, and that detail is
   * load-bearing — the obvious approaches do not work:
   *
   *   - The client's own `abort()` is a NO-OP here. It walks
   *     `ongoingStreamedRequests`, and only the streaming branch ever registers
   *     one; the non-streaming branch posts with `{ headers }` and no signal at
   *     all (`ollama@0.5.17`, `browser.mjs` `processStreamableRequest`). Calling
   *     it on a non-streaming turn iterates an empty array.
   *   - `ChatRequest` has no per-request `signal` field to pass instead.
   *
   * `Config.fetch` is the one seam the client leaves open, so injecting the
   * signal there is what actually tears the request down. Verified against the
   * pinned client with a server that accepts the POST and never answers:
   * `abort()` leaves the socket open and the promise pending, the wrapped fetch
   * closes the socket and rejects.
   */
  private async runNativeChat({
    model,
    messages,
    format,
    tools,
    signal,
    numCtx,
    maxOutputTokens,
    keepAlive,
    firstResponseTimeoutMs,
    enableThinking = false,
  }: {
    model: string;
    messages: OllamaMessage[];
    format?: string | Record<string, unknown>;
    tools?: Tool[];
    signal?: AbortSignal;
    numCtx?: number;
    maxOutputTokens?: number;
    keepAlive?: string | number;
    firstResponseTimeoutMs?: number;
    enableThinking?: boolean;
  }): Promise<ChatResponse> {
    // A signal that is ALREADY aborted must not start a generation at all.
    // `runChat` awaits `validateModel` — its own network round trip — before
    // getting here, so on a slow host the budget can expire in that window.
    // Without this guard the caller has already been freed by `abortable`, and
    // the request issued below would be orphaned the instant it starts: an
    // abort listener attached to an already-aborted signal never fires.
    signal?.throwIfAborted();

    const { client, deadline } = this.boundedClient(model, signal, firstResponseTimeoutMs);

    try {
      return await client.chat({
        model,
        messages,
        // Always explicit. Omitting `think` hands the decision to the server,
        // and Ollama's default for a thinking-capable model is ON — so every
        // background call (image descriptions, thing vision, titles) was paying
        // for a private chain of thought it never read: measured ~5s of a 7s
        // Gemma description, and far more on a 27B model. `false` is accepted by
        // models without the capability; only `true` is rejected.
        think: enableThinking === true,
        ...(format && { format }),
        ...(tools && tools.length > 0 && { tools }),
        ...(keepAlive != null && { keep_alive: keepAlive }),
        // `num_ctx` used to be sent on the streaming path only, so every
        // non-streaming (background) call got Ollama's VRAM-based default —
        // 32768 on a 24 GiB card — whatever the planner or caller wanted. It
        // shares the `options` bag with `num_predict`; neither may clobber the
        // other (see chatStream for the same shape).
        ...(((numCtx != null && numCtx > 0) || (maxOutputTokens != null && maxOutputTokens > 0)) && {
          options: {
            ...(numCtx != null && numCtx > 0 && { num_ctx: numCtx }),
            ...(maxOutputTokens != null && maxOutputTokens > 0 && { num_predict: maxOutputTokens }),
          },
        }),
      });
    } catch (err: unknown) {
      throw OllamaService.surfaceDeadline(deadline, err);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async getAvailableModels(context: RequestContext): Promise<OllamaModel[]> {
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    if (openAiDriver) {
      const [served, props] = await Promise.all([servedModels(openAiDriver), serverProps(openAiDriver)]);

      return served
        .filter((row) => isChatModel(row, this.parseOllamaModel(row.id).name))
        .map((row) => ({ model: this.parseOllamaModel(row.id), vision: servedModelSeesImages(row, props) }))
        .map(({ model, vision }) => ({
          ...model,
          capabilities: vision ? [...OPENAI_MODE_CAPABILITIES, 'vision'] : OPENAI_MODE_CAPABILITIES,
          vision,
          tools: true,
          thinking: true,
        }));
    }

    const result = await this.listModels();
    const models = result.models.map((model) => this.parseOllamaModel(model.name));
    const visibleModels = models.filter((model) => isChatModel({ id: model.model }, model.name));

    return await Promise.all(
      visibleModels.map(async (model) => {
        const capabilities = await this.fetchModelCapabilities(model.model, {
          throwOnError: false,
        });

        return {
          ...model,
          capabilities,
          vision: capabilities.includes('vision'),
          tools: capabilities.includes('tools'),
          thinking: capabilities.includes('thinking'),
        };
      }),
    );
  }

  async getModelCapabilities(context: RequestContext, requestedModel: string): Promise<string[]> {
    await this.validateModel(context, requestedModel);

    return await this.fetchModelCapabilities(requestedModel);
  }

  async generateStream(
    context: RequestContext,
    prompt: string,
    { model, signal }: NamedModelPromptOptions,
  ): Promise<AsyncGenerator<GenerateResponse> & { buffer: string }> {
    const chunks: string[] = [];
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    const stream = (async function* (self) {
      if (openAiDriver) {
        const iterator = openAiDriver.chatStream({
          model,
          messages: [{ role: 'user', content: prompt }],
          signal,
          enableThinking: false,
        });

        for await (const chunk of iterator) {
          if (chunk.message.content) {
            chunks.push(chunk.message.content);
          }

          yield chatChunkToGenerateResponse(chunk);
        }

        return;
      }

      const { client } = self.boundedClient(model, signal);
      const iterator = await client.generate({
        model,
        prompt,
        stream: true,
      });

      signal?.addEventListener('abort', () => {
        iterator.abort();
      });

      for await (const chunk of iterator) {
        if (chunk && !!chunk.response) {
          chunks.push(chunk.response);
        }

        yield chunk;
      }
    })(this);

    Object.defineProperty(stream, 'buffer', {
      enumerable: true,
      get: () => chunks.join(''),
    });

    return stream as typeof stream & { buffer: string };
  }

  async generate(
    context: RequestContext,
    prompt: string,
    { model, priority }: Omit<NamedModelPromptOptions, 'signal'>,
  ): Promise<GenerateResponse> {
    await this.validateModel(context, model);

    const effectivePriority: OllamaPriority =
      priority ?? (model === UTILITY_MODEL ? 'background' : 'interactive');

    return this.priorityQueue.run(effectivePriority, async () => {
      const openAiDriver = this.llmEndpointService.getOpenAiDriver();

      if (openAiDriver) {
        const response = await openAiDriver.chat({
          model,
          messages: [{ role: 'user', content: prompt }],
        });

        return chatChunkToGenerateResponse(response);
      }

      const { client, deadline } = this.boundedClient(model);

      try {
        return await client.generate({
          model,
          prompt,
        });
      } catch (err: unknown) {
        throw OllamaService.surfaceDeadline(deadline, err);
      }
    });
  }

  async chatStream(
    context: ChatRequestContext,
    messages: OllamaMessage[],
    {
      model,
      signal,
      enableTools = false,
      enableThinking = true,
      numCtx,
      maxOutputTokens,
    }: NamedModelPromptOptions,
  ): Promise<AsyncGenerator<ChatResponse> & { messages: OllamaMessage[]; error?: Error }> {
    await this.validateModel(context, model);

    const inputMessages = messages.slice();
    const availableTools = enableTools ? this.toolsWithinCapability(context) : [];
    const ollamaTools: Tool[] = availableTools.map(this.convertToOllamaTool);
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    const textChunks: string[] = [];
    const thinkChunks: string[] = [];
    const toolCalls: ToolCall[] = [];
    const accumulatedMessages: OllamaMessage[] = [];
    // Up to TOOL_OFFER_ROUNDS rounds offer tools (MAX_TOOL_OFFER_ROUNDS while the
    // lookups are small and quick), then a prose follow-up. A
    // later round is offered tools only while every call so far was a read
    // that succeeded and none repeated an earlier one: re-advertising tools
    // after a failed or partial remember made Qwen retry for minutes on a
    // 2-slot vLLM, and a model repeating a call is going round in circles.
    // Tool XML the model writes into its text is salvaged only in a round that
    // offered tools (salvageTools); any other round's markup is stripped, never
    // run. Calls the engine parsed out of such a round are dropped too.
    const startedAt = Date.now();
    let generateRounds = 0;
    let resultByteBudget = toolResultByteBudget(numCtx);
    let toolsStillOffered = true;
    const callsMade = new Set<string>();
    // The follow-up after a tool round came back with nothing a person can
    // read, or as tool calls (the native engine parses its tool-call tokens
    // even with no tools advertised). It is asked again, once, with tools
    // neither advertised nor salvaged, so the model has to speak to the
    // results it already has. Without that the turn ended blank, on a
    // role:'tool' row or on a preamble, and the viewer saw a chat that froze.
    let scheduleForcedProse = false;
    // The forced round is a round asked again. The row it was asked again after (kept because it had
    // something visible) is replaced when it answers. A round that ran out of room is asked again
    // with thinking off, and one that wrote another call with its lookups as text.
    let forcedProseRound = false;
    let askedAfterOutOfRoom = false;
    let askedAfterCalls = false;
    // The forced round didn't answer either.
    let unfinished = false;
    let askedAfter: { message: OllamaMessage; think: string } | undefined;
    // A backend failure inside the generator is logged and the stream ends
    // quietly (an empty assistant row) rather than throwing at the consumer —
    // long-standing behavior the SSE controller depends on. Recording it here
    // additively lets a caller that CAN do something about a specific failure
    // (ChatTurnService retrying a context overflow with a smaller history
    // budget) see it, without changing what happens to every other caller.
    let streamError: Error | undefined;

    const stream = (async function* (self) {
      do {
        if (signal?.aborted) {
          break;
        }

        let lastChunk: ChatResponse | undefined;
        let handleAbort = () => {};

        let stopLoop = false;

        let deadline: FirstResponseFetch | undefined;
        // Calls the engine parsed out of a round that offered no tools: never
        // run, never streamed (see the finally block).
        const discardedCalls: ToolCall[] = [];

        textChunks.splice(0, textChunks.length);
        thinkChunks.splice(0, thinkChunks.length);

        const iterationToolCalls = toolCalls.splice(0, toolCalls.length);
        // Calls from a round after one whose calls already ran: a later round
        // is offered tools only after lookups, so these may act on what a
        // lookup returned. Under a dial that asks before a delete, every write
        // among them asks too. So does every read from a third-party service,
        // though not one from the owner's own server (see
        // ToolGateOptions.followsLookup).
        const { messages: toolEvaluations, failed: failedCalls } = await self.runToolCalls(
          context,
          iterationToolCalls,
          resultByteBudget,
          { followsLookup: callsMade.size > 0 },
        );

        accumulatedMessages.push(...toolEvaluations);

        const iterationKeys = iterationToolCalls.map(toolCallKey);
        const repeatedCall = iterationKeys.some((key) => callsMade.has(key));

        iterationKeys.forEach((key) => callsMade.add(key));

        // After a write the turn has acted: it answers next instead of being
        // handed the tools again. A second round exists to act on a lookup.
        // Offered again after a write, a model can repeat it (the repeat runs
        // before it is caught) or chain further writes from text it read.
        const wroteSomething = iterationToolCalls.some(
          (call) =>
            self.toolRegistry.getTool(canonicalizeExecutableToolName(call.function.name))?.schema.privacy
              .access !== 'read',
        );

        if (failedCalls > 0 || repeatedCall || wroteSomething) {
          toolsStillOffered = false;
        }

        if (scheduleForcedProse) {
          forcedProseRound = true;
          scheduleForcedProse = false;
        }

        generateRounds += 1;

        if (generateRounds > TOOL_OFFER_ROUNDS && toolsStillOffered) {
          resultByteBudget = extraRoundByteBudget(
            numCtx,
            accumulatedMessages.reduce(
              (bytes, message) => bytes + messageBytes(message.content, message.tool_calls),
              0,
            ),
          );
          // Once withdrawn, tools stay withdrawn. So the loop ends: calls survive only from rounds
          // that offered tools, and there are at most MAX_TOOL_OFFER_ROUNDS of those.
          toolsStillOffered =
            generateRounds <= MAX_TOOL_OFFER_ROUNDS &&
            resultByteBudget > 0 &&
            Date.now() - startedAt < EXTRA_ROUNDS_WITHIN_MS;
        }

        const iterationWillCallTools =
          enableTools && ollamaTools.length > 0 && toolsStillOffered && !forcedProseRound;

        // Withholding the tools is not enough to end the tool loop on the
        // native path: Ollama parses the model's tool-call template tokens
        // whether or not tools were advertised, so an eager model just keeps
        // searching (measured live: three knowledge_search rounds, no prose,
        // fallback shown). Request-only, never pushed onto
        // accumulatedMessages — persistTurn writes those as thread rows and a
        // stored system row would replay into every later turn.
        // The round after the tool budget is spent (or after tools were withdrawn) offers none, but
        // used to say so nowhere: the model planned its next lookup out loud ("let me pull the newest
        // one specifically") and that preamble became the answer. Told, it answers from the results.
        const lookedUp = accumulatedMessages.some((message) => message.role === 'tool');
        const closingRound = !iterationWillCallTools && enableTools && ollamaTools.length > 0 && lookedUp;
        const roundMessages = inputMessages.concat(accumulatedMessages);
        let requestMessages = roundMessages;

        if (forcedProseRound && askedAfterCalls && lookedUp) {
          requestMessages = withLookupsAsText(inputMessages, accumulatedMessages);
        } else if (forcedProseRound || closingRound) {
          requestMessages = withClosingInstruction(
            roundMessages,
            lookedUp ? FORCED_PROSE_NUDGE : FORCED_PROSE_NUDGE_NO_RESULTS,
          );
        }

        // Unless it wrote another call (withLookupsAsText), a round asked again is the round it
        // repeats with the row it wrote left out (see
        // withClosingInstruction): byte for byte the same request, which sampling still answers
        // differently. One that ran out of room thinking would run out again, so it goes with thinking
        // off. The others keep it. With thinking off, nemotron-3-nano wrote its reasoning as the reply
        // in 2 of 7 rounds asked again, once ending on a literal "</think>" that was stored as the answer.
        const roundThinking = enableThinking && !(forcedProseRound && askedAfterOutOfRoom);

        try {
          if (openAiDriver) {
            const iterator = openAiDriver.chatStream({
              model,
              messages: requestMessages,
              tools: iterationWillCallTools ? ollamaTools : undefined,
              signal,
              enableThinking: roundThinking,
              // Markup is read as a tool call only in a round that offered
              // tools. The closing round offers none, and text the model
              // writes there is the answer: when it quotes an email or an
              // invite that carries tool markup, salvaging it would run a call
              // nobody asked for, with the owner's authority. A second tool
              // round reads the first round's results and still salvages, so
              // the registry's capability and approval gate is what bounds a
              // call quoted from one.
              salvageTools: iterationWillCallTools,
              // Every round that offers no tools (the follow-up, the forced
              // prose round) keeps its markup out of the streamed text and
              // emits no calls.
              discardToolMarkup: enableTools && !iterationWillCallTools,
              maxTokens: maxOutputTokens,
            });

            for await (const { discardedToolCalls, ...chunk } of iterator) {
              // The driver drops a discarding round's calls itself and names them here, so they
              // count as discarded below just as the native engine's do.
              discardedCalls.push(...(discardedToolCalls ?? []));
              lastChunk = chunk;

              if (chunk.message.content) {
                textChunks.push(chunk.message.content);
              }

              if (chunk.message.thinking) {
                thinkChunks.push(chunk.message.thinking);
              }

              yield keepOfferedToolCalls(chunk, iterationWillCallTools, toolCalls, discardedCalls);
            }
          } else {
            const bounded = self.boundedClient(model, signal);

            deadline = bounded.deadline;

            const iterator = await bounded.client.chat({
              model,
              messages: requestMessages,
              stream: true,
              // Native Ollama: `think` is a first-class flag. vLLM is the other
              // branch above and uses chat_template_kwargs.enable_thinking.
              // Sent explicitly in both directions — see runNativeChat for why
              // an omitted flag is not "off".
              think: roundThinking,
              ...(iterationWillCallTools && { tools: ollamaTools }),
              // Ollama sizes num_ctx from the memory it sees, which on a
              // unified-memory box means the model's full window (and a giant
              // KV cache) for a one-line chat. CI-Hub already computed the
              // right number for this hardware; honor it when it reached us.
              //
              // `num_predict` rides in the same `options` bag and must not
              // clobber it — this branch used to send `num_ctx` alone, so a
              // caller's `maxOutputTokens` was silently dropped on the native
              // streaming path while the OpenAI branch above honored it as
              // `maxTokens`. ChatTurnService passes one, so the primary
              // interactive chat path was the one losing it.
              ...(((numCtx != null && numCtx > 0) || (maxOutputTokens != null && maxOutputTokens > 0)) && {
                options: {
                  ...(numCtx != null && numCtx > 0 && { num_ctx: numCtx }),
                  ...(maxOutputTokens != null && maxOutputTokens > 0 && { num_predict: maxOutputTokens }),
                },
              }),
            });

            handleAbort = () => iterator.abort();

            signal?.addEventListener('abort', handleAbort);

            // Same rule as `discardToolMarkup` above.
            const chunks: AsyncIterable<DriverChatResponse> =
              enableTools && !iterationWillCallTools ? dropToolMarkup(iterator) : iterator;

            for await (const { discardedToolCalls, ...chunk } of chunks) {
              discardedCalls.push(...(discardedToolCalls ?? []));
              lastChunk = chunk;

              if (chunk.message.content) {
                textChunks.push(chunk.message.content);
              }

              if (chunk.message.thinking) {
                thinkChunks.push(chunk.message.thinking);
              }

              yield keepOfferedToolCalls(chunk, iterationWillCallTools, toolCalls, discardedCalls);
            }
          }

          if (lastChunk?.done) {
            self.logger.log('LLM prompt evaluation completed', {
              model: lastChunk.model,
              totalDuration: lastChunk.total_duration ? lastChunk.total_duration / 1_000_000 : undefined,
              loadDuration: lastChunk.load_duration ? lastChunk.load_duration / 1_000_000 : undefined,
              evalDuration: lastChunk.prompt_eval_duration
                ? lastChunk.prompt_eval_duration / 1_000_000
                : undefined,
              promptCount: lastChunk.prompt_eval_count,
              evalCount: lastChunk.eval_count,
              doneReason: lastChunk.done_reason,
            });
          }
        } catch (err) {
          if (!(err instanceof DOMException && err.name === 'AbortError')) {
            const surfaced = deadline ? OllamaService.surfaceDeadline(deadline, err) : err;
            const error = surfaced as Error;

            streamError = error instanceof Error ? error : new Error(String(surfaced));

            self.logger.error('LLM prompt evaluation completed', {
              model: lastChunk?.model ?? model,
              doneReason: 'error',
              errorMessage: error?.message ?? String(err),
              errorStack: error instanceof Error ? error.stack : undefined,
            });

            stopLoop = true;
          }
        } finally {
          // A round that offered no tools runs no calls, whatever the model
          // wanted. The native engine parses tool-call tokens whether or not
          // tools were advertised. These calls used to run at the top of the
          // next pass (only the round after was then forced to prose): a write
          // the model was never offered, made with the owner's authority after
          // the turn had already written or looked up all it was allowed to.
          // The forced round's answer is final for the same reason. They are
          // kept out of the stream (a tool block for a call that never runs),
          // out of the loop condition below and out of the stored message.
          if (discardedCalls.length > 0) {
            self.logger.log('Discarding tool calls from a round that offered no tools', {
              model: lastChunk?.model ?? model,
              forcedProseRound,
              discarded: discardedCalls.map((call) => call.function.name),
            });
          }

          const think = thinkChunks.join('');
          const content = textChunks.join('');
          const visible = content.trim().length > 0 || think.trim().length > 0;
          // Ask once more, tools off, when the round after tools came back
          // blank, or when this round (which did not fail) wanted a call it
          // was not offered: its text is then a preamble ("let me check one
          // more place") or only thinking, not the answer. A blank row is
          // dropped. A visible one is kept until the round asked again answers
          // (below). The forced round itself never asks again, so this cannot
          // loop.
          //
          // A round after tools that only thought is asked again too. With the
          // closing instruction in the system prompt, nemotron-3-nano ended 9
          // of 30 replayed closing rounds that way, with no call parsed out of
          // them. Kept as the answer, the turn read "I wasn't able to put
          // together an answer this turn".
          //
          // A round that ran out of room with thinking already off is not asked
          // again: it would get the same request and stop the same way.
          const thoughtOnly = content.trim().length === 0 && streamError === undefined;
          const outOfRoom = !roundThinking && lastChunk?.done_reason === 'length';
          const askAgainInProse =
            !signal?.aborted &&
            !forcedProseRound &&
            !outOfRoom &&
            toolCalls.length === 0 &&
            ((iterationToolCalls.length > 0 && (!visible || thoughtOnly)) ||
              (discardedCalls.length > 0 && streamError === undefined));

          if (askAgainInProse) {
            scheduleForcedProse = true;
            askedAfterOutOfRoom = lastChunk?.done_reason === 'length';
            askedAfterCalls = discardedCalls.length > 0;
            stopLoop = false;
            streamError = undefined;
          }

          unfinished =
            forcedProseRound &&
            !signal?.aborted &&
            streamError === undefined &&
            (discardedCalls.length > 0 || content.trim().length === 0);

          // A blank row is not stored: the forced round answers instead. Nor is the forced round's own
          // blank answer: stored, it closed the thread on an empty assistant row after the preamble it
          // was meant to replace; dropped, a turn left with no text at all gets the empty-turn fallback.
          if ((!askAgainInProse || visible) && !(forcedProseRound && !visible && toolCalls.length === 0)) {
            // A round asked again that answers replaces the row it was asked again after. That row is a
            // plan for a lookup that never ran, or thinking, or an answer this round has just written
            // again: stored next to it, the same answer showed twice in the chat. Its thinking moves to
            // the new row. Stopped, failed or with no text, the round leaves the row where it was.
            const replaced =
              forcedProseRound && content.trim().length > 0 && !signal?.aborted && streamError === undefined
                ? askedAfter
                : undefined;
            const rowThink = replaced
              ? [replaced.think, think].filter((part) => part.trim()).join('\n\n')
              : think;

            if (replaced) {
              accumulatedMessages.splice(accumulatedMessages.indexOf(replaced.message), 1);
            }

            const message = {
              role: 'assistant',
              content: (rowThink ? `<think>${rowThink}</think>` : '') + content,
              ...(toolCalls.length > 0 && { tool_calls: toolCalls.slice() }),
            } satisfies OllamaMessage;

            accumulatedMessages.push(message);

            if (askAgainInProse) {
              askedAfter = { message, think };
            }
          }

          signal?.removeEventListener('abort', handleAbort);

          if (signal?.aborted) {
            self.logger.log('LLM prompt evaluation completed', {
              model: lastChunk?.model ?? model,
              doneReason: 'canceled',
            });
          }
        }

        if (stopLoop) {
          break;
        }
      } while (toolCalls.length > 0 || scheduleForcedProse);

      // A turn with no text at all gets ChatTurnService's empty-turn fallback instead.
      const wrapUp =
        savedKnowledgeWrapUp(accumulatedMessages) ??
        (unfinished && accumulatedMessages.some(hasProse) ? UNFINISHED_TURN_TEXT : null);
      if (wrapUp && !signal?.aborted) {
        accumulatedMessages.push({ role: 'assistant', content: wrapUp });
        yield {
          model,
          created_at: new Date(),
          // Streamed text is shown as one reply, so the note starts a paragraph of its own.
          message: { role: 'assistant', content: wrapUp === UNFINISHED_TURN_TEXT ? `\n\n${wrapUp}` : wrapUp },
          done: false,
          done_reason: '',
          total_duration: 0,
          load_duration: 0,
          prompt_eval_count: 0,
          prompt_eval_duration: 0,
          eval_count: 0,
          eval_duration: 0,
        };
      }
    })(this);

    Object.defineProperty(stream, 'messages', {
      enumerable: true,
      get: () => accumulatedMessages,
    });

    Object.defineProperty(stream, 'error', {
      enumerable: true,
      get: () => streamError,
    });

    return stream as typeof stream & { messages: OllamaMessage[]; error?: Error };
  }

  /**
   * `signal` is optional and additive: it now bounds the whole call — the model
   * lookup included, since that is its own round trip to a host that may be
   * down — rather than being dropped from the parameter type as it used to be.
   */
  async chat(
    context: ChatRequestContext,
    messages: OllamaMessage[],
    options: PromptOptions,
  ): Promise<ChatResponse> {
    return abortable(this.runChat(context, messages, options), options.signal);
  }

  private async runChat(
    context: ChatRequestContext,
    messages: OllamaMessage[],
    options: PromptOptions,
  ): Promise<ChatResponse> {
    const {
      enableTools = false,
      format,
      enableThinking = false,
      signal,
      maxOutputTokens,
      keepAlive,
      firstResponseTimeoutMs,
    } = options;
    const selection: UtilityModelChoice =
      options.tier === 'utility' ? await this.resolveUtilityModel() : { model: options.model };
    const model = selection.model;
    // A caller's explicit window wins; then the utility plan's (unless it lands on the chat
    // model); then the chat-context plan for whatever model this call runs on, which for the
    // chat model is the window a chat turn with tools uses. Nothing is left to Ollama's own default: that
    // default was a second planner (32k on a 24 GB card) that disagreed with this one on
    // every cold start, and the two took turns reloading the model — 29 loads in 3.5 min
    // on 2026-09-22. `CI_LLM_NUM_CTX` still outranks the planner, as it does for chat.
    const numCtx = options.numCtx ?? (await this.selectionContextTokens(selection));
    // The planner's watchdog names the window in what it reports, so it hears the one this
    // call asked for. On the chat model that is the shared window, not the utility plan's.
    const sentChoice: UtilityModelChoice = numCtx === selection.numCtx ? selection : { ...selection, numCtx };

    await this.validateModel(context, model);

    const inputMessages = messages.slice();
    const availableTools = enableTools ? this.toolsWithinCapability(context) : [];
    const ollamaTools: Tool[] = availableTools.map(this.convertToOllamaTool);
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    const accumulatedMessages: OllamaMessage[] = [];
    const effectivePriority: OllamaPriority =
      options.priority ??
      (options.tier === 'utility' || model === UTILITY_MODEL ? 'background' : 'interactive');

    let response: ChatResponse;

    try {
      response = await this.priorityQueue.run(
        effectivePriority,
        () =>
          openAiDriver
            ? openAiDriver.chat({
                model,
                messages: inputMessages,
                tools: enableTools && ollamaTools.length > 0 ? ollamaTools : undefined,
                format,
                enableThinking,
                signal,
                maxTokens: maxOutputTokens,
                timeoutMs: firstResponseTimeoutMs,
              })
            : this.runNativeChat({
                model,
                messages: inputMessages,
                format,
                tools: enableTools && ollamaTools.length > 0 ? ollamaTools : undefined,
                signal,
                numCtx,
                maxOutputTokens,
                keepAlive,
                firstResponseTimeoutMs,
                enableThinking,
              }),
        signal,
      );
    } catch (err: unknown) {
      // The planner's watchdog wants to know when the call that was supposed
      // to bring the utility model in never got an answer — see
      // ResidencyPlannerService.noteUtilityOutcome for what it does with it.
      if (options.tier === 'utility') {
        this.residencyPlanner?.noteUtilityOutcome(sentChoice, { ok: false, error: err });
      }

      throw err;
    }

    if (options.tier === 'utility') {
      this.residencyPlanner?.noteUtilityOutcome(sentChoice, { ok: true });
    }

    const willCallTools =
      enableTools && response.message.tool_calls && response.message.tool_calls.length > 0;

    accumulatedMessages.push({
      role: response.message.role,
      content: response.message.content,
      ...(willCallTools && { tool_calls: response.message.tool_calls }),
    } satisfies OllamaMessage);

    if (!willCallTools) {
      return response;
    }

    const toolEvaluations = await this.handleToolCalls(
      context,
      response.message.tool_calls ?? [],
      toolResultByteBudget(null),
    );

    accumulatedMessages.push(...toolEvaluations);

    if (openAiDriver) {
      return openAiDriver.chat({
        model,
        messages: inputMessages.concat(accumulatedMessages),
        tools: enableTools && ollamaTools.length > 0 ? ollamaTools : undefined,
        format,
        enableThinking,
        signal,
        maxTokens: maxOutputTokens,
        timeoutMs: firstResponseTimeoutMs,
      });
    }

    // The follow-up turn is a second full generation on a LONGER transcript
    // (the original messages plus every tool result), so it is the more
    // expensive of the two — and it used to be issued bare: no signal, no
    // output cap, no keep_alive. A caller whose budget had already expired got
    // an uncancellable generation here no matter what it passed, which is the
    // same orphaning `runNativeChat` exists to prevent.
    return this.runNativeChat({
      model,
      messages: inputMessages.concat(accumulatedMessages),
      signal,
      numCtx,
      maxOutputTokens,
      keepAlive,
      firstResponseTimeoutMs,
      enableThinking,
    });
  }

  /**
   * What `tier: 'utility'` runs on right now: the configured utility model at
   * a context window that fits beside the models already resident on the GPU,
   * or the resident chat model when that cannot be shown. Delegates to
   * {@link ResidencyPlannerService}; without one (direct construction in unit
   * tests, or a planner that is off) it is the plain configured id, unplanned.
   *
   * Never throws — a planning failure degrades to the old behaviour and the
   * chat call itself reports whatever is actually wrong with the backend.
   */
  async resolveUtilityModel(): Promise<UtilityModelChoice> {
    if (!this.residencyPlanner) {
      return { model: UTILITY_MODEL };
    }

    return this.residencyPlanner.resolveUtilityModel();
  }

  /**
   * The window and parameter size the next utility call will actually use.
   * `CI_LLM_NUM_CTX` wins, then the utility plan's `numCtx`, then the chat
   * context plan, then the on-device tier profile. Never throws.
   */
  async resolveUtilityScanProfile(): Promise<{
    model: string;
    contextTokens: number;
    parameterBillions: number | null;
  }> {
    const selection = await this.resolveUtilityModel();
    const contextTokens =
      (await this.selectionContextTokens(selection)) ?? TIER_PROFILES.on_device.maxContextTokens;
    let parameterBillions: number | null = null;

    try {
      if (!this.llmEndpointService.usesOpenAiDriver()) {
        const response = (await this.showModel(selection.model)) as {
          details?: { parameter_size?: string };
        };
        parameterBillions = parameterBillionsFrom(response.details?.parameter_size);
      }
    } catch {
      parameterBillions = null;
    }

    return { model: selection.model, contextTokens, parameterBillions };
  }

  /**
   * The context window to ask for `model` (the chat model when absent). On an
   * OpenAI-compatible backend, what its `/v1/models` row reports. On Ollama,
   * {@link ResidencyPlannerService.resolveChatContextTokens}: the loaded window
   * when the model is resident, else the largest rung that fits the card.
   *
   * For the configured chat model, that window grown the way a chat turn grows
   * it for the tool definitions ({@link resolveContextBudget} with this
   * appliance's tools). Every caller of the chat model goes through here (chat
   * turns, background jobs, image descriptions), so they all load it at one
   * window. Ollama reloads a model to change its window but only once nothing
   * is running on it. While background jobs kept the model at the window it
   * happened to be loaded at (4096 on an 8 GB card when the planner could not
   * size it), a chat turn that needed 32768 for its tools waited out every try.
   * `CI_LLM_NUM_CTX` still wins, as it does for a chat turn. The summary
   * service asks for the same window (`CHAT_CONTEXT_TOKENS` in its config.py).
   *
   * `null` (no planner, a backend that reports no window or a model other than
   * the chat model that cannot be sized) leaves the caller's fallback in place.
   * Never throws.
   */
  async resolveChatContextTokens(model?: string): Promise<number | null> {
    const target = model ?? config.llm.chatModel;
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    if (openAiDriver) {
      return this.servedContextTokens(openAiDriver, target);
    }

    if (!this.residencyPlanner) {
      return null;
    }

    const planned = await this.residencyPlanner.resolveChatContextTokens(target);

    if (!sameModel(target, config.llm.chatModel)) {
      return planned;
    }

    let toolDefinitionBytes = 0;

    try {
      toolDefinitionBytes = this.toolDefinitionBytes({});
    } catch (err: unknown) {
      // Every call on the chat model, background jobs included, waits on this
      // answer, so a tool schema that cannot be listed must not fail them.
      this.logger.warn('Could not measure the tool definitions; the chat window is not grown for them', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const budget = resolveContextBudget({ measuredContextTokens: planned, toolDefinitionBytes });

    this.noteChatWindowGrowth(target, planned, budget);

    return budget.maxContextTokens;
  }

  /**
   * Logs it when the chat model's shared window is not the planner's. The
   * planner logs its own window and a turn's budget log names the shared one
   * as the planner's, so without this the growth shows nowhere.
   */
  private noteChatWindowGrowth(model: string, planned: number | null, budget: ContextBudget): void {
    const grown = budget.source !== NUM_CTX_ENV_VAR && budget.maxContextTokens !== planned;
    const note = grown
      ? `Chat window for "${model}": ${budget.maxContextTokens} tokens for every caller, grown from ${
          planned == null
            ? `the ${budget.plannedContextTokens}-token default (the planner could not size it)`
            : `the planner's ${planned}`
        } to leave room for ${budget.reservedToolTokens} tokens of tool definitions`
      : null;

    if (note === this.lastChatWindowGrowth) {
      return;
    }

    this.lastChatWindowGrowth = note;

    if (note) {
      this.logger.log(note);
    }
  }

  /**
   * The window the chat model is loaded at on Ollama right now. `null` when
   * it is not loaded, the backend is OpenAI-compatible or there is no planner. See
   * {@link ResidencyPlannerService.residentContextTokens}. Never throws.
   */
  async residentChatContextTokens(model?: string): Promise<number | null> {
    if (this.llmEndpointService.getOpenAiDriver() || !this.residencyPlanner) {
      return null;
    }

    return this.residencyPlanner.residentContextTokens(model);
  }

  /**
   * The window an OpenAI-compatible backend says it runs `model` with — Lemonade's
   * `context_length`, vLLM's `max_model_len` (see `servedModels.ts`), else a bare llama-server's
   * `/props` `n_ctx`. The residency planner
   * cannot answer here (it reads Ollama's `/api/ps`), and without this the chat budget fell back to
   * the static tier profile whatever the backend had actually loaded. `null` when the backend does
   * not say, or cannot be asked.
   */
  private async servedContextTokens(driver: OpenAiCompatChatDriver, model: string): Promise<number | null> {
    try {
      const served = await servedModels(driver);
      const listed = served.find((row) => row.id === model)?.contextTokens;

      if (listed != null) {
        return listed;
      }

      // A bare llama-server lists only the training window on `/v1/models`;
      // what it loaded is on `/props`.
      return (await serverProps(driver))?.contextTokens ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The window a call that named none should ask for: CI-Hub's `CI_LLM_NUM_CTX`
   * when exported, else the planner's answer for `model`, else `undefined` so
   * the request carries no `num_ctx` (an OpenAI-compatible backend ignores it
   * anyway). Never throws.
   */
  private async defaultContextTokens(model: string): Promise<number | undefined> {
    const configured = parseNumCtx(process.env[NUM_CTX_ENV_VAR]);
    if (configured != null) {
      return configured;
    }

    if (this.llmEndpointService.getOpenAiDriver()) {
      return undefined;
    }

    return (await this.resolveChatContextTokens(model)) ?? undefined;
  }

  /**
   * The window for a call on `selection` that named none. A utility plan's own
   * window stands, except on the chat model: a call routed there (or a utility
   * model that is the chat model) asks the chat model's window like every other
   * caller, not the window the model happens to be loaded at.
   */
  private async selectionContextTokens(selection: UtilityModelChoice): Promise<number | undefined> {
    if (selection.numCtx != null && !sameModel(selection.model, config.llm.chatModel)) {
      return selection.numCtx;
    }

    return this.defaultContextTokens(selection.model);
  }

  async resolveModel(context: RequestContext, opts?: ValidateModelOptions): Promise<ValidateModelResult> {
    const { messages = [], requestedModel, enableThinking = false, enableTools = false } = opts ?? {};

    // Both branches below decide it.
    let resolvedModel: string;
    let resolvedThinking = enableThinking;
    let resolvedTools = enableTools;

    const pinnedDemoModelsEnabled = await this.featureService.isFeatureEnabled('pinned.demo.models');

    if (pinnedDemoModelsEnabled) {
      const hasVisualContent = messages.some((message) => message.images && message.images.length > 0);

      resolvedModel = hasVisualContent ? DEMO_VISION_MODEL : DEMO_TEXT_MODEL;
      resolvedThinking = hasVisualContent ? false : true;
      resolvedTools = hasVisualContent ? false : true;
      await this.validateModel(context, resolvedModel);
    } else {
      resolvedModel = await this.resolveServedChatModel(context, requestedModel, messages);
      resolvedModel = await this.applyTierRouting(resolvedModel, messages, resolvedThinking);

      // Tools are the caller's request AND the model's ability. The web app
      // already sends `enableTools: false` for a model that lacks them, but
      // `POST /llm/generate` defaults the flag to TRUE, so any other client
      // handed a no-tools model (the compiled-in default `gemma3:1b` is one) got
      // a 400 from the backend and an empty turn — or, where the flag was right
      // and the prompt was not, a model told to use tools it did not have. The
      // turn runs without them, and `ChatTurnService` says so in its prompt.
      if (resolvedTools && !(await this.modelSupportsTools(resolvedModel))) {
        resolvedTools = false;
      }
    }

    return {
      model: resolvedModel,
      enableThinking: resolvedThinking,
      enableTools: resolvedTools,
    };
  }

  /**
   * Whether `model` can be offered tools.
   *
   * Only a POSITIVE answer that it cannot turns them off. An OpenAI-compatible
   * backend has no per-model probe (the model list advertises `tools: true` for
   * everything it serves, so this agrees with it), an Ollama too old to report
   * capabilities returns none at all — "none reported" is not "no tools" — and a
   * probe that fails leaves the caller's request standing: the backend is the
   * authority, and it will say so if it disagrees.
   */
  private async modelSupportsTools(model: string): Promise<boolean> {
    if (this.llmEndpointService.getOpenAiDriver()) {
      return true;
    }

    try {
      const capabilities = await this.fetchModelCapabilities(model);

      return capabilities.length === 0 || capabilities.includes('tools');
    } catch {
      return true;
    }
  }

  /**
   * Consult {@link ModelTierRouter} for the chat model, when the operator has opted
   * in via `llm.tierRouting.enabled` (`LLM_TIER_ROUTING_ENABLED`).
   *
   * ── Why this is opt-in ──────────────────────────────────────────────────────
   *
   * The router's on-device context window (`TIER_PROFILES.on_device`, 8_192) is an
   * *estimate* mirroring Apple's on-device/PCC split — its own doc comment says so.
   * Turning that guess into the default escalation threshold for every chat turn
   * would change model selection on every appliance for a number nobody measured.
   * So the flag defaults to `false` and this method returns `baseModel` untouched,
   * reproducing pre-routing selection exactly. An operator who turns it on names
   * the two model ids AND, ideally, the real context window
   * (`LLM_TIER_ROUTING_ON_DEVICE_CONTEXT_TOKENS`), which replaces the estimate.
   *
   * ── What it does NOT touch ──────────────────────────────────────────────────
   *
   * Vision turns. A turn carrying images is resolved by model *capability*
   * (`resolveServedChatModel`), and a tier has no opinion about whether its model
   * can see. Routing is skipped outright so the vision choice survives verbatim.
   *
   * The chosen id flows into whichever driver `chat`/`chatStream` picks — native
   * `ollama.chat` or `OpenAiCompatChatDriver` — because both take their model from
   * this one resolution. Routing is a *selection* concern, not a transport one.
   */
  private async applyTierRouting(
    baseModel: string,
    messages: OllamaMessage[],
    enableThinking: boolean,
  ): Promise<string> {
    const routing = config.llm.tierRouting;

    if (!routing.enabled) {
      return baseModel;
    }

    if (messages.some((message) => message.images && message.images.length > 0)) {
      return baseModel;
    }

    const onDeviceModel = routing.onDeviceModel.trim();
    const escalatedModel = routing.escalatedModel.trim();
    const served = await this.listServedChatModelIds();
    // No escalation target, or one the backend is not serving, is exactly the
    // "PCC unavailable" case the router already knows how to fall back from.
    const cloudAvailable = escalatedModel.length > 0 && served.includes(escalatedModel);

    const decision: RoutingDecision = this.modelTierRouter.decide({
      estimatedInputTokens: estimateInputTokens(messages),
      // A user who asked for thinking asked for deeper reasoning.
      reasoningLevel: enableThinking ? 'deep' : 'moderate',
      cloudAvailable,
      ...(routing.onDeviceContextTokens > 0 && {
        onDeviceContextTokens: routing.onDeviceContextTokens,
      }),
    });

    const target = decision.tier === 'private_cloud' ? escalatedModel : onDeviceModel;
    // An unconfigured or unserved tier model means "no opinion" — keep what the
    // served-model resolution already chose rather than failing the turn.
    const model = target.length > 0 && served.includes(target) ? target : baseModel;

    this.logger.debug('Model tier routing decision', {
      tier: decision.tier,
      reasoningLevel: decision.reasoningLevel,
      downgraded: decision.downgraded,
      reasons: decision.reasons,
      maxContextTokens: decision.profile.maxContextTokens,
      baseModel,
      model,
    });

    return model;
  }

  /**
   * Pick a chat model that is actually loaded on the active backend (vLLM via
   * OpenAI-compat, or Ollama). Config defaults like `gemma3:1b` are only used
   * when that id is in the served list — title jobs and background inference
   * must not fail because the compile-time default is not loaded.
   *
   * When the turn carries images and the backend is native Ollama, prefer a
   * served model that reports the `vision` capability. The stash version still
   * sent images to `PROMPT_MODEL` whenever that id was loaded (usually a
   * text-only chat model). OpenAI-compat backends (vLLM) expose a single chat
   * id — keep that; listeners complete on a non-multimodal 400 rather than
   * inventing `llava:7b`.
   */
  /**
   * The chat model a user's turn actually runs on — including the model a
   * vision turn (a turn carrying images) is shown.
   *
   * `effectiveChatModel` is {@link ChatModelPreferenceService}'s per-user
   * override, falling back to the appliance's {@link PROMPT_MODEL} constant
   * when the user has none. It is the SAME model for a text turn and an
   * image turn — a deliberate simplification over what this method used to
   * do, which was scan every model the backend had installed (not just
   * loaded) for the first one reporting the `vision` capability and silently
   * reroute an image turn onto it. That meant a household appliance with two
   * models pulled could load-swap on every other request depending on
   * whether the last one carried an image — the exact GPU thrash a shared
   * appliance can least afford (each swap is a multi-second reload, and on a
   * VRAM-constrained card it evicts the OTHER model outright).
   *
   * The one exception is {@link UTILITY_MODEL}, and only when
   * {@link UTILITY_MODEL_EXPLICITLY_CONFIGURED} — an operator (or the Hub
   * installer, on hardware with room for two resident models) set
   * `LLM_UTILITY_MODEL` on purpose. If IT reports vision, a vision turn uses
   * it instead of the user's chat model: background vision work (image
   * descriptions, thing-vision extraction) is exactly the kind of job a
   * smaller model should carry, sized to the box by whoever configured it —
   * never guessed at by scanning what happens to be installed.
   *
   * If neither the utility model nor the user's chat model can do vision, this
   * still returns the user's chat model. The two vision listeners already
   * treat the resulting 400 (`isNonMultimodalModelError`) as "complete the
   * job without a description" rather than a failure — silently picking some
   * OTHER model instead would reintroduce the thrash this replaced.
   */
  private async resolveServedChatModel(
    context: RequestContext,
    requestedModel?: string | null,
    messages: OllamaMessage[] = [],
  ): Promise<string> {
    const served = await this.listServedChatModelIds();

    if (served.length === 0) {
      throw new Error('No chat model is currently served by the inference backend');
    }

    const hasVisualContent = messages.some((message) => message.images && message.images.length > 0);

    // Per-model capability probing (both the explicit-request check just
    // below and resolveVisionModel's own) is skipped on the OpenAI-compat
    // transport: `/v1/models` tells what getAvailableModels reports — a
    // `vision` label where the backend publishes one (Lemonade), nothing
    // where it doesn't (vLLM, llama.cpp) — and there is no per-model
    // capability route to ask beyond that. resolveVisionModel already returns
    // the plain effective chat model in that case; skip straight past it
    // rather than calling fetchModelCapabilities against a transport that
    // cannot answer it.
    if (hasVisualContent && !this.llmEndpointService.getOpenAiDriver()) {
      // An explicit, actually-vision-capable request wins outright — this is
      // the interactive Capture flow's own model picker (a person choosing,
      // for this one photo, right now), which must keep working exactly as
      // before. Automatic/background vision work (image descriptions, thing
      // vision) essentially never sets this; requestedModel is undefined and
      // resolution falls straight through to the rule below.
      const requested = requestedModel?.trim();

      if (requested && served.includes(requested)) {
        const requestedCaps = await this.fetchModelCapabilities(requested, { throwOnError: false });

        if (requestedCaps.includes('vision')) {
          return requested;
        }
      }

      const { model } = await this.resolveVisionModel(context.userId, served);

      if (served.includes(model)) {
        return model;
      }
    }

    const effectiveChatModel = await this.resolveEffectiveChatModel(context.userId, served);
    const candidates = [requestedModel, effectiveChatModel].filter((model): model is string =>
      Boolean(model && model.trim()),
    );

    return candidates.find((model) => served.includes(model)) ?? served[0];
  }

  /**
   * The chat model this user's work actually runs on: their Settings → Model
   * override when the backend is serving it, otherwise the appliance default
   * ({@link PROMPT_MODEL}) when THAT is served, otherwise the default anyway
   * and the caller decides (chat falls through to the first served model; a
   * vision probe of an unserved model reads as "cannot see").
   *
   * A stored override naming a model that is no longer installed — the tag
   * was removed or renamed underneath the preference — must not steer
   * anything. Before this it did, twice over: chat skipped the appliance
   * default entirely and landed on whichever model `ollama list` returned
   * first, and {@link resolveVisionModel} probed the missing model's
   * capabilities, got none, and silently switched "Describe images" off for
   * every job (measured 2026-09-16: a stale `qwen3.6:27b` after the tag was
   * removed drained the whole description queue as "disabled"). The
   * preference itself is left in place — the settings page clears it — this
   * only stops it winning. Warned once per user and model per process, not
   * once per queued job.
   */
  private async resolveEffectiveChatModel(userId: string | undefined, served: string[]): Promise<string> {
    const userOverride = userId ? await this.chatModelPreference?.getChatModel(userId) : null;

    if (userOverride && served.includes(userOverride)) {
      return userOverride;
    }

    if (userOverride) {
      const key = `${userId}:${userOverride}`;

      if (!this.staleChatModelOverridesWarned.has(key)) {
        this.staleChatModelOverridesWarned.add(key);
        this.logger.warn(
          'Stored chat model is not served by the active LLM backend; ignoring the preference',
          {
            userId,
            storedModel: userOverride,
            fallbackModel: served.includes(PROMPT_MODEL) ? PROMPT_MODEL : (served[0] ?? null),
          },
        );
      }
    }

    return PROMPT_MODEL;
  }

  /**
   * The single source of truth for "what model does this user's vision work
   * run on, and can it actually see" — shared by {@link resolveServedChatModel}
   * (a chat turn carrying images) and {@link ImageDescriptionPreferenceService}
   * (deciding whether "Describe images" defaults on). Both MUST agree: a
   * setting that defaulted on for a model the chat path would never actually
   * hand images to would describe nothing and look broken.
   *
   * See {@link resolveServedChatModel}'s doc comment for why this is one model
   * for everyone's vision work (barring the opt-in utility-model exception),
   * not a scan of every installed model.
   */
  async resolveVisionModel(
    userId: string | undefined,
    served?: string[],
  ): Promise<{ model: string; supportsVision: boolean }> {
    const servedIds = served ?? (await this.listServedChatModelIds());
    const effectiveChatModel = await this.resolveEffectiveChatModel(userId, servedIds);

    // OpenAI-compat has no per-model capability probe, and there is no second
    // model to prefer. Whether the one model sees comes from the best signal
    // the backend gives — a `vision` label on its `/v1/models` row (Lemonade,
    // and CI-Hub's pool passes it through), llama-server's `/props`, else the
    // model's name; see `servedModelSeesImages`.
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    if (openAiDriver) {
      // The model chat actually lands on: the effective one when served, else
      // the first served — the same fall-through `resolveServedChatModel`
      // makes — so vision work never names a model the backend does not have.
      const model = servedIds.includes(effectiveChatModel)
        ? effectiveChatModel
        : (servedIds[0] ?? effectiveChatModel);
      const [served, props] = await Promise.all([
        servedModels(openAiDriver).catch(() => []),
        serverProps(openAiDriver),
      ]);
      const row = served.find((candidate) => candidate.id === model) ?? { id: model, labels: [] };

      return { model, supportsVision: servedModelSeesImages(row, props) };
    }

    if (UTILITY_MODEL_EXPLICITLY_CONFIGURED && servedIds.includes(UTILITY_MODEL)) {
      const utilityCaps = await this.fetchModelCapabilities(UTILITY_MODEL, { throwOnError: false });

      if (utilityCaps.includes('vision')) {
        return { model: UTILITY_MODEL, supportsVision: true };
      }
    }

    const caps = await this.fetchModelCapabilities(effectiveChatModel, { throwOnError: false });

    return { model: effectiveChatModel, supportsVision: caps.includes('vision') };
  }

  private async listServedChatModelIds(): Promise<string[]> {
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    if (openAiDriver) {
      const served = await servedModels(openAiDriver);

      return served
        .filter((row) => isChatModel(row, this.parseOllamaModel(row.id).name))
        .map((row) => row.id);
    }

    const result = await this.listModels();

    return result.models
      .map((model: { name: string }) => model.name)
      .filter((name: string) => isChatModel({ id: name }, this.parseOllamaModel(name).name));
  }

  private parseOllamaModel(model: string): OllamaModel {
    const [fullName, tag = 'latest'] = model.split(':');
    const parts = fullName.split('/');

    if (parts.length === 2) {
      const [namespace, name] = parts;

      return {
        model,
        namespace,
        name,
        tag,
      };
    }

    return {
      model,
      namespace: null,
      name: parts[0],
      tag,
    };
  }

  /**
   * Bytes of the tool definitions {@link chatStream} would offer this caller,
   * as the JSON it sends them in, or 0 when it would offer none. The chat
   * path holds them out of the context window before it plans the rest.
   */
  toolDefinitionBytes(context: ChatRequestContext): number {
    const tools = this.toolsWithinCapability(context).map(this.convertToOllamaTool);

    return tools.length > 0 ? Buffer.byteLength(JSON.stringify(tools), 'utf8') : 0;
  }

  /**
   * Whether a chat request can ask for its own window. Ollama loads the model
   * with the `num_ctx` a request names. An OpenAI-compatible server runs the
   * window it was started with and ignores `num_ctx`, so a plan that grew past
   * that window would only admit more than fits.
   */
  chatWindowCanGrow(): boolean {
    return this.llmEndpointService.getOpenAiDriver() == null;
  }

  /**
   * The tools to advertise to the model for this caller.
   *
   * Mirrors what MCP's `getToolsForRequest` does for its catalog: do not offer a read-only caller
   * a delete it will be refused. This is presentation, not enforcement — the model can name any
   * tool it likes regardless of what it was shown, which is why the registry re-checks — but a
   * model handed a catalog whose entries fail is a model that retries them.
   */
  private toolsWithinCapability(context: ChatRequestContext): ToolSchema[] {
    const capability = resolveInvocationCapability(context);

    return this.toolRegistry
      .getAgentFacingTools(context)
      .filter((schema) => capabilityAllows(schema.privacy, capability));
  }

  private async handleToolCalls(
    context: ChatRequestContext,
    toolCalls: ToolCall[],
    resultByteBudget: number,
  ): Promise<OllamaMessage[]> {
    return (await this.runToolCalls(context, toolCalls, resultByteBudget)).messages;
  }

  /**
   * {@link handleToolCalls}, plus how many of the calls did not succeed (an
   * error, a refusal, or a write queued for approval), which decides whether
   * the next round of a chat turn is offered tools again.
   */
  private async runToolCalls(
    context: ChatRequestContext,
    toolCalls: ToolCall[],
    resultByteBudget: number,
    { followsLookup = false }: { followsLookup?: boolean } = {},
  ): Promise<{ messages: OllamaMessage[]; failed: number }> {
    if (toolCalls.length === 0) {
      this.logger.debug('No tool calls to evaluate, skipping handling', {
        userId: context.userId,
      });

      return { messages: [], failed: 0 };
    }

    this.logger.debug('Processing tool calls', {
      toolCallCount: toolCalls.length,
      toolNames: toolCalls.map((tc) => tc.function.name),
      userId: context.userId,
    });

    // The name and arguments below came out of a language model that was reading user-supplied
    // text, so they are attacker-influenced input, not a decision the caller made. The capability
    // carried here is what bounds them: the registry refuses anything above it.
    const invocationContext: ToolInvocationContext = {
      ...context,
      capability: resolveInvocationCapability(context),
      ...(followsLookup && { followsLookup }),
    };

    const toolResults = await Promise.all(
      toolCalls.map(async (toolCall) => {
        const { name, arguments: args } = toolCall.function;
        const toolName = canonicalizeExecutableToolName(name);

        try {
          const result = await this.toolRegistry.executeTool(toolName, invocationContext, args);

          if (result.success) {
            return { call: toolCall, result: result.data, success: true };
          }

          return {
            call: toolCall,
            // The note first, so a hard truncation of an oversized result cuts
            // the error's details rather than what the model is meant to do.
            result:
              result.error?.code === 'TOOL_QUEUED'
                ? { note: TOOL_QUEUED_NOTE, error: result.error }
                : { error: result.error },
            success: false,
          };
        } catch (error) {
          this.logger.error('Tool execution failed', {
            toolName,
            error: error instanceof Error ? error.message : String(error),
            userId: context.userId,
          });

          return {
            call: toolCall,
            result: { error: 'Tool execution failed' },
            success: false,
          };
        }
      }),
    );

    // Bounded, never raw-stringified: tool results are the one prompt block
    // the context budget does not admit, and an unbounded one loses the whole
    // follow-up turn to window truncation. See toolResultBudget.ts for the
    // measured incident.
    //
    // `resultByteBudget` is the ROUND's share of the context window (see
    // toolResultByteBudget's own doc), not each individual call's — a round
    // with N tool calls must split it N ways, or the round's actual total is
    // N times the intended budget. The guard sentence below is part of the
    // round, so it is paid for out of the same budget rather than on top.
    const guardCost = UNTRUSTED_TOOL_RESULTS_GUARD.length + 1;
    const perCallByteBudget = Math.max(
      1,
      Math.floor(Math.max(0, resultByteBudget - guardCost) / toolResults.length),
    );

    // Fenced, not raw: a result is whatever the archive held — the matched
    // email's body, verbatim — and the model reads it in the same position it
    // reads the user. The pre-retrieved evidence block is already fenced
    // (`ChatTurnService`); this is the same guard for the results the model
    // fetches itself mid-turn. See `untrustedBlock.ts` for why JSON already
    // supplies the structural half and the sentence is the missing prose half.
    const contents = guardToolResultRound(
      toolResults.map(({ result }) => boundToolResultForPrompt(result, perCallByteBudget)),
    );

    return {
      messages: contents.map((content) => ({ role: 'tool' as const, content }) satisfies OllamaMessage),
      failed: toolResults.filter(({ success }) => !success).length,
    };
  }

  private convertToOllamaTool(toolSchema: ToolSchema): Tool {
    return {
      type: 'function',
      function: {
        name: intentToolName(toolSchema.name),
        description: toolSchema.description,
        parameters: toolSchema.parameters,
      },
    };
  }

  private async validateModel(_context: RequestContext, requestedModel: string) {
    const openAiDriver = this.llmEndpointService.getOpenAiDriver();

    if (openAiDriver) {
      const modelIds = await openAiDriver.listModels();

      if (!modelIds.includes(requestedModel)) {
        throw new Error(`Invalid model specified: ${requestedModel}`);
      }

      return;
    }

    const result = await this.listModels();
    const validModel = result.models.find((model) => model.name === requestedModel);

    if (!validModel) {
      throw new Error(`Invalid model specified: ${requestedModel}`);
    }
  }

  private async fetchModelCapabilities(
    requestedModel: string,
    options: { throwOnError?: boolean } = {},
  ): Promise<string[]> {
    const { throwOnError = true } = options;

    if (this.llmEndpointService.usesOpenAiDriver()) {
      return OPENAI_MODE_CAPABILITIES;
    }

    try {
      const response = (await this.showModel(requestedModel)) as {
        capabilities?: unknown;
      };

      if (!Array.isArray(response.capabilities)) {
        return [];
      }

      return response.capabilities
        .filter((capability): capability is string => typeof capability === 'string')
        .map((capability) => capability.toLowerCase());
    } catch (error) {
      if (throwOnError) {
        throw error;
      }

      this.logger.warn('Failed to fetch Ollama model capabilities while listing models', {
        model: requestedModel,
        error: error instanceof Error ? error.message : String(error),
      });

      return [];
    }
  }
}

function parameterBillionsFrom(raw: string | undefined): number | null {
  if (raw == null) {
    return null;
  }

  const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([bBmM])?/);

  if (!match) {
    return null;
  }

  const value = Number(match[1]);

  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }

  return match[2]?.toLowerCase() === 'm' ? value / 1_000 : value;
}

/**
 * A streamed chunk with its tool calls sorted: collected into `kept` when the
 * round offered tools. Otherwise they go into `discarded` and are left out of
 * the chunk that is yielded, so the viewer is not shown a call that never runs.
 */
function keepOfferedToolCalls(
  chunk: ChatResponse,
  offered: boolean,
  kept: ToolCall[],
  discarded: ToolCall[],
): ChatResponse {
  const calls = chunk.message.tool_calls;

  if (!calls?.length) {
    return chunk;
  }

  if (offered) {
    kept.push(...calls);

    return chunk;
  }

  discarded.push(...calls);
  const message = { ...chunk.message };
  delete message.tool_calls;

  return { ...chunk, message };
}

/** Whether an assistant row has text a person reads, thinking aside. */
function hasProse(message: OllamaMessage): boolean {
  return (
    message.role === 'assistant' && message.content.replace(/<think>[\s\S]*?<\/think>/g, '').trim() !== ''
  );
}

/**
 * Exported for direct unit testing — see `__tests__/OllamaService.savedKnowledgeWrapUp.test.ts`.
 * A tool-only turn (the model called `memory.remember` or similar and produced
 * no prose of its own) leaves the user looking at silence unless something
 * says what happened; a turn that already has prose needs no synthetic
 * addition.
 */
export function savedKnowledgeWrapUp(messages: OllamaMessage[]): string | null {
  const assistants = messages.filter((message) => message.role === 'assistant');
  const hasTools = assistants.some((message) => (message.tool_calls?.length ?? 0) > 0);
  if (!hasTools || assistants.some(hasProse)) {
    return null;
  }

  let saved = 0;
  for (const message of messages) {
    if (message.role !== 'tool' || !message.content) {
      continue;
    }

    try {
      // The first result of a round carries the untrusted-content guard ahead
      // of its JSON (see `handleToolCalls`); take it off before parsing.
      const parsed = JSON.parse(unguardToolResult(message.content)) as {
        error?: unknown;
        createdNodes?: number;
        createdRelationships?: number;
        updatedNodes?: number;
        updatedRelationships?: number;
      };
      if (parsed.error) {
        continue;
      }

      // An update is a save too — and `memory.remember` reports a create that
      // reused an existing id as one.
      saved +=
        (parsed.createdNodes ?? 0) +
        (parsed.createdRelationships ?? 0) +
        (parsed.updatedNodes ?? 0) +
        (parsed.updatedRelationships ?? 0);
    } catch {
      // Tool payloads that are not JSON are not a save summary.
    }
  }

  return saved > 0 ? 'Saved.' : null;
}
