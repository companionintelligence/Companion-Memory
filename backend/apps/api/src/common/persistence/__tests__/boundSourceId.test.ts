import { createHash } from 'node:crypto';

import { boundSourceId, MAX_SOURCE_ID_BYTES } from '../boundSourceId';

describe('boundSourceId', () => {
  const longId = `visit:1749556800123:https://example.com/redirect?state=${'abc123'.repeat(700)}`;

  it('leaves an id as written up to the limit, counted in bytes', () => {
    const ascii = 'a'.repeat(MAX_SOURCE_ID_BYTES);
    const accented = 'é'.repeat(MAX_SOURCE_ID_BYTES / 2);

    expect(boundSourceId(ascii)).toBe(ascii);
    expect(boundSourceId(accented)).toBe(accented);
    expect(boundSourceId(`${ascii}a`)).not.toBe(`${ascii}a`);
    expect(boundSourceId(`${accented}é`)).not.toBe(`${accented}é`);
  });

  it('keeps the start of a longer id and ends it in a digest of the whole', () => {
    const bounded = boundSourceId(longId);

    expect(bounded).toBe(
      `${longId.slice(0, 200)}#sha256:${createHash('sha256').update(longId).digest('hex')}`,
    );
    expect(boundSourceId(bounded)).toBe(bounded);
    // Two ids that differ only far past the readable part stay two rows.
    expect(boundSourceId(`${longId}x`)).not.toBe(bounded);
  });

  it('never ends the readable part on half a surrogate pair', () => {
    const id = `${'a'.repeat(199)}${'\u{1F600}'.repeat(800)}`;

    expect(boundSourceId(id).startsWith(`${'a'.repeat(199)}#sha256:`)).toBe(true);
  });
});
