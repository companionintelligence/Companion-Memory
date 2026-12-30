import { toFileTextCoverage } from '../fileTextCoverage';

const row = {
  fileId: 'doc',
  status: 'failed',
  error: null,
  previouslyChunked: false,
  hasObject: true,
  chunks: 0,
  textIndexed: 0,
  withoutTerms: 0,
  embedded: 0,
  mobileIndexed: 0,
};

describe('file text coverage', () => {
  it.each([
    ['Parser service returned 422 (encoding)', 'encoding'],
    ['Parser service returned 422 (unknown)', 'conversion_failed'],
    ['Parser service returned 422: converter raised MemoryError', 'memory_limit'],
    ['Parser service returned 422: the document needs more memory than the parser allows', 'memory_limit'],
    [
      'Parser service returned 422: the parser process exited while converting (out of memory or crashed)',
      'worker_exit',
    ],
    ['Parser service returned 422: UnicodeDecodeError', 'encoding'],
    ['Parser service returned 422: encrypted', 'encrypted'],
    ['Parser service returned 413 (archive_limit)', 'archive_limit'],
    ['Parser service returned 504: timeout', 'timeout'],
    ['File is 125000000 bytes; the parser reads at most 100000000', 'upload_limit'],
    ['private database error with an internal URL', 'failed'],
  ])('sends only a reason code for legacy and current failures (%s)', (error, reason) => {
    const result = toFileTextCoverage({ ...row, error });

    expect(result.reason).toBe(reason);
    expect(result).not.toHaveProperty('error');
    expect(result).not.toHaveProperty('hasObject');
  });

  it.each(['index_queue_pending', 'index_queue_failed'])('preserves extracted counts during %s', (reason) => {
    const result = toFileTextCoverage({
      ...row,
      error: reason,
      status: 'completed',
      chunks: 33,
      embedded: 32,
    });

    expect(result).toMatchObject({ status: 'completed', reason, chunks: 33, embedded: 32 });
  });

  it('distinguishes no text, missing passages and a missing original', () => {
    const empty = { ...row, status: 'completed' };

    expect(toFileTextCoverage(empty).reason).toBe('no_text');
    expect(toFileTextCoverage({ ...empty, previouslyChunked: true }).reason).toBe('chunks_missing');
    expect(toFileTextCoverage({ ...empty, chunks: 1 }).reason).toBeNull();
    expect(toFileTextCoverage({ ...row, status: 'skipped', hasObject: false }).reason).toBe('no_original');
    expect(toFileTextCoverage({ ...row, status: 'processing' }).reason).toBeNull();
  });
});
