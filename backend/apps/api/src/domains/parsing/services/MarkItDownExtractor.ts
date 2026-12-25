import { extname } from 'node:path';

import { Injectable } from '@nestjs/common';

import { LoggerService } from '@ci/common/logging';
import { parserFailure } from '@ci/common/sidecar/parserFailure';
import { parserAuthHeaders } from '@ci/common/sidecar/sidecarAuth';
import config from '@ci/configuration';

import { type ParsedDocument } from '../types';

import {
  type DocumentExtractor,
  type DocumentParseRequest,
  type DocumentParseTarget,
  UnparseableDocumentError,
} from './DocumentExtractor';

const MIME_BY_EXTENSION = new Map([
  ['.pdf', 'application/pdf'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.doc', 'application/msword'],
  ['.csv', 'text/csv'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
]);
const SUPPORTED_MIME_TYPES = new Set(MIME_BY_EXTENSION.values());

function parserMime(target: DocumentParseTarget): string | undefined {
  const mime = target.mimeType.split(';', 1)[0].trim().toLowerCase();

  if (SUPPORTED_MIME_TYPES.has(mime)) {
    return mime;
  }

  // Extension fallback is for missing or generic transport metadata. An
  // explicit, incompatible media type must not acquire a new parser.
  if (!['', 'application', 'application/octet-stream', 'binary/octet-stream'].includes(mime)) {
    return undefined;
  }

  return MIME_BY_EXTENSION.get(extname(target.filename).toLowerCase());
}

/**
 * How long one parse request may take end to end. The sidecar converts one
 * document at a time and gives each 120 s (parser_worker.py), so this leaves
 * room to wait behind a couple of slow ones. Without it the call ended only on
 * undici's default 300 s header timeout, and not at all while a response body
 * trickled in.
 */
export const PARSER_REQUEST_TIMEOUT_MS = 5 * 60_000;

/**
 * Answers about the document itself: too large or an archive that inflates too
 * far (413), a type the parser does not read (415), a conversion that failed or
 * ran out of memory (422) or out of time (504). Retrying sends the same bytes
 * for the same answer.
 */
const DOCUMENT_REFUSED_STATUSES = new Set([413, 415, 422, 504]);

/**
 * The bytes as a Blob part. A Blob takes only bytes over a plain ArrayBuffer.
 * Bytes from a file read or a Buffer already are, so they pass through
 * uncopied. Bytes over a SharedArrayBuffer are copied.
 */
function blobBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
}

@Injectable()
export class MarkItDownExtractor implements DocumentExtractor {
  readonly key = 'markitdown';

  constructor(private readonly logger: LoggerService) {
    this.logger.setContext(MarkItDownExtractor.name);
  }

  supports(target: DocumentParseTarget): boolean {
    return parserMime(target) != null;
  }

  async parse(input: DocumentParseRequest): Promise<ParsedDocument> {
    const url = `${config.services.parser.host}/parse`;
    const mimeType = parserMime(input);
    if (!mimeType) {
      throw new UnparseableDocumentError('Unsupported document type');
    }

    const form = new FormData();

    form.append('file', new Blob([blobBytes(input.fileBytes)], { type: mimeType }), input.filename);
    form.append('mime_type', mimeType);

    const response = await fetch(url, {
      method: 'POST',
      headers: parserAuthHeaders(),
      body: form,
      signal: AbortSignal.timeout(PARSER_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const reason = parserFailure(response.status, response.headers.get('X-Parser-Reason'));
      const message = `Parser service returned ${response.status} (${reason})`;

      // Error bodies can contain document text or a converter exception.
      await response.body?.cancel().catch(() => undefined);

      throw DOCUMENT_REFUSED_STATUSES.has(response.status)
        ? new UnparseableDocumentError(message)
        : new Error(message);
    }

    this.logger.log('Parsed document via MarkItDown', {
      mimeType: input.mimeType,
      bytes: input.fileBytes.byteLength,
    });

    return response.json() as Promise<ParsedDocument>;
  }
}
