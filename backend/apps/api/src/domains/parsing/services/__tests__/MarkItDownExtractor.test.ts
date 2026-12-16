import { UnparseableDocumentError } from '../DocumentExtractor';
import { MarkItDownExtractor, PARSER_REQUEST_TIMEOUT_MS } from '../MarkItDownExtractor';

function extractor(): MarkItDownExtractor {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new MarkItDownExtractor({ setContext: jest.fn(), log: jest.fn() } as any);
}

const request = { fileBytes: new Uint8Array([1, 2, 3]), mimeType: 'application/pdf', filename: 'a.pdf' };

describe('MarkItDownExtractor', () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  it.each([
    ['application/octet-stream', 'report.PDF', 'application/pdf'],
    ['application', 'notes.md', 'text/markdown'],
    ['text/plain; charset=UTF-8', 'unknown', 'text/plain'],
  ])('sends the supported type for %s and %s in both form fields', async (mimeType, filename, expected) => {
    const input = { ...request, mimeType, filename };
    const fetchMock = jest.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify({ sections: [], warnings: [] })),
    );
    global.fetch = fetchMock;
    expect(extractor().supports(input)).toBe(true);
    await extractor().parse(input);
    const form = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(form.get('mime_type')).toBe(expected);
    expect(form.get('file')).toMatchObject({ type: expected, name: filename });
  });

  it.each([
    ['application/octet-stream', 'file.bin'],
    ['image/png', 'file.pdf'],
  ])('rejects %s and %s before sending any bytes', async (mimeType, filename) => {
    const input = { ...request, mimeType, filename };
    global.fetch = jest.fn();
    expect(extractor().supports(input)).toBe(false);
    await expect(extractor().parse(input)).rejects.toBeInstanceOf(UnparseableDocumentError);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('bounds the whole request with a timeout', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({ sections: [], warnings: [] })));
    global.fetch = fetchMock as unknown as typeof fetch;

    await extractor().parse(request);

    expect(timeout).toHaveBeenCalledWith(PARSER_REQUEST_TIMEOUT_MS);
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({
      signal: timeout.mock.results[0].value,
    });
  });

  it.each([413, 415, 422, 504])('reports a %i as a document the parser refused', async (status) => {
    global.fetch = jest.fn(async () => new Response('no', { status })) as unknown as typeof fetch;

    await expect(extractor().parse(request)).rejects.toBeInstanceOf(UnparseableDocumentError);
  });

  it.each([
    [422, 'memory_limit', 'memory_limit'],
    [422, 'encoding', 'encoding'],
    [422, 'encrypted', 'encrypted'],
    [422, 'file name from upstream', 'conversion_failed'],
    [422, 'no_text', 'conversion_failed'],
    [413, 'archive_limit', 'archive_limit'],
    [415, 'memory_limit', 'unsupported_type'],
    [504, null, 'timeout'],
    [503, 'memory_limit', 'service_error'],
  ] as const)('keeps only an allowed reason for %i and %s', async (status, header, reason) => {
    global.fetch = jest.fn(
      async () =>
        new Response('private words in a document', {
          status,
          headers: header ? { 'X-Parser-Reason': header } : {},
        }),
    ) as unknown as typeof fetch;

    await expect(extractor().parse(request)).rejects.toThrow(
      new Error(`Parser service returned ${status} (${reason})`),
    );
  });

  it.each([500, 502, 503])('leaves a %i retryable', async (status) => {
    global.fetch = jest.fn(async () => new Response('down', { status })) as unknown as typeof fetch;

    const error = await extractor()
      .parse(request)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnparseableDocumentError);
  });
});
