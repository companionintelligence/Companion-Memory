import type { ParsedDocument } from '../types';

import { DocumentChunkerService } from './DocumentChunkerService';

describe('DocumentChunkerService', () => {
  const service = new DocumentChunkerService();

  function createDocument(text: string): ParsedDocument {
    return {
      parser: { name: 'markitdown', version: '1.0.0' },
      title: 'Test document',
      language: null,
      warnings: [],
      sections: [
        {
          sectionId: 'section-1',
          title: 'Section',
          text,
          metadata: {},
        },
      ],
    };
  }

  it('separates NUL-delimited terms and makes nested source metadata safe for JSONB', () => {
    const doc = createDocument('Å\u0000猫 🐈');
    doc.sections[0].metadata = { 'p\u0000n': [4, null, { row: 'A\u0000B' }] };
    doc.sections[0].title = 'top\u0000row';
    doc.parser.version = '1\u00002';
    const [chunk] = service.chunkDocument('file', 'owner', doc);
    expect(chunk).toMatchObject({
      content: 'Å 猫 🐈',
      sourceLocator: { 'p n': [4, null, { row: 'A B' }] },
      sectionTitle: 'top row',
      parserVersion: '1 2',
    });
    expect(doc.sections[0].text).toBe('Å\u0000猫 🐈');
    expect(service.chunkDocument('file', 'owner', createDocument('\u0000'))).toEqual([]);
  });

  it('does not split words when hard-splitting long paragraphs', () => {
    const repeatedWord = 'electromagnetism';
    const text = Array.from({ length: 800 }, () => repeatedWord).join(' ');

    const chunks = service.chunkDocument('file-1', 'user-1', createDocument(text));

    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      const words = chunk.content.split(/\s+/).filter(Boolean);
      expect(words.every((word) => word === repeatedWord)).toBe(true);
      expect(chunk.content.startsWith(' ')).toBe(false);
      expect(chunk.content.endsWith(' ')).toBe(false);
    }
  });

  it('carries overlap forward on whole-word boundaries', () => {
    const text = Array.from({ length: 900 }, (_, index) => `token${index}`).join(' ');

    const chunks = service.chunkDocument('file-1', 'user-1', createDocument(text));

    expect(chunks.length).toBeGreaterThan(1);

    const firstChunkWords = chunks[0].content.split(/\s+/).filter(Boolean);
    const secondChunkWords = chunks[1].content.split(/\s+/).filter(Boolean);
    const overlapWords = firstChunkWords.filter((word) => secondChunkWords.includes(word));

    expect(overlapWords.length).toBeGreaterThan(0);
    expect(firstChunkWords.at(-1)?.match(/^token\d+$/)).not.toBeNull();
    expect(secondChunkWords[0]?.match(/^token\d+$/)).not.toBeNull();
  });

  it('packs long prose on sentence boundaries before falling back to token windows', () => {
    const sentence = 'This is a complete sentence with enough words to make the packing behavior obvious.';
    const text = Array.from({ length: 120 }, () => sentence).join(' ');

    const chunks = service.chunkDocument('file-1', 'user-1', createDocument(text));

    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      expect(chunk.content.at(-1)).toMatch(/[.!?]/);
    }
  });
});
