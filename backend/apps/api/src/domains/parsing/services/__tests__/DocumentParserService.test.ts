import { DocumentParserService } from '../DocumentParserService';

describe('DocumentParserService dispatch', () => {
  it('uses the filename for conversion only and keeps it out of logged and rejected diagnostics', async () => {
    const name = 'private-client-name.txt';
    const logger = { setContext: jest.fn(), log: jest.fn() };
    const extractor = { key: 'text', parse: jest.fn() };
    const registry = { resolve: jest.fn().mockReturnValueOnce(extractor) };
    const service = new DocumentParserService(registry as never, logger as never);
    const bytes = new Uint8Array([1]);

    await service.parse(bytes, 'text/plain', name);

    expect(extractor.parse).toHaveBeenCalledWith({
      fileBytes: bytes,
      mimeType: 'text/plain',
      filename: name,
    });
    expect(JSON.stringify(logger.log.mock.calls)).not.toContain(name);
    await expect(service.parse(bytes, 'text/plain', name)).rejects.toThrow(
      /^No document extractor available$/,
    );
  });
});
