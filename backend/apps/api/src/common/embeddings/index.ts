import { Module } from '@nestjs/common';

import { LlmEndpointModule } from '@ci/domains/llm/llm-endpoint.module';

import {
  EMBED_CHECK_TIMEOUT_MS,
  EMBED_TIMEOUT_MESSAGE,
  EMBED_TIMEOUT_MS,
  EmbeddingGenerationService,
  type EmbedderCheck,
} from './services/EmbeddingGenerationService';

@Module({
  imports: [LlmEndpointModule],
  providers: [EmbeddingGenerationService],
  exports: [EmbeddingGenerationService],
})
export class EmbeddingModule {}

export { EmbeddingGenerationService, EMBED_CHECK_TIMEOUT_MS, EMBED_TIMEOUT_MS, EMBED_TIMEOUT_MESSAGE };
export type { EmbedderCheck };
export {
  embedSkipReason,
  isEmbeddable,
  isEmbeddableType,
  normalizeEmbeddableType,
  shouldEmbedType,
  type EmbeddableOptions,
  type SkipReason,
} from './embeddable';
export { searchDocumentHash } from './searchDocumentHash';
