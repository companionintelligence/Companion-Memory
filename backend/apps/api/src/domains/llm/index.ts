/**
 * @module LLMModule
 */

import { Module } from '@nestjs/common';

import { EmbeddingModule } from '@ci/common/embeddings';
import { BrowserActivityModule } from '@ci/domains/browser-activity';
import { ConversationModule } from '@ci/domains/conversations';
import { DailyMetricsModule } from '@ci/domains/daily-metrics';
import { EventsModule } from '@ci/domains/events';
import { FilesModule } from '@ci/domains/files';
import { GeocodeModule } from '@ci/domains/geocode';
import { IntelligenceModule } from '@ci/domains/intelligence';
import { MemoryModule } from '@ci/domains/memory';
import { ParsingModule } from '@ci/domains/parsing';
import { PlanningModule } from '@ci/domains/planning';
import { PositionModule } from '@ci/domains/position';
import { PredictionsModule } from '@ci/domains/predictions';
import { SearchNextModule } from '@ci/domains/search-next';
import { SummariesModule } from '@ci/domains/summaries';
import { ToolsModule } from '@ci/domains/tools';

import { BrowserActivityInsightPreferenceModule } from './browser-activity-insight-preference.module';
import { LlmEndpointController } from './controllers/LlmEndpointController';
import { OllamaController } from './controllers/OllamaController';
import { LlmCoreModule } from './core.module';
import { ImageDescriptionSweepCron } from './cron/ImageDescriptionSweepCron';
import { ImageDescriptionPreferenceModule } from './image-description-preference.module';
import { BrowserActivityInsightListener } from './listeners/BrowserActivityInsightListener';
import { ChatGenerateListener } from './listeners/ChatGenerateListener';
import { CvDetectionsListener } from './listeners/CvDetectionsListener';
import { ImageDescriptionBackfillListener } from './listeners/ImageDescriptionBackfillListener';
import { ImageDescriptionListener } from './listeners/ImageDescriptionListener';
import { ThingVisionListener } from './listeners/ThingVisionListener';
import { CaptureContextService } from './services/CaptureContextService';
import { ChatGenerationBroker } from './services/ChatGenerationBroker';
import { ChatTurnService } from './services/ChatTurnService';
import { InteractiveChatYieldGate } from './services/InteractiveChatYieldGate';
import { VisionRenditionService } from './services/VisionRenditionService';

/**
 * @internal
 */
@Module({
  imports: [
    LlmCoreModule,
    BrowserActivityModule,
    BrowserActivityInsightPreferenceModule,
    ConversationModule,
    DailyMetricsModule,
    EmbeddingModule,
    EventsModule,
    FilesModule,
    GeocodeModule,
    IntelligenceModule,
    ImageDescriptionPreferenceModule,
    MemoryModule,
    // Where ChatTurnService reads the text of an attached PDF or Office document.
    ParsingModule,
    PlanningModule,
    PositionModule,
    PredictionsModule,
    SearchNextModule,
    SummariesModule,
    ToolsModule,
  ],
  providers: [
    ChatGenerationBroker,
    ChatTurnService,
    BrowserActivityInsightListener,
    ChatGenerateListener,
    CvDetectionsListener,
    ImageDescriptionListener,
    VisionRenditionService,
    CaptureContextService,
    ImageDescriptionBackfillListener,
    ImageDescriptionSweepCron,
    InteractiveChatYieldGate,
    ThingVisionListener,
  ],
  controllers: [OllamaController, LlmEndpointController],
  exports: [LlmCoreModule],
})
export class LLMModule {}

export { LlmCoreModule } from './core.module';
export {
  ChatModelPreferenceModule,
  ChatModelPreferenceService,
  type DecisionEnginePreferences,
  type MemoryGovernancePreferences,
} from './chat-model-preference.module';
export { OllamaService } from './services/OllamaService';
export {
  DESKTOP_APP_CLOSED_CODE,
  DESKTOP_APP_CLOSED_MESSAGE,
  DesktopAppService,
} from './services/DesktopAppService';
export { OpenAiCompatChatDriver } from './services/OpenAiCompatChatDriver';
export { PROMPT_MODEL, UTILITY_MODEL, type ChatRequestContext } from './services/OllamaService';
export {
  OllamaPriorityQueue,
  type OllamaPriority,
  type OllamaQueueSnapshot,
  type PriorityBucketTelemetry,
} from './services/OllamaPriorityQueue';
export { ResidencyPlannerService, type ResidencyReport } from './services/ResidencyPlannerService';
export { type UtilityModelChoice, type UtilityPlan } from './residency/footprint';
export {
  INTERACTIVE_CHAT_YIELD_GATE,
  LLM_BACKGROUND_QUEUE,
  LLM_BACKGROUND_QUEUE_OPTIONS,
  LLM_QUEUE,
  LLM_QUEUE_OPTIONS,
} from './constants';
export {
  ANSWER_SUPPORT_LEVELS,
  type AnswerSupport,
  answersTheQuestion,
  calibrateInferredConfidence,
  confidenceLabel,
  CONFIDENCE_IMPLIED_CEILING,
  CONFIDENCE_NON_ANSWER,
  CONFIDENCE_OFF_QUESTION,
  CONFIDENCE_UNATTRIBUTED,
  DEFAULT_MIN_ANSWER_CONFIDENCE,
  enforceEvidenceIsAboutThePerson,
  enforceFirstPersonEvidence,
  enforceForcedChoiceCommitment,
  enforceYesNoQualifierIsInformative,
  estimateInferredAnswerConfidence,
  extractForcedChoiceAlternatives,
  type ForcedChoiceAlternative,
  type ForcedChoiceQuestion,
  INFERRED_ANSWER_JSON_SCHEMA,
  INFERRED_ANSWER_PROMPT_RULES,
  type InferredAnswer,
  isAboutSomethingElse,
  isNarratedVoice,
  isNonAnswer,
  normalizeAnswerSupport,
  normalizeEvidenceRefs,
  parseInferredAnswer,
  sanitizeInferredAnswerVoice,
  supportConfidenceCeiling,
} from './inferredAnswerConfidence';
export { CV_DETECTION_LINKED_TABLE } from './listeners/CvDetectionsListener';
export {
  CvDetectionsCapturedEvent,
  type CvDetection,
  type CvDetectionKind,
  type CvBBoxNormalized,
  type CvDetectionsCapturedPayload,
} from './events';
