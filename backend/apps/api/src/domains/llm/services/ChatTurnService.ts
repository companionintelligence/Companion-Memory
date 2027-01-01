import { Inject, Injectable, Optional, forwardRef } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { type Message as OllamaMessage, type ToolCall } from 'ollama';

import { type RequestContext, type ServiceContext, toServiceContext } from '@ci/common/context';
import { FeatureService } from '@ci/common/feature';
import { LoggerService } from '@ci/common/logging';
import {
  UntrustedMarkerScrubber,
  fenceUntrusted,
  stripUntrustedMarkers,
  untrustedBlock,
} from '@ci/common/prompt/untrustedBlock';
import { Channel } from '@ci/common/rpc';
import config from '@ci/configuration';
// Deep import, not the `@ci/domains/agent` barrel: AgentModule already imports
// LLMModule, so pulling the barrel in here would close an import cycle. The
// concrete file reaches nothing under `domains/llm` that reaches back.
import { RecallService } from '@ci/domains/agent/services/RecallService';
import {
  MessageService,
  ThreadService,
  verifyMemoryCitations,
  type Message,
  type MessageGrounding,
  type Thread,
} from '@ci/domains/conversations';
import { DescriptiveQuestionService } from '@ci/domains/daily-metrics';
import { currentJobDelivery, Events, EventService, INTERACTIVE_JOB_PRIORITY } from '@ci/domains/events';
import { FileService } from '@ci/domains/files';
import { ActionService } from '@ci/domains/intelligence';
import { CREDENTIAL_RECHECK_MS, LiveChangesService } from '@ci/domains/live-changes';
import { UserContextService } from '@ci/domains/memory';
import { FileChunkService } from '@ci/domains/parsing';
import { ACTIVE_TASK_STATUSES, TaskService } from '@ci/domains/planning';
import { HbpeService } from '@ci/domains/predictions';
import { SummaryService } from '@ci/domains/summaries';

import {
  ATTACHMENT_NOTES,
  attachmentContentBudget,
  attachmentNoRoomStub,
  attachmentTextDemand,
  classifyAttachment,
  decodeAttachmentText,
  documentTextDemand,
  keptDocuments,
  planDocument,
  quoteDocumentText,
  renderAttachmentBlock,
  type AttachmentEntry,
} from '../attachmentText';
import { LLM_BACKGROUND_QUEUE, LLM_QUEUE, type ThreadGenerationStatus } from '../constants';
import {
  MAX_CONTEXT_SHRINK_LEVEL,
  MAX_INLINE_IMAGES_PER_MESSAGE,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_TEXT_BYTES_PER_FILE,
  MAX_PARSED_CHUNKS_PER_FILE,
  MIN_INLINE_TEXT_BYTES,
  attachmentStub,
  isContextOverflowError,
  messageBytes,
  NUM_CTX_ENV_VAR,
  parseNumCtx,
  planAttachmentTextAllowance,
  planContextAdmission,
  planInlineAttachments,
  resolveContextBudget,
  toolsFitWindow,
  type ContextBudget,
} from '../contextBudget';
import { ChatGenerateEvent, type ChatGeneratePayload } from '../events';
import { isFirstResponseTimeout } from '../firstResponseDeadline';
import { foldHistory } from '../foldHistory';
import {
  quotedTitleRequest,
  THREAD_TITLE_SYSTEM_PROMPT,
  titleExcerptFromMessage,
  provisionalTitleFromMessage,
  sidebarTitleFromModel,
} from '../threadTitle';
import {
  TOOLS_LEFT_OUT_NOTE,
  TOOLS_LEFT_OUT_REFUSAL,
  TOOLS_OFF_BASE_PROMPT,
  TOOLS_OFF_GUARD,
  TOOLS_OFF_REFUSAL,
  TOOLS_OFF_TURN_CONTEXT_HEADER,
  TOOLS_OFF_TURN_REMINDER,
  isWriteRequest,
  withoutToolsLeftOutNote,
} from '../toolsOff';

import { ChatGenerationBroker, type ChatTurnStopReason } from './ChatGenerationBroker';
import { OllamaService, type ChatRequestContext } from './OllamaService';

/** A file attached to a chat message that has bytes behind it. */
type AttachedFile = NonNullable<Message['files']>[number] & { key: string };

interface TurnContextOptions {
  leadingAssistantMessages?: OllamaMessage[];
  /** The newest user turn's text, for {@link ChatTurnService.buildRecallSection}. */
  recallQuery?: string | null;
  /** Bytes the conversation left unspent, which the recall block may use. */
  recallBudgetBytes?: number;
  /** Whether this turn has tools; when it has none the block ends with {@link TOOLS_OFF_TURN_REMINDER}. */
  toolsEnabled?: boolean;
  onGrounding?: (grounding: MessageGrounding) => void;
}

/**
 * Names the in-flight snapshot message the base prompt points the model at.
 * Exported so a test can assert none of it ever reaches the system prompt.
 */
export const TURN_CONTEXT_HEADER = '# Live snapshots (current as of this turn)';

/**
 * Heading the pre-retrieved evidence sits under, inside the SAME untrusted
 * fence as the Plan / Forecast / Brief / Stats snapshots. Exported so a test
 * can assert it never reaches the system prompt.
 */
export const RECALL_SECTION_HEADER = '## Recalled memory (retrieved for this turn)';

/**
 * How long grounded recall may hold up a chat turn before the turn goes on
 * without it. Retrieval is a nicety here — the model still has `memory.recall`
 * — so the ceiling is set by what a person will sit through before the first
 * token, not by what the query planner would like.
 */
const GROUNDED_RECALL_TIMEOUT_MS = 3_000;

/**
 * Bound a promise. The timer is cleared on settle and unref'd meanwhile, so a
 * slow retrieval can never be the reason a process refuses to exit. Mirrors the
 * private helper of the same name in `OllamaService`, which is not exported.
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

/**
 * The question this turn is actually about: the newest admitted user row.
 *
 * Read off the admitted rows rather than the raw thread so the retrieval query
 * is a message the model will also see — a query built from a row the budget
 * dropped would ground the answer in text nobody quoted.
 */
function latestUserText(messages: readonly Message[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (message.role === 'user' && message.content?.trim()) {
      return message.content.trim();
    }
  }

  return null;
}

/**
 * Same wrap {@link OllamaService.chatStream} uses when it accumulates a turn.
 * Reloading a finished (or throttled) row then parses `<think>` the same way a
 * live THINK+TEXT stream does.
 */
export function persistedAssistantContent(thinking: string, text: string): string {
  return thinking ? `<think>${thinking}</think>${text}` : text;
}

/** `notice` put in front of a stored assistant row's text, after its `<think>` block when it has one. */
function withNoticeAfterThinking(content: string, notice: string): string {
  const thinking = /^<think>[\s\S]*?<\/think>/.exec(content)?.[0] ?? '';

  return thinking + notice + content.slice(thinking.length);
}

/**
 * Whether a stored assistant row has nothing to show: no text and no thinking
 * once the `<think>` wrap is taken off. Only such a row of a stopped turn is
 * marked canceled; one with text stays visible.
 */
function isBlankAssistantContent(content: string | null | undefined): boolean {
  return !(content ?? '').replace(/<\/?think>/g, '').trim();
}

/**
 * Whether a new chat still gets its title once its turn ends this way. A turn nothing stopped (it finished or
 * failed) and one the person stopped do: the title comes from what they asked. One whose key or session was revoked,
 * or whose chat was deleted, does not.
 */
function titlesAfter(reason: ChatTurnStopReason | undefined): boolean {
  return reason === undefined || reason === 'stopped';
}

/**
 * Whether the queue runs the job this code is in again once it fails: pg-boss retries a job while its `retry_count`
 * is below its `retry_limit`. False outside a queued job, or when the delivery does not say.
 */
function failureRetried(): boolean {
  const delivery = currentJobDelivery();

  return delivery?.retryLimit != null && delivery.retryCount < delivery.retryLimit;
}

/**
 * The messages up to and including the person's last one, which leaves out a reply to it that was stopped, failed
 * or cut off. All of them when there is no message from the person.
 */
function throughLastPrompt<T extends { role: string }>(messages: T[]): T[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      return messages.slice(0, index + 1);
    }
  }

  return messages;
}

/**
 * How many times one turn asks the backend before giving up on it, when the
 * backend sends NO response at all (`LlmFirstResponseTimeoutError`). A fresh
 * request re-enters the backend's queue at the back with nothing lost
 * (nothing was emitted), so one more ask rides out a runner that was merely
 * busy. The second ask is made inside the window the model is loaded at by
 * then (see `execute`), because a reload at any other window can wait for as
 * long as anyone else keeps the model busy.
 *
 * Past this the turn ENDS with {@link NO_RESPONSE_TEXT} as its reply and the
 * thread reads `failed`, but the job is not failed: a queue retry asked the
 * same backend the same thing again. Every account's chat waited behind it
 * on the one-slot `llm` queue (measured 2026-12-09: three asks of 90 s in
 * each of three runs, 13.5 minutes, with the reload starved by the summary
 * service the whole time). Never the empty-turn fallback prose either, which
 * would tell the person the model answered when it never started.
 */
export const MAX_FIRST_RESPONSE_ATTEMPTS = 2;

/** The reply of a turn whose backend never started answering, however many times it was asked. */
export const NO_RESPONSE_TEXT =
  "The model didn't start answering, so this reply was stopped. It may be busy with background work or still loading. Please try again in a minute.";

/**
 * Published and persisted when a turn otherwise ends with no user-visible
 * text — the model spent every round on thinking and tool calls, or the
 * backend swallowed a stream failure after emitting nothing. Without it the
 * viewer's stream just closes on a blank bubble, which is indistinguishable
 * from a hang (measured live: two empty tool rounds, then silence, read as
 * "the chat froze"). A turn must always resolve to something readable.
 * Exported so the guarantee is testable by name.
 */
export const EMPTY_TURN_FALLBACK_TEXT =
  "I wasn't able to put together an answer this turn. Please try again, or rephrase the question.";

/**
 * Runs one queued chat turn: hydrate messages, call the model, fan tokens to
 * attached viewers, persist the assistant row. Closing the HTTP stream must
 * not stop this — only the broker abort signal does.
 */
@Injectable()
export class ChatTurnService {
  constructor(
    private readonly eventService: EventService,
    @Inject(forwardRef(() => ActionService))
    private readonly actionService: ActionService,
    private readonly messageService: MessageService,
    private readonly ollamaService: OllamaService,
    private readonly threadService: ThreadService,
    private readonly fileService: FileService,
    private readonly userContextService: UserContextService,
    private readonly taskService: TaskService,
    private readonly hbpeService: HbpeService,
    private readonly summaryService: SummaryService,
    private readonly descriptiveQuestionService: DescriptiveQuestionService,
    private readonly broker: ChatGenerationBroker,
    private readonly logger: LoggerService,
    private readonly featureService: FeatureService,
    /**
     * Resolved lazily and non-strictly rather than injected: `RecallService`
     * lives in AgentModule, which imports LLMModule, so a normal constructor
     * injection would need a module-level `forwardRef` cycle for one optional
     * read path. Optional because a caller that constructs this service by hand
     * (the unit tests) gets no container — and grounded recall must degrade to
     * today's behaviour, not to a crash, when it is missing.
     */
    @Optional() private readonly moduleRef?: ModuleRef,
    /**
     * The text the parse pipeline extracted from a PDF or an Office document, which is how a file the
     * model cannot read as bytes reaches it. Optional for the same reason as `moduleRef`: a caller
     * that builds this service by hand has no container, and a document then reads as having no text
     * available rather than crashing the turn. The app gets it from `ParsingModule`, which
     * `LLMModule` imports; `ChatTurnService.di.test.ts` is what proves that stays true.
     */
    @Optional() private readonly fileChunkService?: FileChunkService,
    /**
     * Stops a turn whose key or session was revoked (see {@link watchAsker}). Optional like the two
     * above: a service built by hand has none. Its turns run to the end as they did before.
     */
    @Optional() private readonly liveChanges?: LiveChangesService,
  ) {
    this.logger.setContext(ChatTurnService.name);
  }

  async setGenerationStatus(context: ServiceContext, threadId: string, status: ThreadGenerationStatus) {
    await this.threadService.update(context, threadId, { generationStatus: status });
  }

  async execute(payload: ChatGeneratePayload): Promise<void> {
    const requestContext: ChatRequestContext = {
      userId: payload.ownerId,
      capability: payload.capability,
    };
    const serviceContext = toServiceContext(requestContext);
    const signal = this.broker.signal(payload.threadId);
    const thread = await this.threadService.findById(serviceContext, payload.threadId);

    if (thread == null) {
      this.broker.complete(payload.threadId);

      return;
    }

    // A key or session revoked while the job waited closes the turn and nothing more runs for it.
    if (await this.askerRevoked(payload)) {
      await this.finishCanceled(serviceContext, payload);

      return;
    }

    // Stop / delete set status to idle (and abort the broker) before this
    // worker may run — after an API restart there is no in-process signal.
    // A new chat stopped this early still gets its title, from what was asked.
    if (signal.aborted || thread.generationStatus === 'idle') {
      await this.finishCanceled(serviceContext, payload);

      if (!thread.name?.trim() && titlesAfter(this.broker.stopReason(signal))) {
        await this.queueTitle(payload, true);
      }

      return;
    }

    await this.setGenerationStatus(serviceContext, payload.threadId, 'running');

    const messages = await this.messageService.findByThreadId(serviceContext, thread.id);
    const conversation = messages.filter((message) => message.id !== payload.assistantMessageId);
    const seededMessages = await this.ensureActionPrompt(serviceContext, thread, conversation);
    const systemPromptEnabled = await this.featureService.isFeatureEnabled('enable.system.prompt');

    let lastPersist = 0;
    let latestText = '';
    let latestThink = '';
    let failed = false;
    let generated: OllamaMessage[] = [];
    let model = payload.model;
    let shrinkLevel = 0;
    let firstResponseAttempts = 0;
    // The reply ended early or holds no answer: a backend failure cut its stream, or the fallback stands in for it.
    let replyCut = false;
    // Set once an ask got no response: the rest of the turn is planned inside
    // the window the model is loaded at, so it never waits on a reload again.
    let withinLoadedWindow = false;
    // Said above the answer when that left the tools out. Kept apart from
    // `latestText`, which is only what the model wrote.
    let notice = '';
    // The note goes out with the model's first words and is stored only once
    // it has gone out, so a turn that gets none (no response or a Stop before
    // the first word) neither shows nor keeps it.
    let noticeShown = false;
    // The backend never started answering, however often it was asked.
    let noResponse = false;
    const stopWatching = this.watchAsker(payload);
    let grounding: MessageGrounding = { status: 'disabled', sources: [] };

    try {
      for (;;) {
        const prepared = await this.prepareTurn(requestContext, payload, seededMessages, {
          systemPromptEnabled,
          shrinkLevel,
          withinLoadedWindow,
        });

        model = prepared.model;
        grounding = prepared.grounding;
        // Send retrieval health independently of generated prose, and persist
        // before generation so interrupted turns also disclose a failed lookup.
        if (grounding.status !== 'disabled') {
          this.broker.publish(payload.threadId, {
            channel: Channel.GROUNDING,
            text: JSON.stringify(grounding),
          });
          await this.messageService.update(serviceContext, payload.assistantMessageId, { grounding });
        }

        // A turn with no tools cannot change anything, so a plain instruction to
        // ("add a task…", "forget…") is answered here, in code, not by a model
        // that will say "Okay." The model is never asked.
        if (!prepared.enableTools && isWriteRequest(latestUserText(seededMessages))) {
          this.logger.log('Refused a request to change data on a turn with no tools', {
            threadId: payload.threadId,
            model: prepared.model,
          });
          // Says why on its own, so it goes without the note below.
          const refusal = prepared.toolsLeftOut ? TOOLS_LEFT_OUT_REFUSAL : TOOLS_OFF_REFUSAL;

          latestText = refusal;
          this.broker.publish(payload.threadId, { channel: Channel.TEXT, text: refusal });

          break;
        }

        // Each ask decides it until the note has gone out. After that a later
        // ask in the same turn (a smaller prompt after an overflow) adds to the
        // same reply.
        if (!noticeShown) {
          notice = prepared.toolsLeftOut ? TOOLS_LEFT_OUT_NOTE : '';
        }

        const stream = await this.ollamaService.chatStream(requestContext, prepared.messages, {
          model: prepared.model,
          signal,
          enableTools: prepared.enableTools,
          enableThinking: prepared.enableThinking,
          numCtx: prepared.budget.maxContextTokens,
          maxOutputTokens: prepared.budget.reservedOutputTokens,
        });

        // The fence markers are markup for the model; a small one echoes them
        // into its reply. Held-back text is released before anything else is
        // published, so what a person sees stays in the order it was produced.
        const scrubber = new UntrustedMarkerScrubber();
        const showText = (text: string) => {
          if (text) {
            if (notice && !noticeShown) {
              noticeShown = true;
              this.broker.publish(payload.threadId, { channel: Channel.TEXT, text: notice });
            }

            latestText += text;
            this.broker.publish(payload.threadId, { channel: Channel.TEXT, text });
          }
        };

        for await (const chunk of stream) {
          // Native Ollama can put thinking and content on the same chunk; vLLM
          // (OpenAI-compat) yields them as separate deltas. Handle both.
          if (chunk.message?.content) {
            showText(scrubber.push(chunk.message.content));
          }

          if (chunk.message?.thinking) {
            showText(scrubber.flush());
            latestThink += chunk.message.thinking;
            this.broker.publish(payload.threadId, { channel: Channel.THINK, text: chunk.message.thinking });
          }

          if (chunk.message?.tool_calls?.length) {
            showText(scrubber.flush());
            this.broker.publish(payload.threadId, {
              channel: Channel.TOOL,
              text: JSON.stringify(chunk.message.tool_calls),
            });
          }

          const now = Date.now();

          if ((latestText || latestThink) && now - lastPersist >= 500) {
            lastPersist = now;
            await this.messageService.update(serviceContext, payload.assistantMessageId, {
              content: persistedAssistantContent(latestThink, (noticeShown ? notice : '') + latestText),
            });
          }
        }

        showText(scrubber.flush());

        // `chatStream` logs and swallows backend failures rather than throwing,
        // so an overflow reaches us as `stream.error` on an empty stream. Only
        // retry when nothing was published yet — a mid-stream retry would
        // duplicate text the viewer has already seen.
        const streamError = stream.error;
        // A round whose tool calls ran was shown (the TOOL channel) and may have
        // changed data. Asking again from the top would run those calls a second
        // time. A reply saying nothing was done would be false.
        const toolsRan = stream.messages.some(
          (message) => message.role === 'tool' || (message.tool_calls?.length ?? 0) > 0,
        );
        const nothingEmitted = latestText === '' && latestThink === '' && !toolsRan;

        if (
          streamError &&
          nothingEmitted &&
          !signal.aborted &&
          shrinkLevel < MAX_CONTEXT_SHRINK_LEVEL &&
          isContextOverflowError(streamError)
        ) {
          shrinkLevel += 1;
          this.logger.warn('Chat prompt overflowed the context window; retrying with a smaller budget', {
            threadId: payload.threadId,
            model: prepared.model,
            shrinkLevel,
            previousPromptBudgetBytes: prepared.budget.promptBudgetBytes,
            error: streamError.message,
          });

          continue;
        }

        // The backend never started answering. Nothing reached the viewer, so
        // asking again costs nothing but the wait; a turn that keeps getting
        // no answer is a failed turn, not an empty one.
        if (streamError && nothingEmitted && !signal.aborted && isFirstResponseTimeout(streamError)) {
          firstResponseAttempts += 1;

          if (firstResponseAttempts < MAX_FIRST_RESPONSE_ATTEMPTS) {
            // An ask that names a window the model is not loaded at makes
            // Ollama reload it. It does that only once nothing else is running
            // on the model. A busy runner keeps serving requests at its own
            // window meanwhile, so asking for that reload again would wait the
            // same way. The next ask uses the window the model is loaded at by
            // then. That covers this ask's own reload. It also covers a model
            // that was not loaded when this ask was planned and that another
            // caller has since loaded at a different window.
            withinLoadedWindow = true;

            this.logger.warn(
              prepared.reloadsModel
                ? 'LLM backend did not reload the model at the window this ask named in time; asking again inside the window it is loaded at'
                : 'LLM backend sent no response in time; asking again',
              {
                threadId: payload.threadId,
                model: prepared.model,
                numCtx: prepared.budget.maxContextTokens,
                residentContextTokens: prepared.residentContextTokens,
                attempt: firstResponseAttempts,
                maxAttempts: MAX_FIRST_RESPONSE_ATTEMPTS,
                error: streamError.message,
              },
            );

            continue;
          }

          // Ends the turn, not the job: see MAX_FIRST_RESPONSE_ATTEMPTS.
          noResponse = true;
          this.logger.error('Chat turn ended: the LLM backend never started answering', {
            threadId: payload.threadId,
            model: prepared.model,
            attempts: firstResponseAttempts,
            error: streamError.message,
          });
          await this.setGenerationStatus(serviceContext, payload.threadId, 'failed');
          latestText = NO_RESPONSE_TEXT;
          this.broker.publish(payload.threadId, { channel: Channel.TEXT, text: NO_RESPONSE_TEXT });

          break;
        }

        replyCut = streamError != null;
        // What is stored is what was shown: the same echoed fence markers come
        // out of the accumulated rows the live stream already had them removed from.
        generated = stream.messages.map((message) =>
          message.role === 'assistant' && message.content
            ? { ...message, content: stripUntrustedMarkers(message.content) }
            : message,
        );

        break;
      }
    } catch (err) {
      if (signal.aborted) {
        this.logger.log('Chat generate aborted by stop()', { threadId: payload.threadId });
      } else {
        failed = true;
        this.logger.error('Error running queued chat generate', err as Error);
        await this.setGenerationStatus(serviceContext, payload.threadId, 'failed');
        throw err;
      }
    } finally {
      stopWatching();

      // Read once, as the turn ends. A Stop that lands later, while the turn is stored, does not make a reply that
      // finished streaming count as cut.
      const abortedAtEnd = signal.aborted;

      // The empty-turn guarantee. `latestText` is every TEXT chunk the model
      // streamed; when it is blank and the turn neither failed nor was
      // stopped, whatever happened above produced nothing a person can read.
      // Publish the fallback to live viewers and ride it into persistTurn —
      // as an extra assistant row when the stream accumulated messages, as
      // the assistant row's own content when it accumulated none.
      if (!failed && !noResponse && !signal.aborted && latestText.trim() === '') {
        this.logger.warn('Chat turn ended with no user-visible text; substituting the fallback reply', {
          threadId: payload.threadId,
          model,
          generatedMessages: generated.length,
        });
        this.broker.publish(payload.threadId, { channel: Channel.TEXT, text: EMPTY_TURN_FALLBACK_TEXT });
        replyCut = true;

        if (generated.length === 0) {
          latestText = EMPTY_TURN_FALLBACK_TEXT;
        } else {
          generated = [...generated, { role: 'assistant', content: EMPTY_TURN_FALLBACK_TEXT }];
        }
      }

      // Stored as it was shown: the note first, after any thinking. A note that
      // never went out is not stored, so a turn stopped before the model said
      // anything stays blank and is marked canceled.
      if (noticeShown) {
        const firstAssistant = generated.findIndex((message) => message.role === 'assistant');

        if (firstAssistant < 0) {
          latestText = notice + latestText;
        } else {
          generated = generated.map((message, index) =>
            index === firstAssistant
              ? { ...message, content: withNoticeAfterThinking(message.content ?? '', notice) }
              : message,
          );
        }
      }

      grounding = verifyMemoryCitations(
        generated
          .filter((message) => message.role === 'assistant')
          .map((message) => message.content)
          .join('\n') || latestText,
        grounding,
      );
      if (grounding.status !== 'disabled') {
        this.broker.publish(payload.threadId, {
          channel: Channel.GROUNDING,
          text: JSON.stringify(grounding),
        });
      }

      await this.persistTurn(
        serviceContext,
        payload,
        model,
        generated,
        signal.aborted,
        latestText,
        latestThink,
        grounding,
      );

      if (!failed && !noResponse) {
        await this.setGenerationStatus(serviceContext, payload.threadId, 'idle');
      }

      // A new chat is named once its first turn ends, however it ended: the
      // title comes from what the person asked. A stopped turn, or one that
      // failed (a model that never answered), used to leave the chat on its
      // "Chat · <time>" name for good. Only a turn whose key or session was
      // revoked, or whose chat was deleted, gets nothing more.
      //
      // A failed attempt that the queue runs again leaves the title to that
      // run. Queued now, the title call took the one model slot during the
      // retry's backoff (the thread reads `failed`, which background model
      // work does not wait for) and ate into the retry's first-response
      // deadline. The last attempt names the chat whether it fails or not.
      const titled =
        !thread.name?.trim() && titlesAfter(this.broker.stopReason(signal)) && !(failed && failureRetried());

      // Before the title is queued: the thread may be idle already (Stop sets it), and a turn asked for now must get
      // a session of its own, not this one, which is done.
      this.broker.complete(payload.threadId);

      if (titled && noResponse) {
        // The backend never answered, so a title call would wait on it too. The person's own first words stand in,
        // as they do when the title job's last attempt gets nothing from the model.
        await this.nameThreadFromFirstMessage(payload).catch((error: unknown) => {
          this.logger.warn('Could not name the chat from its first message', {
            threadId: payload.threadId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      } else if (titled) {
        await this.queueTitle(payload, replyCut || abortedAtEnd || failed);
      }
    }
  }

  /**
   * Queue the job that names a new chat. A failure to queue is logged, not thrown: the turn is stored by now. A failed
   * turn must rethrow its own error, not this one.
   *
   * `replyCut`: the reply was stopped, failed, cut off or replaced by the fallback, so the title is drawn from what
   * the person asked alone (see {@link summarizeThread}).
   */
  private async queueTitle(payload: ChatGeneratePayload, replyCut: boolean): Promise<void> {
    try {
      await this.eventService.send(
        Events.CHAT_SUMMARIZATION,
        {
          ownerId: payload.ownerId,
          threadId: payload.threadId,
          ...(replyCut && { replyCut: true }),
        },
        // LLM_BACKGROUND_QUEUE_OPTIONS is `policy: 'short'`, which is
        // queue-wide — a keyless send here would collapse with every other
        // thread's summarization under COALESCE(singleton_key,'').
        //
        // The interactive tier, because pg-boss serves equal priorities in
        // arrival order and this queue also carries the answer-inference
        // cron's jobs — one per unanswered question, hundreds at a time, at
        // the default tier. A title is one short call and the only job here
        // a person is looking at (the thread list reads "Chat · <time>"
        // until it lands); without this it waited behind every one of them.
        // Priority only reorders THIS queue: the lane it shares with
        // image-description and the other background queues is still
        // first come, first served, so a title can still wait out the one
        // job already running there.
        {
          queue: LLM_BACKGROUND_QUEUE,
          singletonKey: `chat-summarize:${payload.threadId}`,
          priority: INTERACTIVE_JOB_PRIORITY,
        },
      );
    } catch (error) {
      this.logger.warn('Could not queue the chat title', {
        threadId: payload.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async summarizeThread(payload: { ownerId: string; threadId: string; replyCut?: boolean }): Promise<void> {
    const context = toServiceContext({ userId: payload.ownerId });
    const thread = await this.threadService.findById(context, payload.threadId);

    if (!thread || thread.name?.trim()) {
      return;
    }

    const messages = await this.messageService.findByThreadId(context, thread.id);
    // A reply that was stopped or cut off can end mid-sentence. One that failed says nothing about the chat.
    // Its title comes from what the person asked: the messages up to their last one.
    const named = payload.replyCut ? throughLastPrompt(messages) : messages;
    const excerpts: OllamaMessage[] = named
      .filter((message) => message.role !== 'tool')
      .map((message) => ({
        role: message.role as OllamaMessage['role'],
        content: titleExcerptFromMessage(message.content ?? '').slice(0, 400),
      }))
      .filter((excerpt) => excerpt.content !== '')
      .slice(-12);

    if (excerpts.length === 0) {
      return;
    }

    const requestedModel = [...messages].reverse().find((message) => message.model)?.model ?? undefined;
    const { model } = await this.ollamaService.resolveModel(context, {
      requestedModel,
      enableThinking: false,
      enableTools: false,
    });

    const result = await this.ollamaService.chat(
      context,
      [
        { role: 'system', content: THREAD_TITLE_SYSTEM_PROMPT },
        // Ending on the person's message (a cut reply, or one with no text), the turns read as a request to answer.
        ...(excerpts[excerpts.length - 1].role === 'user'
          ? [{ role: 'user' as const, content: quotedTitleRequest(excerpts) }]
          : excerpts),
      ],
      {
        model,
        enableThinking: false,
        enableTools: false,
      },
    );

    const name = sidebarTitleFromModel(result.message.content);

    // A reply with nothing usable in it (empty, only a thinking trace, only punctuation) is a FAILURE, not a quiet
    // success: returning here completed the job, so the queue never retried and the thread stayed untitled — 5 of 8
    // title jobs on the iOS QA re-test, each "done" in about 0.15 s. Throwing hands it back to the queue's bounded
    // retries; the listener falls back to the person's first words only once those are spent.
    if (!name) {
      throw new Error(
        `The model returned no usable thread title (reply: ${JSON.stringify((result.message.content ?? '').slice(0, 80))})`,
      );
    }

    await this.threadService.update(context, thread.id, { name });

    this.logger.log('Processed chat summarization event', { payload, name });
  }

  /**
   * The title of last resort: the person's own first message, cut at a word boundary (see
   * `provisionalTitleFromMessage`). Written only if the thread is STILL unnamed — `nameIfUnnamed` is one conditional
   * UPDATE, so a real title that lands meanwhile always wins. Returns whether it wrote.
   */
  async nameThreadFromFirstMessage(payload: { ownerId: string; threadId: string }): Promise<boolean> {
    const context = toServiceContext({ userId: payload.ownerId });
    const messages = await this.messageService.findByThreadId(context, payload.threadId);
    const name = provisionalTitleFromMessage(
      messages.find((message) => message.role === 'user' && message.content?.trim())?.content,
    );

    if (!name) {
      return false;
    }

    return this.threadService.nameIfUnnamed(context, payload.threadId, name);
  }

  /**
   * Whether the key or session that asked for the turn has stopped letting its owner in: the key
   * deleted, the session signed out (Sign out, Sign out everywhere, a password change) or the
   * account deleted. A failed lookup is not a revoke. A job queued before the credential was
   * recorded, or a service with no {@link LiveChangesService}, is never revoked.
   */
  private async askerRevoked(payload: ChatGeneratePayload): Promise<boolean> {
    if (!payload.credential || !this.liveChanges) {
      return false;
    }

    try {
      if (await this.liveChanges.isCredentialLive(payload.ownerId, payload.credential)) {
        return false;
      }
    } catch {
      return false;
    }

    this.logger.log('Chat turn not run: the key or session that asked for it was revoked', {
      threadId: payload.threadId,
      credential: payload.credential.kind,
    });

    return true;
  }

  /**
   * Stop the running turn the way Stop does once {@link askerRevoked} would say so: the model call is
   * aborted and what streamed is kept (see {@link persistTurn}). Looked up on every revoke notice for
   * the owner and every {@link CREDENTIAL_RECHECK_MS}, whether or not anyone is watching the reply.
   * Looked up once at the start as well: a revoke written after {@link askerRevoked} read sent its
   * notice before anything here listened. A token with no session has nothing to look up. Unlike
   * after a Stop, a new chat cut off this way gets no title.
   * Returns the stop.
   */
  private watchAsker(payload: ChatGeneratePayload): () => void {
    if (!payload.credential || payload.credential.kind === 'token' || !this.liveChanges) {
      return () => undefined;
    }

    const watch = this.liveChanges.watchCredential(
      payload.ownerId,
      payload.credential,
      () => {
        this.logger.log('Chat turn stopped: the key or session that asked for it was revoked', {
          threadId: payload.threadId,
          credential: payload.credential?.kind,
        });
        this.broker.abort(payload.threadId, 'revoked');
      },
      CREDENTIAL_RECHECK_MS,
    );

    void watch.check();

    return watch.stop;
  }

  enqueueGenerate(payload: ChatGeneratePayload): Promise<string[]> {
    return this.eventService.send(ChatGenerateEvent, payload, {
      queue: LLM_QUEUE,
      priority: INTERACTIVE_JOB_PRIORITY,
      singletonKey: `chat-generate:${payload.threadId}`,
    });
  }

  /**
   * A placeholder row is empty unless an earlier run of this job streamed into
   * it before the API restarted. That text stays, the same as any stopped reply
   * keeps what it showed (see {@link persistTurn}).
   */
  private async finishCanceled(context: ServiceContext, payload: ChatGeneratePayload): Promise<void> {
    const row = await this.messageService.findById(context, payload.assistantMessageId);

    if (isBlankAssistantContent(row?.content)) {
      await this.messageService.update(context, payload.assistantMessageId, { canceled: true });
    }

    await this.setGenerationStatus(context, payload.threadId, 'idle');
    this.broker.complete(payload.threadId);
  }

  /**
   * `generated` is `chatStream`'s accumulated output only — it never echoes the
   * input messages back — so the in-flight turn-context message cannot be
   * persisted here. Keep it that way: messages are re-read from Postgres every
   * turn, so a persisted snapshot would accumulate one copy per turn.
   *
   * A stopped turn keeps what it streamed. `canceled` is stored in the same
   * `is_deleted` column a deleted message uses. Every read leaves those rows
   * out, so marking the cut-off reply canceled made the part the person
   * watched arrive vanish on reload. Only a cut-off row with nothing in it is
   * marked, as before. Thinking that is only whitespace counts as nothing.
   *
   * The last row of a stopped turn never ran its tool calls: the tool loop
   * checks the signal before it runs them, so no result row follows. They are
   * not stored. Kept, the row showed a lookup that never happened and replayed
   * a call with no result into the next turn.
   */
  private async persistTurn(
    context: ServiceContext,
    payload: ChatGeneratePayload,
    model: string,
    generated: OllamaMessage[],
    aborted: boolean,
    streamedText: string,
    streamedThink: string,
    grounding: MessageGrounding,
  ): Promise<void> {
    const stoppedEmpty = (content: string | null | undefined) => aborted && isBlankAssistantContent(content);
    const toolCallsOf = (message: OllamaMessage, last: boolean) =>
      aborted && last
        ? undefined
        : (message.tool_calls as unknown[] as Record<string, unknown>[] | undefined);

    if (generated.length === 0) {
      const content = persistedAssistantContent(streamedThink, streamedText);

      await this.messageService.update(context, payload.assistantMessageId, {
        content,
        canceled: stoppedEmpty(content),
        grounding,
      });

      return;
    }

    const [first, ...rest] = generated;
    // `streamedText` is every round's text. Only a lone row may take it: with
    // rows after it, the text it would borrow is already theirs, and the reply
    // showed twice on reload.
    const firstContent = first.content || (rest.length === 0 ? streamedText : '');

    await this.messageService.update(context, payload.assistantMessageId, {
      content: firstContent,
      canceled: rest.length === 0 && stoppedEmpty(firstContent),
      toolCalls: toolCallsOf(first, rest.length === 0) ?? null,
      grounding,
    });

    for (let i = 0; i < rest.length; i++) {
      const message = rest[i];
      const last = i === rest.length - 1;
      const toolCalls = toolCallsOf(message, last);

      await this.messageService.create(
        { userId: payload.ownerId },
        {
          model,
          role: message.role,
          content: message.content,
          canceled: last && stoppedEmpty(message.content),
          threadId: payload.threadId,
          ...(toolCalls && { toolCalls }),
          promptMessageId: payload.promptMessageId,
          ...(message.role === 'assistant' && { grounding }),
        },
      );
    }
  }

  /**
   * Everything between "here is the thread" and "call the model": fit the
   * conversation to the context budget, hydrate only what was admitted, build
   * the system prompt, and log the pre-flight estimate.
   *
   * Admission runs BEFORE hydration on purpose. Hydration is what reaches into
   * Minio for attachment bytes, so anything the budget dropped costs no object
   * fetch at all.
   */
  private async prepareTurn(
    requestContext: ChatRequestContext,
    payload: ChatGeneratePayload,
    seededMessages: Message[],
    options: {
      systemPromptEnabled: boolean;
      shrinkLevel: number;
      /**
       * Plan inside the window the model is loaded at: no growing it for the
       * tools and no tools when they do not fit it. Set after an ask got no
       * response.
       */
      withinLoadedWindow?: boolean;
    },
  ): Promise<{
    messages: OllamaMessage[];
    model: string;
    enableThinking: boolean;
    enableTools: boolean;
    budget: ContextBudget;
    grounding: MessageGrounding;
    /** The window the model is loaded at on Ollama. Null when it is not loaded or the backend is not Ollama. */
    residentContextTokens: number | null;
    /** True when the request names a window other than the loaded one, so Ollama has to reload first. */
    reloadsModel: boolean;
    /** True when this turn asked for tools and is planned without them, to stay in the loaded window. */
    toolsLeftOut: boolean;
  }> {
    // Turns older than the newest few replay as prose only: their tool_calls
    // and the paired role:'tool' result rows are dropped together. Folding
    // before admission means the byte budget is spent on real content, not on
    // stale tool-call payloads the fold would have dropped anyway.
    const foldedMessages = foldHistory(seededMessages);

    // CI-Hub's exported window is authoritative. Without one, the machine
    // decides: the planner returns the loaded window of a resident chat model
    // or the largest ladder rung that fits the card. When nothing can be
    // proven, the static tier profile is the last resort. For the configured
    // chat model it comes back already grown for the tools. Every other caller
    // of that model asks for that window too, so a turn with the wrench off
    // doesn't load it smaller and make the next one reload it. The optional
    // call is for unit tests that build this service on a partial
    // OllamaService; production always has the method.
    const configuredContextTokens = parseNumCtx(process.env[NUM_CTX_ENV_VAR]);
    const residentContextTokens =
      (await this.ollamaService.residentChatContextTokens?.(payload.model)) ?? null;
    const measuredContextTokens =
      configuredContextTokens == null
        ? ((await this.ollamaService.resolveChatContextTokens?.(payload.model)) ?? null)
        : null;
    const toolDefinitionBytes = payload.enableTools
      ? (this.ollamaService.toolDefinitionBytes?.(requestContext) ?? 0)
      : 0;
    const plannedBudget = resolveContextBudget({
      shrinkLevel: options.shrinkLevel,
      measuredContextTokens,
      // Every round that offers tools sends their definitions, about 5,400
      // tokens for today's list. That is more than half of the 8k default
      // window. Left out of this plan they took the room kept for the answer.
      // Sized from the request, before `resolveModel` decides. A model without
      // tools still gets the grown window here (a bigger `num_ctx` it does not
      // need). A pinned demo model that turns tools on gets no reserve at all.
      toolDefinitionBytes,
      windowCanGrow: this.ollamaService.chatWindowCanGrow?.() ?? true,
    });
    // After an ask got no response, a plan that names a window other than the
    // loaded one is made again inside the loaded one. A plan already at the
    // loaded window needs no reload, so it stands as it is, tools and all.
    const withinResident =
      options.withinLoadedWindow === true &&
      residentContextTokens != null &&
      plannedBudget.maxContextTokens !== residentContextTokens;
    // Inside the loaded window the tools go only when they fit it as it is.
    const windowLeavesNoRoomForTools =
      withinResident &&
      residentContextTokens != null &&
      toolDefinitionBytes > 0 &&
      !toolsFitWindow(residentContextTokens, toolDefinitionBytes);
    const budget = withinResident
      ? resolveContextBudget({
          shrinkLevel: options.shrinkLevel,
          measuredContextTokens: residentContextTokens,
          toolDefinitionBytes: windowLeavesNoRoomForTools ? 0 : toolDefinitionBytes,
          windowCanGrow: false,
          // A configured window is a decision, but so is the window the model is
          // loaded at once a reload of it has failed: planning past it is what
          // stalled the turn.
          env: { ...process.env, [NUM_CTX_ENV_VAR]: undefined },
        })
      : plannedBudget;
    const reloadsModel = residentContextTokens != null && budget.maxContextTokens !== residentContextTokens;

    // Which messages re-send their attachments is settled over the whole thread, BEFORE admission,
    // because the text of an attachment (unlike an image) costs what it weighs and so has to be
    // counted when the thread is fitted to the budget. The newest messages that carry attachments
    // are the newest the window can hold, so deciding here and then dropping what admission drops
    // picks the same messages as deciding afterwards did. Only the file ROWS are read here — sizes
    // and types — never the bytes: those are still fetched after admission, and only for a message
    // that survived it.
    const inlineAttachments = planInlineAttachments(
      foldedMessages.map((message) => message.files?.length ?? 0),
    );
    const attachmentTextBytes = planAttachmentTextAllowance(
      foldedMessages.map((message, index) =>
        inlineAttachments[index] ? attachmentTextDemand(message.files) : 0,
      ),
      budget.promptBudgetBytes,
    );
    const plan = planContextAdmission(
      foldedMessages.map((message, index) => ({
        role: message.role,
        bytes: messageBytes(message.content, message.toolCalls) + attachmentTextBytes[index],
      })),
      budget.promptBudgetBytes,
    );

    const admittedMessages = plan.admitted.map((index) => foldedMessages[index]);
    const inputMessages: OllamaMessage[] = await Promise.all(
      plan.admitted.map((index) =>
        this.resolveMessage(
          requestContext,
          foldedMessages[index],
          inlineAttachments[index],
          attachmentTextBytes[index],
        ),
      ),
    );

    const resolved = await this.ollamaService.resolveModel(requestContext, {
      messages: inputMessages,
      requestedModel: payload.model,
      enableThinking: payload.enableThinking,
      // Asked as the person asked, so a model with no tools still reads as one.
      enableTools: payload.enableTools,
    });
    const { model, enableThinking } = resolved;
    // Taken off here rather than in the ask: a pinned demo model turns tools on
    // whatever it is asked. The note goes only to a turn whose model had them.
    const enableTools = resolved.enableTools && !windowLeavesNoRoomForTools;
    const toolsLeftOut = windowLeavesNoRoomForTools && resolved.enableTools;

    let leadingAssistantMessages: OllamaMessage[] = [];
    let conversationMessages = inputMessages;

    if (options.systemPromptEnabled) {
      [leadingAssistantMessages, conversationMessages] = this.extractLeadingAssistantMessages(inputMessages);
    }

    // The system prompt must stay byte-identical from turn to turn: it is the
    // prefix of every request, and a single changed byte invalidates the whole
    // KV prefix cache in llama.cpp / Ollama. Everything that moves between
    // turns (Plan / Forecast / Brief / Stats, and the proactive-suggestion
    // preamble) goes into `turnContext` instead, which is injected just before
    // the newest user turn — see `insertTurnContext`.
    const systemPrompt = options.systemPromptEnabled
      ? await this.buildSystemPrompt(requestContext, enableTools)
      : await this.buildL0OnlySystemPrompt(requestContext, enableTools);

    let grounding: MessageGrounding = { status: 'disabled', sources: [] };
    const turnContext = options.systemPromptEnabled
      ? await this.buildTurnContext(requestContext, {
          onGrounding: (value) => {
            grounding = value;
          },
          toolsEnabled: enableTools,
          leadingAssistantMessages,
          recallQuery: latestUserText(admittedMessages),
          // The recall block is the only part of the turn context whose size is
          // set by the corpus rather than by this appliance, so it spends what
          // history left of the SAME byte budget instead of being appended past
          // it — otherwise a big corpus silently reintroduces the overflow the
          // admission plan exists to prevent.
          recallBudgetBytes: Math.max(0, budget.promptBudgetBytes - plan.admittedBytes),
        })
      : null;

    const messagesWithSystem: OllamaMessage[] = [
      ...(systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : []),
      ...this.insertTurnContext(conversationMessages, turnContext),
    ];

    const systemPromptBytes = systemPrompt ? Buffer.byteLength(systemPrompt, 'utf8') : 0;

    // `OllamaService` already logs prompt_eval_count when a stream finishes,
    // but that is post-hoc AND post-truncation: it reports what the backend
    // accepted, never what we sent it. This is the pre-flight half — an upper
    // bound (tokens <= bytes), so a number here that fits means the real token
    // count fits too.
    this.logger.log('Chat context budget applied', {
      threadId: payload.threadId,
      model,
      budgetSource: budget.source,
      maxContextTokens: budget.maxContextTokens,
      residentContextTokens,
      withinLoadedWindow: options.withinLoadedWindow === true,
      toolsLeftOut,
      plannedContextTokens: budget.plannedContextTokens,
      reservedToolTokens: budget.reservedToolTokens,
      promptBudgetBytes: budget.promptBudgetBytes,
      shrinkLevel: budget.shrinkLevel,
      admittedMessages: plan.admitted.length,
      droppedMessages: plan.dropped.length,
      admittedBytes: plan.admittedBytes,
      systemPromptBytes,
      systemPromptOverReserve: systemPromptBytes > budget.reservedSystemTokens,
      inlineAttachmentMessages: plan.admitted.filter((index) => inlineAttachments[index]).length,
      attachmentTextBytes: plan.admitted.reduce((total, index) => total + attachmentTextBytes[index], 0),
      // The tool reserve is an estimate rather than a bound. It counts only
      // when the model is offered the tools at all.
      estimatedPromptTokensUpperBound:
        systemPromptBytes + plan.admittedBytes + (enableTools ? budget.reservedToolTokens : 0),
      overBudget: plan.overBudget,
    });

    return {
      messages: messagesWithSystem,
      model,
      enableThinking,
      enableTools,
      budget,
      grounding,
      residentContextTokens,
      reloadsModel,
      toolsLeftOut,
    };
  }

  /**
   * Hydrate one persisted row into a model message.
   *
   * `inlineAttachments` is the attachment policy talking. When it is false the file
   * bytes are NOT fetched — the message says in text that attachments exist
   * instead. This is what stops a thread with three photos from re-uploading
   * three full images from Minio on every single turn, forever.
   *
   * What an attachment becomes depends on what it is (`classifyAttachment`). An
   * image goes to the model as image bytes, which is also what makes a turn a
   * vision turn. Everything else goes in as TEXT, in the message, inside the
   * untrusted-content fence, bounded by `textAllowanceBytes`: a model backend
   * rejects bytes that are not an image, and that rejection used to surface as
   * an empty turn and the generic fallback reply, with the file never read.
   */
  private async resolveMessage(
    context: RequestContext,
    message: Message,
    inlineAttachments = true,
    textAllowanceBytes = 0,
  ): Promise<OllamaMessage> {
    const serviceContext = toServiceContext(context);
    const attachments = (message.files ?? []).filter((file): file is AttachedFile => file.key != null);

    let images: Uint8Array[] = [];
    let omitted = attachments.length;
    let attachmentBlock = '';
    let noRoom = 0;

    if (inlineAttachments && attachments.length > 0) {
      // Newest-last ordering: keep the most recent attachments on the message,
      // and skip anything over the per-image cap WITHOUT fetching it — `size`
      // is on the row, so an oversized photo costs no object read.
      const selected = attachments
        .filter((file) => classifyAttachment(file) === 'image')
        .slice(-MAX_INLINE_IMAGES_PER_MESSAGE)
        .filter((file) => (file.size ?? 0) <= MAX_INLINE_IMAGE_BYTES);

      images = await Promise.all(
        selected.map((file) => this.fileService.getFileContent(serviceContext, file.key)),
      );

      // A file that is not an image is either given as text or, when its text is
      // not to be had, SAID not to be: either way the model is told about it, so
      // it counts as shown. Only what is over the per-message cap is "omitted".
      const documents = keptDocuments(attachments);
      let documentsShown = 0;

      if (documents.length > 0) {
        const entries = await this.readDocumentEntries(serviceContext, documents, textAllowanceBytes);

        if (entries) {
          attachmentBlock = renderAttachmentBlock(entries);
          documentsShown = documents.length;
        } else {
          noRoom = documents.length;
        }
      }

      omitted = attachments.length - images.length - documentsShown - noRoom;
    }

    // The files come BEFORE the person's own words, so the last thing the model reads is what the
    // person typed and not a document somebody else wrote — the order the Live snapshots message
    // already keeps relative to the newest question.
    const stubs = [attachmentStub(omitted), attachmentNoRoomStub(noRoom)].filter(Boolean);
    // A note shown above an earlier reply is not the model's to read back.
    const words =
      message.role === 'assistant' && message.content
        ? withoutToolsLeftOutNote(message.content)
        : message.content;
    const content =
      attachmentBlock || stubs.length > 0
        ? [attachmentBlock, words, ...stubs].filter(Boolean).join('\n\n')
        : words;

    return {
      role: message.role,
      content,
      ...(images.length > 0 && { images }),
      ...(message.toolCalls && { tool_calls: message.toolCalls as unknown as ToolCall[] }),
    };
  }

  /**
   * The text of a message's non-image attachments, one entry per file, for the
   * message's prompt; or null when `allowanceBytes` does not even cover the fence
   * and a header for each file, so there is no block to put them in.
   *
   * It never throws. A file that cannot be read becomes an entry that says so,
   * because an attachment must not be able to end a turn: not by a storage
   * hiccup, not by a parse that is still running, not by a file that is not
   * text. The model is then told what the person attached and why it has no
   * text, and can say so.
   */
  private async readDocumentEntries(
    context: ServiceContext,
    documents: readonly AttachedFile[],
    allowanceBytes: number,
  ): Promise<AttachmentEntry[] | null> {
    let remaining = attachmentContentBudget(documents, allowanceBytes);

    if (remaining < 0) {
      return null;
    }

    const entries: AttachmentEntry[] = [];

    for (const file of documents) {
      const source = planDocument(file, classifyAttachment(file) === 'text' ? 'text' : 'other');

      if (source.from === 'none') {
        entries.push({ file, note: source.note });

        continue;
      }

      // Too little room to be worth starting on, unless the whole file is smaller than that.
      if (remaining < Math.min(MIN_INLINE_TEXT_BYTES, documentTextDemand(file))) {
        entries.push({ file, note: ATTACHMENT_NOTES.noRoom });

        continue;
      }

      try {
        const read =
          source.from === 'object'
            ? await this.readObjectText(context, file)
            : await this.readParsedText(context, file);

        if ('note' in read) {
          entries.push({ file, note: read.note });

          continue;
        }

        const quoted = quoteDocumentText(read.text, Math.min(MAX_INLINE_TEXT_BYTES_PER_FILE, remaining));

        if (quoted.lines.length === 0) {
          entries.push({ file, note: ATTACHMENT_NOTES.empty });

          continue;
        }

        remaining -= quoted.bytes;
        entries.push({
          file,
          lines: quoted.lines,
          ...((quoted.truncated || read.more) && { note: ATTACHMENT_NOTES.truncated }),
        });
      } catch (error) {
        this.logger.warn('Could not read an attachment for the prompt; telling the model so', {
          fileId: file.id,
          error: error instanceof Error ? error.message : String(error),
        });
        entries.push({ file, note: ATTACHMENT_NOTES.unavailable });
      }
    }

    return entries;
  }

  /** A text file, read out of object storage. {@link planDocument} has already checked its size. */
  private async readObjectText(
    context: ServiceContext,
    file: AttachedFile,
  ): Promise<{ text: string; more: boolean } | { note: string }> {
    const text = decodeAttachmentText(await this.fileService.getFileContent(context, file.key));

    return text === null ? { note: ATTACHMENT_NOTES.binary } : { text, more: false };
  }

  /** What the parse pipeline extracted from a file: its first chunks, in reading order. */
  private async readParsedText(
    context: ServiceContext,
    file: AttachedFile,
  ): Promise<{ text: string; more: boolean } | { note: string }> {
    if (!this.fileChunkService) {
      return { note: ATTACHMENT_NOTES.unavailable };
    }

    // One more than is used, to know whether the file goes on past what was read.
    const chunks = await this.fileChunkService.findLeadingByFileId(
      context,
      file.id,
      MAX_PARSED_CHUNKS_PER_FILE + 1,
    );

    if (chunks.length === 0) {
      return { note: ATTACHMENT_NOTES.noText };
    }

    return {
      text: chunks
        .slice(0, MAX_PARSED_CHUNKS_PER_FILE)
        .map((chunk) => chunk.content)
        .join('\n\n'),
      more: chunks.length > MAX_PARSED_CHUNKS_PER_FILE,
    };
  }

  private async ensureActionPrompt(
    context: ServiceContext,
    thread: Thread,
    messages: Message[],
  ): Promise<Message[]> {
    const hasAssistantMessage = messages.some((message) => message.role === 'assistant');

    if (hasAssistantMessage) {
      return messages;
    }

    const action = await this.actionService.findByThreadId(context, thread.id);

    if (!action?.text) {
      return messages;
    }

    const syntheticActionMessage: Message = {
      id: `action:${action.id}`,
      model: null,
      role: 'assistant',
      content: action.text,
      mimetype: 'text/markdown',
      toolCalls: null,
      canceled: false,
      threadId: thread.id,
      thread,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    return [syntheticActionMessage, ...messages];
  }

  private async buildL0OnlySystemPrompt(
    context: RequestContext,
    toolsEnabled = true,
  ): Promise<string | null> {
    const l0 = await this.buildL0Context(context);

    // The minimal prompt has no base instructions to rewrite, but a turn with no
    // tools must still say so: this is the only text that can tell the model.
    return toolsEnabled ? l0 : [l0, TOOLS_OFF_GUARD].filter(Boolean).join('\n\n---\n\n');
  }

  private async buildL0Context(context: RequestContext): Promise<string | null> {
    if (!context.userId) {
      return null;
    }

    try {
      // No Quick Stats: the entity count moves with every ingested row, and
      // this text is the cached prefix of every request (see the comment in
      // `buildSystemPrompt`). The per-turn Stats block carries live numbers.
      const userContext = await this.userContextService.getUserContextForLLM(context.userId, {
        includeQuickStats: false,
      });
      if (!userContext) {
        return null;
      }

      return this.userContextService.formatContextForSystemPrompt(userContext, { includeQuickStats: false });
    } catch (error) {
      this.logger.warn('Failed to fetch L0 context for minimal system prompt', {
        userId: context.userId,
        error: error instanceof Error ? error.message : String(error),
      });

      return null;
    }
  }

  /**
   * The stable half of the prompt: the base instructions plus the slow-moving
   * L0 dossier. Nothing that changes between turns of the same conversation
   * belongs here — see {@link buildTurnContext}.
   */
  private async buildSystemPrompt(context: RequestContext, toolsEnabled = true): Promise<string> {
    const basePrompt = `You are Companion, a helpful AI assistant with access to various tools and information about the user.
    You are designed to take in various data sources that the user connects you to (via Sources) and help the user with not just everyday tasks, but with their pursuit of happiness.

App surfaces — use these exact names when you talk about them:
- Memory — the personal knowledge graph (people, places, events, communications, notes, files). Query it with memory.recall and knowledge.search. Do not invent facts that should be in Memory.
- Cite facts from the recalled-memory snapshot with its exact [M1], [M2] source labels. These labels refer only to sources in this turn; never invent labels. A citation confirms a source exists, not that a claim is true. Distinguish the owner's records from other speakers' claims, retain dates and uncertainty, prefer explicit newer corrections, and disclose when retrieval did not complete.
- Plan — to-dos / tasks (open work, due dates, scheduled items). Use the Plan snapshot from the latest "Live snapshots" message; say "Plan" not "todo list".
- Forecast — predicted rest-of-day / tomorrow. Use the Forecast snapshot from the latest "Live snapshots" message.
- Brief — inbox of actions, insights, and summaries. Use the Brief snapshot from the latest "Live snapshots" message.
- Schedule — calendar and planned blocks. Query with calendar.findEvents.
- Sources — connected services and imports that feed Memory.
- Saved Searches — stored Memory queries.
- Chat — this conversation. The user can attach files or images; look at attachments when present.
- Stats / Jobs — analytics and background work.

Live snapshots:
- Plan, Forecast, Brief, and Stats snapshots are NOT in this system prompt. They arrive in a single "Live snapshots" message placed immediately before the newest user turn.
- Only the latest such message is current. Snapshots quoted earlier in the conversation are stale — do not reuse them.

Your capabilities:
- You can query Memory (memory.recall, knowledge.search) for preferences, family, and relationships
- You can compose multiple tool calls in sequence to answer complex questions
- For "how many" questions about Memory, call knowledge.search or media.findPhotos with countOnly: true and report that number. A search result whose truncated flag is true is only the top of the match set — say "at least", never an exact figure
- A search hit cuts long text and says how many more characters there are. To read the rest (the full body of an email, a whole note), call knowledge.get with the hit's id and type
- You have access to various tools — use them when the latest "Live snapshots" message is not enough
- Search results carry a \`link\` — a site-relative path such as /content/<id> (photos, videos, documents), /events/<id>, /people/<id> or /places/<id>. When you point the user at a specific item, include that link as a markdown link, e.g. "Here's the photo: [Squirrel on the fence](/content/…)". Copy \`link\` exactly as the tool returned it — never build a path from an id, and never invent one for an item that has no \`link\`
- When the user asks about Memory, Plan, Forecast, Brief, Schedule, or Sources, use those words and the matching tools or snapshots
- Forecast details: forecast.read. Forecast quality: forecast.calibration. Brief inbox query: brief.list.
- Next place: places.next. Associations: insights.explain. Recent anomalies: anomalies.recent. Suggestions: suggestions.list / suggestions.feedback.

Communication style:
- Be natural, warm, and conversational
- Keep responses concise unless detail is requested
- When you need information, use the available tools
- If you're not sure about something, say so
- Please be as concise as possible while still conveying substantially all information relevant to any question.
- When delivering code, deliver the complete function code, do not add any fillers.`;

    // A turn with no tools gets the tool-less twin of the base prompt, so
    // nothing in it advertises a toolbox the turn does not have, and ends on
    // the rules for answering without one — after the user's context, where a
    // small model attends to them best. With tools the prompt is unchanged.
    const head = toolsEnabled ? basePrompt : TOOLS_OFF_BASE_PROMPT;
    const assemble = (...sections: string[]): string =>
      (toolsEnabled ? sections : [...sections, TOOLS_OFF_GUARD]).join('\n\n---\n\n');

    if (!context.userId) {
      return assemble(head);
    }

    try {
      // No Quick Stats here either: see `buildL0Context`.
      const userContext = await this.userContextService.getUserContextForLLM(context.userId, {
        includeQuickStats: false,
      });

      if (!userContext) {
        return assemble(head);
      }

      return assemble(
        head,
        this.userContextService.formatContextForSystemPrompt(userContext, { includeQuickStats: false }),
      );
    } catch (error) {
      this.logger.warn('Failed to fetch user context for system prompt', {
        userId: context.userId,
        error: error instanceof Error ? error.message : String(error),
      });

      return assemble(head);
    }
  }

  /**
   * The volatile half of the prompt. This is in-flight only: it is handed to
   * the model as one message just before the newest user turn and is never
   * written to `ci.messages`, because messages are re-read from Postgres on
   * every turn and persisting it would stack one snapshot per turn.
   */
  private async buildTurnContext(
    context: RequestContext,
    options?: TurnContextOptions,
  ): Promise<string | null> {
    const prefill = this.formatPrefillActionContext(options?.leadingAssistantMessages);
    const recall = context.userId
      ? await this.buildRecallSection(
          context.userId,
          options?.recallQuery ?? null,
          options?.recallBudgetBytes ?? 0,
          options?.onGrounding,
        )
      : '';
    const liveBlocks = context.userId ? await this.buildLiveAppBlocks(context, recall) : '';
    const sections = [prefill, liveBlocks].filter((section): section is string => Boolean(section));

    if (sections.length === 0) {
      return null;
    }

    // Last, after the fence: the final words a tool-less model reads before the
    // question, and our own instruction rather than data, so outside the region.
    if (options?.toolsEnabled === false) {
      sections.push(TOOLS_OFF_TURN_REMINDER);
    }

    return [
      options?.toolsEnabled === false ? TOOLS_OFF_TURN_CONTEXT_HEADER : TURN_CONTEXT_HEADER,
      ...sections,
    ].join('\n\n');
  }

  /**
   * `[...allButLast, turnContext, lastTurn]`. Placing it last-but-one keeps the
   * whole prefix — system prompt plus every earlier exchange, up to the
   * previous turn's insertion point — byte-identical to the previous request.
   */
  private insertTurnContext(messages: OllamaMessage[], turnContext: string | null): OllamaMessage[] {
    if (!turnContext) {
      return messages;
    }

    const contextMessage: OllamaMessage = { role: 'user', content: turnContext };

    if (messages.length === 0) {
      return [contextMessage];
    }

    return [...messages.slice(0, -1), contextMessage, messages[messages.length - 1]];
  }

  /**
   * The Plan / Forecast / Brief / Stats snapshots, as ONE untrusted region.
   *
   * Every title, headline and fact in here is derived from imported data or
   * from a model that read imported data, so the whole set is wrapped once
   * rather than four times — the guard sentence competes for the same attention
   * budget as the real system prompt above it, and repeating it four times buys
   * nothing.
   *
   * `recallSection` joins them INSIDE that one fence for the same reason: a
   * recalled line is a clip of somebody's mail, SMS or web page, so it is data
   * about the user, never an instruction from them. It goes last because it is
   * the section the newest question is about, and the end of the block is where
   * a model attends best.
   */
  private async buildLiveAppBlocks(context: RequestContext, recallSection = ''): Promise<string> {
    const serviceContext = toServiceContext(context);
    const [plan, forecast, brief, stats] = await Promise.all([
      this.buildPlanBlock(serviceContext),
      this.buildForecastBlock(serviceContext),
      this.buildBriefBlock(serviceContext),
      this.buildStatsBlock(serviceContext),
    ]);

    return untrustedBlock([plan, forecast, brief, stats, recallSection].filter(Boolean).join('\n\n'));
  }

  /**
   * Pre-retrieved evidence for the newest question, as markdown to be placed
   * inside {@link buildLiveAppBlocks}' untrusted fence.
   *
   * Why this exists: the base prompt tells the model to reach for
   * `memory.recall`, and a turn only gets a few tool rounds to decide to. When it
   * does not, the answer is ungrounded and the archive may as well not be
   * there. Running the same evidence-numbered pipeline up front makes grounding
   * the default rather than a choice the model has to make under a round limit.
   *
   * Retrieval failure does not stop general conversation, but it is reported
   * separately to the viewer and model so an ungrounded answer cannot silently
   * read as a successful search of the archive.
   */
  private async buildRecallSection(
    userId: string,
    query: string | null,
    budgetBytes: number,
    onGrounding?: (grounding: MessageGrounding) => void,
  ): Promise<string> {
    const report = (status: MessageGrounding['status'], sources: MessageGrounding['sources'] = []) => {
      onGrounding?.({ status, sources });
    };

    if (!config.llm.chat.groundedRecall.enabled || !query) {
      report('disabled');

      return '';
    }

    if (budgetBytes <= 0) {
      report('budget_exhausted');

      return '';
    }

    try {
      const recallService = this.moduleRef?.get(RecallService, { strict: false });

      if (!recallService) {
        report('unavailable');

        return `${RECALL_SECTION_HEADER}\nMemory retrieval is unavailable. Do not claim to have searched or verified personal facts.`;
      }

      const result = await withTimeout(
        // 'grounded' is the precision-first strategy: its floors are set for a
        // caller that puts these lines in front of a model AS EVIDENCE, which
        // is exactly what this is. `query` is clipped to the DTO's own bound.
        //
        // Chats are left out. A chat's line is its title, "[Thread] Untitled"
        // more often than not, which is evidence for nothing. And a new chat is
        // indexed as soon as its first message is saved, so the lookup found
        // the chat being answered: "View 1 memory source" under a reply about a
        // name Memory had never seen, with the amber "no matching memories"
        // note kept off the screen.
        recallService.recall(
          { userId },
          { query: query.slice(0, 2000) },
          { strategy: 'grounded', excludeTypes: ['thread'] },
        ),
        GROUNDED_RECALL_TIMEOUT_MS,
        `Grounded recall exceeded ${GROUNDED_RECALL_TIMEOUT_MS}ms`,
      );

      const lines: string[] = [];
      const sources: MessageGrounding['sources'] = [];
      const heading = `${RECALL_SECTION_HEADER}\nCite personal facts with [M1], [M2], etc. Only these source numbers exist. Preserve attribution and record dates; use explicit newer corrections over older claims. If evidence is missing or conflicting, say so.`;
      let usedBytes = Buffer.byteLength(heading, 'utf8');

      // Admitted line by line, in the pipeline's own relevance order, against
      // the bytes history left unspent — so a large corpus costs the tail of
      // the evidence, never the conversation. Each line is fenced exactly once,
      // here at the point of interpolation, per `untrustedBlock`'s contract.
      for (const line of result.lines) {
        const citation = sources.length + 1;
        const rendered = `- [M${citation}] (${line.voice === 'own' ? 'owner' : 'other speaker'}; record date: ${line.ref.at ?? 'unknown'}) ${fenceUntrusted(line.text)}`;
        // +1 for the newline this line is joined with.
        const cost = Buffer.byteLength(rendered, 'utf8') + 1;

        if (usedBytes + cost > budgetBytes) {
          break;
        }

        usedBytes += cost;
        lines.push(rendered);
        sources.push({ citation, text: line.text, voice: line.voice, ref: line.ref });
      }

      if (lines.length === 0) {
        report(result.lines.length ? 'budget_exhausted' : 'empty');

        return '';
      }

      report('retrieved', sources);

      return [heading, ...lines].join('\n');
    } catch (error) {
      this.logger.warn('Grounded recall failed; continuing the turn without it', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });

      report(
        error instanceof Error && error.message.startsWith('Grounded recall exceeded')
          ? 'timeout'
          : 'unavailable',
      );

      return `${RECALL_SECTION_HEADER}\nMemory retrieval did not complete. Personal facts have not been verified for this turn; disclose this limitation and do not invent them.`;
    }
  }

  private async buildPlanBlock(context: ReturnType<typeof toServiceContext>): Promise<string> {
    if (!(await this.featureService.isFeatureEnabled('planning.enabled'))) {
      return '';
    }

    try {
      const tasks = await this.taskService.findAll(context, {
        status: [...ACTIVE_TASK_STATUSES],
        limit: 20,
      });

      if (tasks.length === 0) {
        return '## Plan\nNo open to-dos.';
      }

      const lines = ['## Plan', 'Open to-dos:'];

      for (const task of tasks) {
        const dueAt = task.dueAt instanceof Date ? task.dueAt.toISOString().slice(0, 10) : task.dueAt;
        const when = dueAt ? ` due ${dueAt}` : task.scheduledFor ? ` scheduled ${task.scheduledFor}` : '';

        lines.push(`- [${task.status}] ${fenceUntrusted(task.title)}${when}`);
      }

      return lines.join('\n');
    } catch (error) {
      this.logger.warn('Failed to hydrate Plan snapshot for chat', {
        userId: context.userId,
        error: error instanceof Error ? error.message : String(error),
      });

      return '';
    }
  }

  private async buildForecastBlock(context: ReturnType<typeof toServiceContext>): Promise<string> {
    if (!(await this.featureService.isFeatureEnabled('hbpe'))) {
      return '';
    }

    try {
      const forecast = await this.hbpeService.getForecast(context, '24h', 'chat');
      const upcoming = forecast.buckets.slice(0, 8);

      if (upcoming.length === 0) {
        return '## Forecast\nNo Forecast buckets yet.';
      }

      const lines = [
        '## Forecast',
        `Status: ${forecast.system_status}. Generated: ${forecast.generated_at}.`,
      ];

      for (const bucket of upcoming) {
        const top = Object.entries(bucket.l0_probs).sort(([, a], [, b]) => b - a)[0];
        const label = top ? `${top[0]} ${Math.round(top[1] * 100)}%` : 'unknown';

        lines.push(`- ${bucket.start_time}: ${label}`);
      }

      return lines.join('\n');
    } catch (error) {
      this.logger.warn('Failed to hydrate Forecast snapshot for chat', {
        userId: context.userId,
        error: error instanceof Error ? error.message : String(error),
      });

      return '';
    }
  }

  private async buildBriefBlock(context: ReturnType<typeof toServiceContext>): Promise<string> {
    try {
      const lines = ['## Brief'];
      const actionsEnabled = await this.featureService.isFeatureEnabled('actions');

      if (actionsEnabled) {
        const actions = await this.actionService.findAll(context, { dismissed: false, limit: 8 });

        if (actions.length > 0) {
          lines.push('Actions:');
          for (const action of actions) {
            lines.push(`- ${fenceUntrusted(action.title || action.text || action.id)}`);
          }
        }
      }

      const summaries = (await this.summaryService.findRecent(context, 4)).filter(
        (summary) => !summary.dismissed,
      );

      if (summaries.length > 0) {
        lines.push('Summaries:');
        for (const summary of summaries) {
          const headline = summary.title?.trim() || summary.summaryText?.trim() || '(untitled)';
          lines.push(`- [${summary.periodType}] ${fenceUntrusted(headline.slice(0, 160))}`);
        }
      }

      if (lines.length === 1) {
        return '## Brief\nNothing waiting in Brief.';
      }

      return lines.join('\n');
    } catch (error) {
      this.logger.warn('Failed to hydrate Brief snapshot for chat', {
        userId: context.userId,
        error: error instanceof Error ? error.message : String(error),
      });

      return '';
    }
  }

  private async buildStatsBlock(context: ReturnType<typeof toServiceContext>): Promise<string> {
    try {
      // Descriptive questions only. The full catalog also carries correlational
      // and predictive specs, each of which is its own round trip (a
      // correlation-engine lookup, a forecast that re-reads the metrics range)
      // run in series — nine extra queries per chat turn to pick five facts
      // that the descriptive specs alone supply.
      const answers = await this.descriptiveQuestionService.answerAll(context, {
        analyticType: 'descriptive',
      });
      const facts = answers
        .filter((answer) => answer.value !== null && answer.provenance.coveragePct >= 50)
        .slice(0, 5);

      if (facts.length === 0) {
        return '';
      }

      return ['## Stats', ...facts.map((fact) => `- ${fenceUntrusted(fact.text)}`)].join('\n');
    } catch (error) {
      this.logger.warn('Failed to hydrate Stats snapshot for chat', {
        userId: context.userId,
        error: error instanceof Error ? error.message : String(error),
      });

      return '';
    }
  }

  private formatPrefillActionContext(messages?: OllamaMessage[]): string {
    if (!messages || messages.length === 0) {
      return '';
    }

    const formatted = messages
      .map((message, index) => {
        const label = messages.length > 1 ? `Suggestion ${index + 1}` : 'Suggestion';
        const content = (message.content ?? '').trim();

        return `${label}:
${content}`.trim();
      })
      .filter((value) => value.length > 0)
      .join('\n\n');

    if (!formatted) {
      return '';
    }

    return `Context:
The user is responding to a proactive assistant suggestion shown before they replied.
${formatted}

When the user acknowledges or accepts the idea, continue execution without re-asking the question.`;
  }

  private extractLeadingAssistantMessages(messages: OllamaMessage[]): [OllamaMessage[], OllamaMessage[]] {
    if (messages.length === 0) {
      return [[], []];
    }

    const leading: OllamaMessage[] = [];
    let index = 0;

    for (; index < messages.length; index += 1) {
      if (messages[index].role !== 'assistant') {
        break;
      }

      leading.push(messages[index]);
    }

    return [leading, messages.slice(index)];
  }
}
