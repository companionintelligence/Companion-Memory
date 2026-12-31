/**
 * Web-facing access layer over the native `LocalLLM` plugin — on-device chat via Google's
 * LiteRT-LM, the same engine Google AI Edge Gallery ships. Android implements the plugin in
 * `frontend/packages/capacitor-local-llm`; iOS implements the identical JS contract in
 * `frontend/apps/ios/ios/App/App/LocalLLM/`.
 *
 * Reached through the runtime `window.Capacitor.Plugins` bridge, never an import of the plugin
 * package, so the web bundle stays free of native dependencies — the convention `speech.ts` and
 * `localHub.ts` follow. The interfaces below are structural mirrors of that package's
 * `src/definitions.ts`, which stays the source of truth.
 *
 * Everything here degrades to "unsupported" off-device: on web and desktop {@link probeLocalLlm}
 * says so and every mutating call rejects, so callers branch once on `supported`.
 *
 * ## Where this sits next to `generateOffline`
 *
 * `nativeBridge.generateOffline` is a one-shot "answer this prompt" helper. This module is the
 * model *lifecycle* the settings screen and the chat page need on top of it: what is downloaded,
 * download progress, load/unload, a fresh conversation for "New chat", reasoning + stats streamed
 * alongside the answer.
 */

import { deviceAccessTokensActive, getApiKey } from './apiAuth';
import { getApiBaseUrl, isIosPlatform, isNativePlatform } from './apiBase';
import { type ConnectionMode, getLatestConnectionMode } from './connectionMode';
import {
  evaluateModelFit,
  findLocalLlmModel,
  gpuAllowedOn,
  localLlmModelsFor,
  type LocalLlmAccelerator,
  type LocalLlmFit,
  type LocalLlmModelSpec,
  type LocalLlmPlatform,
} from './localLlmCatalog';
import type { LocalLlmSampling } from './localLlmPrefs';

export type LocalLlmModelStatus = 'not_downloaded' | 'downloading' | 'ready' | 'error';

export interface LocalLlmAvailability {
  available: boolean;
  reason?: string;
  totalMemoryBytes?: number;
  freeDiskBytes?: number;
}

export interface LocalLlmModelStatusResult {
  status: LocalLlmModelStatus;
  bytesDownloaded?: number;
  totalBytes?: number;
  error?: string;
}

export interface LocalLlmDownloadProgress {
  modelId: string;
  status: LocalLlmModelStatus;
  bytesDownloaded: number;
  totalBytes: number;
  error?: string;
}

export interface LocalLlmGenerationStats {
  timeToFirstTokenMs: number;
  totalMs: number;
  outputTokens: number;
  decodeTokensPerSecond: number;
  tokensEstimated: boolean;
}

export interface LocalLlmTokenEvent {
  partial: string;
  thought?: string;
  done: boolean;
  stats?: LocalLlmGenerationStats;
}

export interface LocalLlmLoadResult {
  toolCount: number;
  accelerator: LocalLlmAccelerator;
  fellBackToCpu: boolean;
  /** The GPU was wanted but withheld: the device is under the model's `gpuMinDeviceMemoryBytes`. */
  gpuWithheld?: boolean;
  speculativeDecoding: boolean;
}

interface ListenerHandle {
  remove(): Promise<void> | void;
}

/**
 * What `addListener` hands back. A `registerPlugin()` proxy returns a `Promise<ListenerHandle>`, but this module
 * reads `window.Capacitor.Plugins.LocalLLM`, which is the legacy stub the native bridge injects — and that stub's
 * `addListener` returns the bare `{ remove }` with no Promise around it. The union keeps `.then` off the result at
 * compile time: `await` is the one thing that takes both shapes.
 */
type ListenerRegistration = ListenerHandle | Promise<ListenerHandle>;

/** Structural mirror of `LocalLlmPlugin` in `@ci/capacitor-local-llm`'s `src/definitions.ts`. */
export interface LocalLlmPluginApi {
  isAvailable(): Promise<LocalLlmAvailability>;
  getModelStatus(options: { modelId: string }): Promise<LocalLlmModelStatusResult>;
  downloadModel(options: { modelId: string; url: string }): Promise<void>;
  cancelDownload(options: { modelId: string }): Promise<void>;
  deleteModel(options: { modelId: string }): Promise<void>;
  loadModel(options: {
    modelId: string;
    accelerator?: LocalLlmAccelerator;
    enableSpeculativeDecoding?: boolean;
    /** Sampler overrides. LiteRT-LM fixes them when the conversation is created, so they are set at load only. */
    temperature?: number;
    topP?: number;
    topK?: number;
  }): Promise<LocalLlmLoadResult>;
  getLoadedModel(): Promise<{ loaded: boolean; modelId?: string; accelerator?: LocalLlmAccelerator }>;
  configureIntentTools(options: {
    enabled?: boolean;
    baseUrl?: string;
    apiKey?: string;
    connectionMode?: ConnectionMode;
    localSearch?: { databaseFile: string };
  }): Promise<void>;
  resetConversation(): Promise<void>;
  unloadModel(): Promise<void>;
  generateStream(options: {
    prompt: string;
    enableThinking?: boolean;
    thinkingTokenBudget?: number;
    maxOutputTokens?: number;
    images?: string[];
  }): Promise<void>;
  cancel(): Promise<void>;
  addListener(
    eventName: 'modelDownloadProgress',
    listener: (event: LocalLlmDownloadProgress) => void,
  ): ListenerRegistration;
  addListener(eventName: 'llmToken', listener: (event: LocalLlmTokenEvent) => void): ListenerRegistration;
}

/** The `LocalLLM` plugin off the runtime Capacitor bridge, or undefined when absent. */
export function localLlmPlugin(): LocalLlmPluginApi | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }

  return (window as unknown as { Capacitor?: { Plugins?: { LocalLLM?: LocalLlmPluginApi } } }).Capacitor
    ?.Plugins?.LocalLLM;
}

/** Which native shell we are in, or `null` on web/desktop, where there is no on-device engine. */
export function localLlmPlatform(): LocalLlmPlatform | null {
  if (!isNativePlatform()) {
    return null;
  }

  return isIosPlatform() ? 'ios' : 'android';
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

export interface LocalLlmModelState {
  spec: LocalLlmModelSpec;
  status: LocalLlmModelStatusResult;
  /** Whether this device may download/run the model, with the reason when it may not. */
  fit: LocalLlmFit;
}

export interface LocalLlmProbe {
  /** False on web/desktop or when the shell was built without the plugin. */
  supported: boolean;
  platform: LocalLlmPlatform | null;
  availability: LocalLlmAvailability;
  models: LocalLlmModelState[];
  loaded: { loaded: boolean; modelId?: string; accelerator?: LocalLlmAccelerator };
}

const UNSUPPORTED: LocalLlmProbe = {
  supported: false,
  platform: null,
  availability: { available: false, reason: 'On-device models run in the iOS and Android apps.' },
  models: [],
  loaded: { loaded: false },
};

/**
 * One round of bridge calls that answers everything the settings screen shows: can this device do it
 * at all, which models are on disk, which are affordable, and which (if any) is resident. Never
 * throws — a bridge failure reads as "unsupported" with the reason attached, because a settings
 * page that crashes on a broken plugin is worse than one that says "not available".
 */
export async function probeLocalLlm(): Promise<LocalLlmProbe> {
  const platform = localLlmPlatform();
  const plugin = localLlmPlugin();

  if (!platform || !plugin) {
    return UNSUPPORTED;
  }

  try {
    const availability = await plugin.isAvailable();
    const specs = localLlmModelsFor(platform);
    const [statuses, loaded] = await Promise.all([
      Promise.all(specs.map((spec) => plugin.getModelStatus({ modelId: spec.modelId }))),
      plugin.getLoadedModel().catch(() => ({ loaded: false as const })),
    ]);

    return {
      supported: true,
      platform,
      availability,
      loaded,
      models: specs.map((spec, index) => {
        const fit = evaluateModelFit(spec, {
          totalMemoryBytes: availability.totalMemoryBytes,
          freeDiskBytes: availability.freeDiskBytes,
          bytesOnDisk: statuses[index].status === 'ready' ? spec.sizeBytes : statuses[index].bytesDownloaded,
        });

        return {
          spec,
          status: statuses[index],
          // When the engine cannot run here at all (Android 7), that is the reason to give, whatever else is
          // short: freeing storage would not help.
          fit: availability.available
            ? fit
            : { ok: false, reason: availability.reason ?? 'This device cannot run on-device models.' },
        };
      }),
    };
  } catch (error) {
    return {
      ...UNSUPPORTED,
      platform,
      availability: {
        available: false,
        reason: error instanceof Error ? error.message : 'The on-device model engine did not respond.',
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Download management
// ---------------------------------------------------------------------------

function requirePlugin(): LocalLlmPluginApi {
  const plugin = localLlmPlugin();

  if (!plugin || !isNativePlatform()) {
    throw new Error('On-device models are only available in the iOS and Android apps.');
  }

  return plugin;
}

function requireModel(modelId: string): LocalLlmModelSpec {
  const spec = findLocalLlmModel(modelId);

  if (!spec) {
    throw new Error(`Unknown on-device model: ${modelId}`);
  }

  return spec;
}

/** Start (or resume) a model download from its pinned catalog URL. Resolves once it is enqueued. */
export async function downloadLocalLlmModel(modelId: string): Promise<void> {
  const spec = requireModel(modelId);

  await requirePlugin().downloadModel({ modelId, url: spec.url });
}

export async function cancelLocalLlmDownload(modelId: string): Promise<void> {
  requireModel(modelId);
  await requirePlugin().cancelDownload({ modelId });
}

export async function deleteLocalLlmModel(modelId: string): Promise<void> {
  requireModel(modelId);

  const plugin = requirePlugin();
  const { loaded, modelId: loadedId } = await plugin.getLoadedModel();

  // Unlink a resident model's file out from under it and the next token read faults.
  if (loaded && loadedId === modelId) {
    await plugin.unloadModel();
  }

  await plugin.deleteModel({ modelId });
}

/** Subscribe to download progress. Returns the unsubscribe function; a no-op one off-device. */
export function onLocalLlmDownloadProgress(listener: (event: LocalLlmDownloadProgress) => void): () => void {
  const plugin = localLlmPlugin();

  if (!plugin || !isNativePlatform()) {
    return () => {};
  }

  let cancelled = false;
  let handle: ListenerHandle | undefined;

  // An async body rather than a `.then` chain: the legacy stub's `addListener` returns a bare `{ remove }`, not a
  // Promise, so `.then` threw a TypeError out of the mount effect and sent the whole On-device model page to the
  // error boundary on iOS. `await` takes either shape, and the try/catch also covers a stub that throws outright —
  // a failed subscription only costs the live progress bar, which the page re-reads from the native side anyway.
  void (async () => {
    try {
      const registered = await plugin.addListener('modelDownloadProgress', listener);

      if (cancelled) {
        void registered.remove();
      } else {
        handle = registered;
      }
    } catch {
      // Best effort, as above.
    }
  })();

  return () => {
    cancelled = true;
    void handle?.remove();
  };
}

/** Whether `modelId` is fully on disk and so can answer a chat turn. `false` off-device or on any bridge error. */
export async function isLocalLlmReady(modelId: string | null | undefined): Promise<boolean> {
  const plugin = localLlmPlugin();

  if (!modelId || !localLlmPlatform() || !plugin) {
    return false;
  }

  try {
    return (await plugin.getModelStatus({ modelId })).status === 'ready';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export interface LoadLocalLlmOptions {
  /**
   * Sampler overrides; a field left out keeps the model's own default. LiteRT-LM fixes the sampler when the
   * conversation is created, so a sampler that differs from the one the resident model was loaded with reloads
   * it — and the reload starts a fresh conversation — while an unchanged one leaves the model alone.
   */
  sampling?: LocalLlmSampling;
  accelerator?: LocalLlmAccelerator;
  /** Multi-token prediction, where the model file has it. */
  enableSpeculativeDecoding?: boolean;
  /** Bind the appliance's published intents as tools. Off, or with no appliance, the model runs toolless. */
  useIntentTools?: boolean;
}

/**
 * Make `modelId` the resident model, loading it if needed. A no-op when that model is already loaded
 * on the requested backend with the requested sampler — the load is a multi-second, gigabyte-scale
 * operation and chat calls this on every turn.
 *
 * Intent tools are bound *here*, because LiteRT-LM fixes the tool set when the conversation is
 * created. They need the appliance origin and API key; with either missing the model loads toolless
 * rather than failing.
 */
/**
 * The replica file the on-device model may search (`<dbName>SQLite.db` under the app's databases
 * directory), or null when this phone has none. The web app's PowerSync provider sets it when the
 * encrypted replica is bound and clears it when that database closes.
 */
let localSearchReplicaFile: string | null = null;

export function setLocalSearchReplicaFile(file: string | null): void {
  localSearchReplicaFile = file;
}

export async function ensureLocalLlmLoaded(
  modelId: string,
  options: LoadLocalLlmOptions = {},
): Promise<
  LocalLlmLoadResult | { alreadyLoaded: true; accelerator: LocalLlmAccelerator; toolCount?: number }
> {
  const spec = requireModel(modelId);
  const plugin = requirePlugin();
  const current = await plugin.getLoadedModel();
  const wanted = effectiveAccelerator(spec, options.accelerator, await deviceTotalMemoryBytes());
  const fallbackKey = `${modelId}:${wanted}`;
  // The sampler the resident model was last loaded with is remembered here, not asked of the plugin (it cannot
  // say). A model resident from before the WebView started has no entry, and then only "no overrides" counts as
  // a match: a phone that asks for overrides loads once, which is cheaper than answering with the wrong sampler.
  const samplingKey = JSON.stringify(options.sampling ?? {});
  const knownSampling = loadedSampling.get(plugin);
  const samplingMatches = knownSampling === samplingKey || (knownSampling === undefined && !options.sampling);

  // Already resident on the backend we would ask for — or on the CPU because that very request already fell
  // back once. Without the second clause a GPU request that cannot start (so the model sits on the CPU) would
  // reload the model on every message, wiping its conversation each time. A changed sampler does not match
  // either: LiteRT-LM fixes it when the conversation is created.
  if (
    current.loaded &&
    current.modelId === modelId &&
    samplingMatches &&
    (!current.accelerator ||
      current.accelerator === wanted ||
      (current.accelerator === 'cpu' && gpuFallbacks.has(fallbackKey)))
  ) {
    // `toolCount` is what this session's own load reported; a model that was resident before the
    // WebView started has an unknown count, and an unknown count never triggers the tool-less refusal.
    return {
      alreadyLoaded: true,
      accelerator: current.accelerator ?? wanted,
      toolCount: toolCounts.get(modelId),
    };
  }

  const baseUrl = getApiBaseUrl();
  // Signed in with a device key. The key itself never comes through the page: the native intent
  // client reads it, and the origin it was stored for, from the credential store.
  const signedIn = deviceAccessTokensActive() || getApiKey() !== null;
  const canBindTools = Boolean(
    options.useIntentTools && baseUrl && signedIn && spec.capabilities.includes('tools'),
  );

  // The phone's own search joins the tools when a replica is on this phone (set by the web app's
  // PowerSync provider), and answers ahead of the appliance's while the chip says not connected.
  const localSearch = localSearchReplicaFile ? { databaseFile: localSearchReplicaFile } : undefined;
  const connectionMode = getLatestConnectionMode();

  await plugin.configureIntentTools(
    canBindTools
      ? { enabled: true, baseUrl, connectionMode, localSearch }
      : options.useIntentTools && localSearch && spec.capabilities.includes('tools')
        ? { enabled: true, connectionMode, localSearch }
        : { enabled: false },
  );

  const result = await plugin.loadModel({
    ...options.sampling,
    modelId,
    accelerator: wanted,
    enableSpeculativeDecoding: options.enableSpeculativeDecoding,
  });

  if (result.fellBackToCpu) {
    gpuFallbacks.add(fallbackKey);
  } else {
    gpuFallbacks.delete(fallbackKey);
  }

  toolCounts.set(modelId, result.toolCount);
  loadedSampling.set(plugin, samplingKey);

  return result;
}

/** `model:accelerator` requests that already fell back to the CPU this session. */
const gpuFallbacks = new Set<string>();

/**
 * The sampler overrides (as JSON) each plugin instance's resident model was last loaded with. Keyed on the plugin
 * object, like the memory figure below, so a replaced bridge starts with no memory of the previous one's load.
 */
const loadedSampling = new WeakMap<LocalLlmPluginApi, string>();

/** Tools bound by the most recent load of each model this session, for the already-loaded short cut. */
const toolCounts = new Map<string, number>();

/**
 * The backend to ask for: the user's preference when this model can run on it, otherwise the model's own
 * default. A preference is remembered across model changes (`gpu` chosen for Qwen2.5, then the user picks
 * CPU-only Qwen3), and asking Qwen3 for `gpu` would never match the `cpu` it reports back.
 */
function effectiveAccelerator(
  spec: LocalLlmModelSpec,
  preferred: LocalLlmAccelerator | undefined,
  totalMemoryBytes: number | undefined,
): LocalLlmAccelerator {
  const wanted = preferred && spec.accelerators.includes(preferred) ? preferred : spec.accelerators[0];

  // The GPU is withheld on a phone under the model's GPU floor (see `gpuAllowedOn`). Asked for here, not left
  // to the native side alone, so the already-loaded short cut below compares against the backend that will
  // actually be used — otherwise a `gpu` preference on a 6 GB phone would reload the model on every turn.
  return wanted === 'gpu' && !gpuAllowedOn(spec, totalMemoryBytes) && spec.accelerators.includes('cpu')
    ? 'cpu'
    : wanted;
}

/**
 * The device's RAM as the plugin reports it, read once per plugin instance: it does not change while the app
 * runs. Keyed on the plugin object rather than held in a module variable so a replaced bridge (tests install a
 * fresh fake per case) is asked again rather than answered from the previous one's figure.
 */
const deviceMemoryByPlugin = new WeakMap<object, Promise<number | undefined>>();

function deviceTotalMemoryBytes(): Promise<number | undefined> {
  const plugin = requirePlugin();
  let memory = deviceMemoryByPlugin.get(plugin);

  if (!memory) {
    memory = plugin
      .isAvailable()
      .then((availability) => availability.totalMemoryBytes)
      .catch(() => undefined);
    deviceMemoryByPlugin.set(plugin, memory);
  }

  return memory;
}

export async function unloadLocalLlm(): Promise<void> {
  await requirePlugin().unloadModel();
}

/** Forget the conversation so far (the "New chat" button). Harmless when nothing is loaded. */
export async function resetLocalLlmConversation(): Promise<void> {
  const plugin = localLlmPlugin();

  if (!plugin || !isNativePlatform()) {
    return;
  }

  try {
    const { loaded } = await plugin.getLoadedModel();

    if (loaded) {
      await plugin.resetConversation();
    }
  } catch {
    // A conversation that cannot be reset is about to be replaced by the next load; not worth a toast.
  }
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

export interface StreamLocalLlmOptions {
  enableThinking?: boolean;
  /** Reasoning cap in tokens; omit for the native default (a quarter of the window). */
  thinkingTokenBudget?: number;
  /** Whole-reply cap in tokens; omit for whatever the window has left. */
  maxOutputTokens?: number;
  /** Bare base64 JPEG/PNG, vision models only. */
  images?: string[];
  signal?: AbortSignal;
  onText?: (text: string) => void;
  onThought?: (thought: string) => void;
}

export interface StreamLocalLlmResult {
  text: string;
  thought: string;
  stats?: LocalLlmGenerationStats;
  /** True when the turn did not run to completion: the caller aborted, or the device cut it short (heat). */
  cancelled: boolean;
}

/**
 * A turn that ran to completion and produced nothing: no answer, no reasoning, zero tokens. On LiteRT-LM 0.14.0 that
 * is exactly what a conversation whose context window is full does — every later turn returns `done` at once with
 * no chunks, until the conversation is reset (measured on an emulator: a 966-token reply in Qwen3's 1024-token
 * window left no room, and the next request came back empty). A *stopped* turn has no stats, so it never matches.
 */
export function isContextExhausted(result: StreamLocalLlmResult): boolean {
  return !result.cancelled && result.text === '' && result.thought === '' && result.stats?.outputTokens === 0;
}

/** A `<tool_call>` the model opened and never closed: it was cut off while writing the call. */
const UNFINISHED_TOOL_CALL = /<tool_call>(?![\s\S]*<\/tool_call>)[\s\S]*$/;

/**
 * A turn that ran, produced tokens, and still delivered no answer: the model reasoned (or started a tool
 * call) until the window was full and the runtime stopped it there, silently. Measured on a device: Qwen3-0.6B
 * thought for ~350 tokens, opened a `<tool_call>` and stopped mid-JSON; the chat showed reasoning that just
 * ended. Distinct from {@link isContextExhausted} (an empty second turn) and from a stop (no stats). The
 * native side now caps reasoning, so this is the backstop that at least says what happened.
 */
export function isAnswerCutShort(result: StreamLocalLlmResult): boolean {
  if (result.cancelled || !result.stats || result.stats.outputTokens === 0) {
    return false;
  }

  const answer = result.text.replace(UNFINISHED_TOOL_CALL, '').trim();

  return answer === '' && (result.thought.trim() !== '' || UNFINISHED_TOOL_CALL.test(result.text));
}

/** The longest reason the chat shows: a native error that echoes its input must not fill a bubble. */
const MAX_FAILURE_REASON_LENGTH = 200;

/**
 * A turn the native side failed. `message` is what the plugin rejected with, unchanged; `reason` is the part worth
 * showing — the runtime's own words, on one line, bounded, without the plugin's generic "Generation failed:"
 * lead-in. It is empty when the plugin had nothing more to say, and callers then keep their generic wording.
 *
 * Both platforms reject a failed generation as `Generation failed: <runtime error>`; the iOS plugin also writes that
 * error to the device log (`[LocalLLM] … failed`), which is where the rest of the detail — how far the turn got — is.
 */
export class LocalLlmGenerationError extends Error {
  readonly reason: string;

  constructor(message: string) {
    super(message);
    this.name = 'LocalLlmGenerationError';
    this.reason = failureReason(message);
  }
}

function failureReason(message: string): string {
  const line = message
    .replace(/^\s*generation failed:?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  return line.length > MAX_FAILURE_REASON_LENGTH ? `${line.slice(0, MAX_FAILURE_REASON_LENGTH)}…` : line;
}

/** What a rejected plugin call carries: an `Error`, or the plain `{ message, code }` object the bridge rejects with. */
function toGenerationError(error: unknown): LocalLlmGenerationError {
  if (error instanceof LocalLlmGenerationError) {
    return error;
  }

  const message = (error as { message?: unknown } | null | undefined)?.message;

  return new LocalLlmGenerationError(
    typeof message === 'string' ? message : typeof error === 'string' ? error : '',
  );
}

/** One native generation at a time: the plugin has a single conversation and a single `llmToken` stream. */
let generationQueue: Promise<unknown> = Promise.resolve();

/**
 * Stream one turn through the resident model, calling `onText`/`onThought` as tokens arrive. The
 * caller must have loaded a model ({@link ensureLocalLlmLoaded}); the conversation accumulates turn
 * history natively, so pass only the *new* user message.
 *
 * Calls are serialised, so two overlapping chats cannot interleave tokens on the shared event.
 */
export function streamLocalLlm(
  prompt: string,
  options: StreamLocalLlmOptions = {},
): Promise<StreamLocalLlmResult> {
  const run = generationQueue.then(() => runStream(prompt, options));

  generationQueue = run.catch(() => {});

  return run;
}

async function runStream(prompt: string, options: StreamLocalLlmOptions): Promise<StreamLocalLlmResult> {
  const plugin = requirePlugin();
  const { signal } = options;

  if (signal?.aborted) {
    return { text: '', thought: '', cancelled: true };
  }

  let text = '';
  let thought = '';
  let stats: LocalLlmGenerationStats | undefined;
  let cancelled = false;

  // Subscribe before starting: the native side emits from the moment generation begins.
  const handle = await plugin.addListener('llmToken', (event) => {
    if (event.partial) {
      text += event.partial;
      options.onText?.(event.partial);
    }

    if (event.thought) {
      thought += event.thought;
      options.onThought?.(event.thought);
    }

    if (event.done && event.stats) {
      stats = event.stats;
    }
  });

  const onAbort = () => {
    cancelled = true;
    void plugin.cancel().catch(() => {});
  };

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await plugin.generateStream({
      prompt,
      enableThinking: options.enableThinking,
      thinkingTokenBudget: options.thinkingTokenBudget,
      maxOutputTokens: options.maxOutputTokens,
      images: options.images && options.images.length > 0 ? options.images : undefined,
    });
  } catch (error) {
    // Said as what it is, so the chat can show why a turn died instead of only that it did.
    throw toGenerationError(error);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    void handle.remove();
  }

  // A generation the native side stopped — the caller's Stop, or a thermal cutoff the device forced — resolves
  // normally with a bare terminal event and no stats. Stats exist only for a turn that ran to completion.
  return { text, thought, stats, cancelled: cancelled || !stats };
}
