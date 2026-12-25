import {
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  type RefObject,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { LocalLlmGenerationError } from '@ci/common';
import { Button, cn } from '@ci/shadcn';
import * as smd from 'streaming-markdown';
import { type Parser as StreamingParser } from 'streaming-markdown';
import { v7 as uuid7 } from 'uuid';

import { isPrimaryPointerTouch } from '@/hooks/useDeviceBreakpoint';

import { AssistantMessage } from './blocks/AssistantMessage';
import { ThinkBlock } from './blocks/ThinkBlock';
import { ToolBlock } from './blocks/ToolBlock';
import { UserMessage } from './blocks/UserMessage';
import { ChatInput, type FormData } from './ChatInput';
import { ChatLoader } from './ChatLoader';
import { ChatMessage } from './ChatMessage';
import { ConversationExport } from './ConversationExport';
import type { ExportMessage } from './conversationExportFormat';
import { CrisisHelp } from './CrisisHelp';
import { GroundingSources, parseGrounding } from './GroundingSources';
import { mentionsSelfHarm } from './selfHarmPhrases';
import { streamingMarkdownRenderer, writeStreamingMarkdown } from './streamingRenderer';
import { useConditionalAutoscroll } from './useConditionalAutoscroll';
import { Channel, type Decoded, createStreamProcessor } from './utils';

type ChatInputProps = ComponentProps<typeof ChatInput>;

interface Message {
  role: string;
  content: string;
  createdAt?: string;
  source?: 'openclaw' | 'memory' | 'user';
  /** Persisted tool calls. The live stream draws these as they arrive; a reload has only this column. */
  toolCalls?: object[] | null;
  grounding?: unknown;
}

interface Props extends Omit<ChatInputProps, 'refocusWhenEnabled'> {
  /** Focus the box on open and give focus back after each reply (see ChatInput's `refocusWhenEnabled`). */
  autoFocus?: boolean;
  hasStartedReceiving?: boolean | null;
  messages?: Message[];
  readable?: ReadableStream<Uint8Array>;
  emptyState?: ReactNode;
  children?: ReactNode;
  onResponseFinished?: (text: string) => void;
  /**
   * Fired when stream processing fails fatally. The owner of the request state
   * must detach here: the `streaming` flag it holds is what keeps the loader
   * bouncing and the input disabled, and nothing else resets it once the
   * processor is dead — observed live as a chat stuck "thinking" forever
   * behind the interruption notice.
   */
  onStreamError?: () => void;
  initialDraft?: string;
  /** The open conversation's name, for the export file. */
  exportTitle?: string;
}

const textDecoder = new TextDecoder();
const supportedChannels = new Set([Channel.TEXT, Channel.THINK, Channel.TOOL]);

export function Chat({
  autoFocus = false,
  messages,
  readable,
  loading,
  streaming,
  hasStartedReceiving,
  emptyState,
  onSubmit,
  onStop,
  children,
  onResponseFinished,
  onStreamError,
  initialDraft,
  exportTitle = 'Conversation',
  ...chatInputProps
}: Props) {
  const autoFocusRef = useRef<HTMLTextAreaElement | null>(null);
  const lastProcessedResponseRef = useRef<string>('');
  const [liveGrounding, setLiveGrounding] = useState<unknown>(null);
  const liveGroundingRef = useRef<unknown>(null);
  const [sendFailed, setSendFailed] = useState(false);
  // Turns sent and answered since the thread was loaded; `messages` holds the ones before.
  const [exportTurns, setExportTurns] = useState<ExportMessage[]>([]);
  const exportAnswerRef = useRef('');
  // The help card under the message that was sent last, if that message called for it.
  const helpRef = useRef<HTMLDivElement | null>(null);
  // The same card once its message was refused and taken back. It stays until the next send.
  const helpWithoutMessageRef = useRef<ReactNode>(null);

  // A reply cut short by a stop or a broken stream still goes into an export, marked incomplete.
  const keepIncompleteAnswer = useCallback(() => {
    if (!exportAnswerRef.current) {
      return;
    }

    const incomplete: ExportMessage = {
      role: 'assistant',
      content: exportAnswerRef.current,
      grounding: liveGroundingRef.current,
      incomplete: true,
    };
    setExportTurns((turns) => [...turns, incomplete]);
    exportAnswerRef.current = '';
  }, []);

  // We want to maintain reference to the scroll container so that we can auto-scroll
  // when we deem it appropriate. According to the contract stipulated here, that's when
  // the user is within 10 pixels of the bottom.
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const setScrollRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;

    if (!el) {
      return;
    }

    requestAnimationFrame(() => {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: 'instant',
      });
    });
  }, []);

  const { onScroll, maybeAutoScroll } = useConditionalAutoscroll(scrollRef, {
    threshold: 10,
    keepInView: helpRef,
  });

  // These refs are used to point to the stream target for text coming from
  // the LLM endpoint.
  const textStreamingRef = useRef<HTMLDivElement | null>(null);
  const textParserRef = useRef<StreamingParser | null>(null);
  const accumulatedTextRef = useRef<string>('');
  const isProcessingResponseRef = useRef<boolean>(false);

  const setTextStreamingRef = useCallback((el: HTMLDivElement | null) => {
    textStreamingRef.current = el;

    if (!el) {
      return;
    }

    // Never `smd.default_renderer` directly: it fetches any image URL the
    // model writes, as it streams. See streamingRenderer.ts.
    const renderer = streamingMarkdownRenderer(el);

    textParserRef.current = smd.parser(renderer);
  }, []);

  const thinkStreamingRef = useRef<HTMLDivElement | null>(null);
  const thinkParserRef = useRef<StreamingParser | null>(null);

  const setThinkStreamingRef = useCallback((el: HTMLDivElement | null) => {
    thinkStreamingRef.current = el;

    if (!el) {
      return;
    }

    const renderer = streamingMarkdownRenderer(el);

    thinkParserRef.current = smd.parser(renderer);
  }, []);

  // We want to track the channel of the last message we've received.
  // If we receive a message in a new channel we'll know to kick off
  // the clone / swap flow.
  const lastChannelRef = useRef<number | null>(null);

  const [accumulatedMessages, setAccumulatedMessages] = useState<ReactNode[]>([
    <Fragment key={uuid7()}>
      <ThinkBlock renderEmptyContent={true} defaultExpanded={false} streamingRef={setThinkStreamingRef} />
      <AssistantMessage renderEmptyContent={true} streamingRef={setTextStreamingRef} />
    </Fragment>,
  ]);

  const flushStream = useCallback((...nodes: ReactNode[]): ReactNode => {
    // We need to cut off the flow of streaming text to the current stream blocks.
    // We will be creating new stream blocks below to accept subsequently streamed
    // characters, but if this function has been invoked we are logically at the end
    // of a block. These refs will not be set until the next React render cycle and
    // we want to pause the text stream until they fixate on the newly created stream
    // receiver elements.
    //
    // End both parsers first. `streaming-markdown` keeps back the last character it was given, whatever it is, until
    // the next one shows whether it starts markdown (at the start of a line it keeps more, as `1.` or `#` could still
    // become a list or a heading). A bare URL gets its `href` only once something follows it. `parser_end` writes all
    // of that out, so a block dropped without it stayed a character short until a reload.
    if (textParserRef.current) {
      smd.parser_end(textParserRef.current);
    }

    if (thinkParserRef.current) {
      smd.parser_end(thinkParserRef.current);
    }

    textStreamingRef.current = null;
    textParserRef.current = null;
    thinkStreamingRef.current = null;
    thinkParserRef.current = null;

    // Reset accumulated text for new response
    accumulatedTextRef.current = '';
    isProcessingResponseRef.current = false;

    // These are the new nodes that we'll insert into our accumulated messages.
    // When we hit the next render cycle, the refs will be set and the stream can resume.
    const newStreamNodes = (
      <Fragment key={uuid7()}>
        <ThinkBlock renderEmptyContent={true} defaultExpanded={false} streamingRef={setThinkStreamingRef} />
        <AssistantMessage renderEmptyContent={true} streamingRef={setTextStreamingRef} />
      </Fragment>
    );

    setAccumulatedMessages((prev) => [...prev, ...nodes.filter(Boolean), newStreamNodes]);

    return newStreamNodes;
  }, []);

  const handleFrameChunk = useCallback(
    (chunk: Decoded) => {
      // The server's "still going" frame: nothing to show, and not a channel change.
      if (chunk.channel === Channel.KEEPALIVE) {
        return true;
      }

      // The turn's evidence snapshot: shown under the answer, and not a channel change.
      if (chunk.channel === Channel.GROUNDING) {
        try {
          const metadata: unknown = JSON.parse(textDecoder.decode(chunk.payload));
          if (parseGrounding(metadata)) {
            liveGroundingRef.current = metadata;
            setLiveGrounding(metadata);
          }
        } catch {
          // Bad optional metadata cannot interrupt an otherwise readable answer.
        }

        return true;
      }

      if (!supportedChannels.has(chunk.channel)) {
        console.warn('Ignored unsupported chunk channel:', chunk.channel);

        return true; // consumed → read next chunk
      }

      const lastChannel = lastChannelRef.current;
      const payload = textDecoder.decode(chunk.payload);

      lastChannelRef.current = chunk.channel;

      if (lastChannel != null && chunk.channel !== lastChannel) {
        flushStream();
      }

      if (chunk.channel === Channel.TOOL) {
        let parsed: {
          function: {
            name: string;
          };
        }[] = [];

        try {
          parsed = JSON.parse(payload) as { function: { name: string } }[];
        } catch (err) {
          console.error('Error parsing tool payload', err);
        }

        try {
          const id = uuid7();
          const toolBlocks = parsed.map((tool, i) => (
            <ToolBlock key={`${id}-${i}`} toolName={tool.function.name} />
          ));

          flushStream(toolBlocks);
        } catch (err) {
          console.error('Error inserting tool block', err);
        }

        return true;
      }

      if (chunk.channel === Channel.TEXT || chunk.channel === Channel.THINK) {
        let targetRef: RefObject<HTMLDivElement | null> = textStreamingRef;
        let parserRef: RefObject<StreamingParser | null> = textParserRef;

        if (chunk.channel === Channel.TEXT) {
          targetRef = textStreamingRef;
          parserRef = textParserRef;
        } else if (chunk.channel === Channel.THINK) {
          targetRef = thinkStreamingRef;
          parserRef = thinkParserRef;
        }

        const el = targetRef.current;

        if (el == null) {
          return false; // not ready → buffer it
        }

        const parser = parserRef.current;

        if (parser == null) {
          return false; // not ready → buffer it
        }

        // Accumulate text for TTS, only once the chunk is written. A buffered chunk comes back for another try, so adding
        // it before the checks above handed `onResponseFinished` the first chunk after a block change twice.
        if (chunk.channel === Channel.TEXT) {
          accumulatedTextRef.current += payload;
        }

        writeStreamingMarkdown(parser, payload);
        if (chunk.channel === Channel.TEXT) {
          exportAnswerRef.current += payload;
        }

        maybeAutoScroll();
      }

      return true; // consumed → read next chunk
    },
    [flushStream],
  );

  const handleSubmit = useCallback(
    async (data: FormData, e?: FormEvent<HTMLFormElement>) => {
      if (!data.message.trim()) {
        return false;
      }

      setLiveGrounding(null);
      liveGroundingRef.current = null;
      setSendFailed(false);
      exportAnswerRef.current = '';
      const exportTurn: ExportMessage = { role: 'user', content: data.message };
      setExportTurns((turns) => [...turns, exportTurn]);

      // What this send added to the transcript: the bubble, and the empty reply blocks that were started after it.
      let echoed: ReactNode[] = [];

      // Up with the message and not one of `echoed`, so it is there before any answer and stays when none can come.
      const help = mentionsSelfHarm(data.message) ? (
        <CrisisHelp key={uuid7()} announce ref={helpRef} />
      ) : null;
      const oldHelp = helpWithoutMessageRef.current;

      helpRef.current = null;
      helpWithoutMessageRef.current = null;

      try {
        const block = <UserMessage key={uuid7()} content={data.message} createdAt={new Date().toJSON()} />;

        if (oldHelp) {
          setAccumulatedMessages((prev) => prev.filter((node) => node !== oldHelp));
        }

        echoed = [block, flushStream(block, help)];
        maybeAutoScroll(true);
      } catch (err) {
        console.error('Error inserting user block', err);
      }

      let result: boolean | void;
      try {
        result = await onSubmit?.(data, e);
      } catch {
        result = false;
      }

      // The bubble goes up the moment the send starts, so a slow model load or request still reads as sent. But an
      // explicit refusal leaves the text in the composer, and the transcript must not also say it went out — each
      // try added a bubble with no reply. Taking the reply blocks back too restores the empty state.
      // The composer keeps the text and attachments, and the notice offers a retry. Nothing is replayed on its own:
      // a request that failed on the way back may already have been accepted.
      if (result === false) {
        setSendFailed(true);
        helpWithoutMessageRef.current = help;
        setExportTurns((turns) => turns.filter((turn) => turn !== exportTurn));
      }

      if (result === false && echoed.length > 0) {
        setAccumulatedMessages((prev) => prev.filter((node) => !echoed.includes(node)));
      }

      return result ?? false;
    },
    [onSubmit, flushStream, maybeAutoScroll],
  );

  const handleFinished = useCallback(() => {
    const lastChannel = lastChannelRef.current;

    // Prevent multiple processing of the same response
    if (isProcessingResponseRef.current) {
      return;
    }

    // Capture accumulated text BEFORE flushing the stream
    let responseText = '';
    if (lastChannel === Channel.TEXT) {
      responseText = accumulatedTextRef.current;
    }

    if (exportAnswerRef.current) {
      const completed: ExportMessage = {
        role: 'assistant',
        content: exportAnswerRef.current,
        grounding: liveGroundingRef.current,
      };
      setExportTurns((turns) => [...turns, completed]);
      exportAnswerRef.current = '';
    }

    // First, check that we have a valid channel and flush the stream
    if (lastChannel != null) {
      flushStream(
        liveGroundingRef.current ? (
          <GroundingSources key={uuid7()} value={liveGroundingRef.current} />
        ) : undefined,
      );
      setLiveGrounding(null);
    }

    // Only handle response finished for TEXT channel with meaningful content
    if (lastChannel === Channel.TEXT && responseText.trim()) {
      isProcessingResponseRef.current = true;

      onResponseFinished?.(responseText);

      // Track this response to prevent reprocessing
      if (responseText !== lastProcessedResponseRef.current) {
        lastProcessedResponseRef.current = responseText;
      }
    }

    // No focus call here. The box is still disabled when the stream ends (`streaming` clears after it, then a thread
    // refetch can disable it again), so ChatInput gives focus back once it is enabled (`refocusWhenEnabled`).
  }, [flushStream, onResponseFinished]);

  // Without this handler a decode failure or exhausted chunk retry was
  // swallowed by createStreamProcessor's catch: the request stayed open, the
  // UI froze mid-bubble, and nothing anywhere said why. The stream still
  // cannot be resumed, but the failure has to be visible where the reply was
  // supposed to appear — and the request owner has to detach (onStreamError),
  // or its `streaming` flag keeps the loader bouncing over a dead stream.
  const handleStreamError = useCallback(
    (err: unknown) => {
      console.error('Chat stream processing failed', err);

      // A turn the phone's own model failed knows why — the runtime's error text rides on the error. It goes under
      // the generic wording, which stays the whole message for every other kind of failure.
      const reason = err instanceof LocalLlmGenerationError ? err.reason : '';

      flushStream(
        <div
          key={uuid7()}
          className="rounded-lg border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          The response stream was interrupted, so this reply may be incomplete. Try sending your message
          again.
          {reason ? (
            <span className="mt-1 block break-words text-xs opacity-80">Reason: {reason}</span>
          ) : null}
        </div>,
      );

      keepIncompleteAnswer();
      onStreamError?.();
    },
    [flushStream, onStreamError, keepIncompleteAnswer],
  );

  // The processor's handlers, dereferenced at call time. The effect below must
  // run once per stream: a ReadableStream can be piped exactly once, so
  // re-running it re-piped a locked stream and threw immediately. That is not
  // hypothetical — submitting on a fresh thread refetches the thread list,
  // which changes `onResponseFinished`'s identity, which rebuilt
  // `handleFinished` mid-stream and killed the turn a few seconds in.
  const streamHandlersRef = useRef({
    onChunk: handleFrameChunk,
    onFinished: handleFinished,
    onError: handleStreamError,
  });

  useEffect(() => {
    streamHandlersRef.current = {
      onChunk: handleFrameChunk,
      onFinished: handleFinished,
      onError: handleStreamError,
    };
  }, [handleFrameChunk, handleFinished, handleStreamError]);

  useEffect(() => {
    if (!readable) {
      return;
    }

    const processor = createStreamProcessor({
      stream: readable,
      onChunk: (chunk) => streamHandlersRef.current.onChunk(chunk),
      onFinished: () => streamHandlersRef.current.onFinished(),
      onError: (err) => streamHandlersRef.current.onError(err),
    });

    processor.start();

    return () => {
      processor.cancel();
    };
  }, [readable]);

  useEffect(() => {
    const el = scrollRef.current;

    if (el) {
      requestAnimationFrame(() => {
        el.scrollTo({
          top: el.scrollHeight,
          behavior: 'instant',
        });
      });
    }
  }, [messages]);

  useEffect(() => {
    maybeAutoScroll();
  }, [accumulatedMessages]);

  // Not on a touch screen, where focus opens the keyboard over the conversation. Opening a thread sets `messages`, and
  // a dispatch thread sets them again on every update, so this would bring the keyboard back while the person reads.
  useEffect(() => {
    const input = autoFocusRef.current;

    if (input && autoFocus && !isPrimaryPointerTouch()) {
      requestAnimationFrame(() => {
        input.focus();
      });
    }
  }, [autoFocus, messages]);

  const renderedMessages = useMemo(
    () => messages?.map((message, i) => <ChatMessage key={i} {...message} />),
    [messages],
  );

  return (
    <div className="relative flex h-full min-h-0 min-w-0 w-full flex-col">
      {/* Above the part that scrolls, so it is always in view. Plain text and no live region: a screen reader comes to
          it once, on the way into the conversation, and does not repeat it with every message. */}
      <div className="flex min-h-7 shrink-0 items-center justify-between gap-2 px-2">
        <p className="min-w-0 px-2 text-xs leading-tight text-muted-foreground">
          You are talking to an AI, not a person. It can be wrong.
        </p>
        {((messages?.length ?? 0) > 0 || exportTurns.length > 0) && (
          <ConversationExport
            title={exportTitle}
            messages={[...(messages ?? []), ...exportTurns]}
            disabled={Boolean(loading || streaming)}
          />
        )}
      </div>
      {children == null && (messages?.length ?? 0) === 0 && accumulatedMessages.length === 1 && (
        // Scrolls on its own, like the starters column inside it: with the keyboard up a phone
        // has less height than an error state with its button, and an overflowing flex item
        // used to spill its bottom edge over the composer below. `m-auto` on the inner box
        // centres it while there is room and gives that up, rather than clipping the top,
        // when there is not -- `justify-center` on a scroll container would hide the start.
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-2 device:p-4">
          <div className="m-auto flex w-full flex-col items-center">{emptyState}</div>
        </div>
      )}

      {(children != null || (messages?.length ?? 0) > 0 || accumulatedMessages.length > 1) && (
        <div
          ref={setScrollRef}
          onScroll={onScroll}
          data-list-scroll=""
          className={cn(
            'mx-2 mt-2 flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain rounded-2xl border border-border/50 bg-muted/20 p-3 shadow-inner',
            '[&>*]:min-w-0',
            'device:mx-0 device:mt-0 device:gap-4 device:rounded-none device:border-0 device:bg-transparent device:p-4 device:pb-0 device:shadow-none',
          )}
        >
          {children}
          {renderedMessages}
          {accumulatedMessages}
          <GroundingSources value={liveGrounding} />
        </div>
      )}

      {hasStartedReceiving === false && <ChatLoader className="mt-2 device:mt-4" />}

      {sendFailed && (
        <div
          role="alert"
          className="mx-2 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-sm"
        >
          <span>Message was not sent. Your text is still in the composer.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={Boolean(loading || streaming || chatInputProps.disabled)}
            onClick={() => autoFocusRef.current?.form?.requestSubmit()}
          >
            Retry send
          </Button>
        </div>
      )}

      <div className="w-full px-2 pb-2 pt-1 device:p-4">
        <ChatInput
          ref={autoFocusRef}
          loading={loading}
          streaming={streaming}
          onSubmit={handleSubmit}
          initialDraft={initialDraft}
          {...chatInputProps}
          onStop={(event) => {
            keepIncompleteAnswer();

            return onStop?.(event);
          }}
          refocusWhenEnabled={autoFocus}
        />
      </div>
    </div>
  );
}
