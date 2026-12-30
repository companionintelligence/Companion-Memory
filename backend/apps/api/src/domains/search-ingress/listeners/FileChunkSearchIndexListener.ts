import { Injectable } from '@nestjs/common';

import { EmbeddingGenerationService } from '@ci/common/embeddings';
import { LoggerService } from '@ci/common/logging';
import { OnEvent } from '@ci/domains/events';
import { FileChunkService, DocumentParsedEvent, type DocumentParsedPayload } from '@ci/domains/parsing';

import { SEARCH_INDEX_QUEUE, SEARCH_INDEX_QUEUE_OPTIONS } from '../constants';
import { EmbeddingService } from '../services/EmbeddingService';
import { VectorService } from '../services/VectorService';

@Injectable()
export class FileChunkSearchIndexListener {
  constructor(
    private readonly chunkService: FileChunkService,
    private readonly embeddingGenerationService: EmbeddingGenerationService,
    private readonly embeddingService: EmbeddingService,
    private readonly vectorService: VectorService,
    private readonly logger: LoggerService,
  ) {
    this.logger.setContext(FileChunkSearchIndexListener.name);
  }

  @OnEvent(DocumentParsedEvent, { queue: SEARCH_INDEX_QUEUE, queueOptions: SEARCH_INDEX_QUEUE_OPTIONS })
  async indexChunks(payload: DocumentParsedPayload) {
    this.logger.log('Indexing document chunks', {
      fileId: payload.fileId,
      chunkCount: payload.chunkIds.length,
    });

    // As the document's owner, whom the parse listener names: the chunks were
    // written under that user, so this reads exactly the set it was sent, and
    // an event naming somebody else's chunk ids indexes nothing.
    const chunks = await this.chunkService.findByIds({ userId: payload.userId }, payload.chunkIds);

    if (chunks.length === 0) {
      this.logger.log('Document chunks indexed', { fileId: payload.fileId, indexed: 0 });

      return;
    }

    // A chunk that already has an embedding keeps it: a chunk id is minted per
    // parse, so the same id means the same content, and the maintenance sweep
    // re-drives this listener for chunks that have an embedding but no device
    // document (`file-chunk` lane, 2026-10-23). Those need the index statement
    // below, not the model.
    const ownerContext = { userId: payload.userId };
    const embedded = await this.embeddingService.existingEntityIds(
      ownerContext,
      'file-chunk',
      chunks.map((chunk) => chunk.id),
    );
    const toEmbed = chunks.filter((chunk) => !embedded.has(chunk.id));

    // One batched call instead of one-per-chunk, matching DenseEmbedStageBase's
    // pattern. A single row's content can't fail this call on its own — Ollama's
    // /api/embed is all-or-nothing for the array it's given — so a failure here
    // means the whole document, not one chunk.
    const vectors = new Map<string, number[]>();

    try {
      if (toEmbed.length > 0) {
        const generated = await this.embeddingGenerationService.generateEmbeddings(
          toEmbed.map((chunk) => chunk.content),
        );

        for (const [index, chunk] of toEmbed.entries()) {
          vectors.set(chunk.id, generated[index]);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      this.logger.error(
        `Embedding call failed for ${chunks.length} chunks of file ${payload.fileId}`,
        err instanceof Error ? err : new Error(message),
      );

      // Rethrow so pg-boss's real retry/dead-letter path engages instead of
      // acking a document that never got a single chunk indexed.
      throw err;
    }

    const failedChunkIds: string[] = [];
    let indexed = 0;
    let embeddedCount = 0;

    for (const chunk of chunks) {
      const userContext = { userId: chunk.userId };
      const vector = vectors.get(chunk.id);

      try {
        // A reparse or disconnect may have removed this chunk while the model
        // ran. A stale job is complete. A failed live write still needs retry.
        const written = await this.chunkService.withCurrentChunk(chunk, async (manager) => {
          if (vector) {
            await this.embeddingService.upsert(
              userContext,
              { entityType: 'file-chunk', entityId: chunk.id, embedding: vector },
              manager,
            );
          }

          await this.vectorService.upsert(
            userContext,
            {
              entityType: 'file-chunk',
              entityId: chunk.id,
              searchableText: [
                ...(chunk.sectionTitle ? [{ text: chunk.sectionTitle, weight: 8 }] : []),
                { text: chunk.content, weight: 3 },
              ],
            },
            manager,
          );
        });
        if (written) {
          indexed += 1;
          embeddedCount += vector ? 1 : 0;
        }
      } catch (err) {
        failedChunkIds.push(chunk.id);

        this.logger.warn('Failed to index chunk, continuing', {
          chunkId: chunk.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (failedChunkIds.length > 0) {
      // Each chunk commits independently. Retry the job for any failed writes,
      // reusing the embeddings of the chunks that did commit.
      throw new Error(
        `Failed to index ${failedChunkIds.length}/${chunks.length} chunks for file ${payload.fileId}: ${failedChunkIds.join(', ')}`,
      );
    }

    this.logger.log('Document chunks indexed', {
      fileId: payload.fileId,
      indexed,
      embedded: embeddedCount,
    });
  }
}
