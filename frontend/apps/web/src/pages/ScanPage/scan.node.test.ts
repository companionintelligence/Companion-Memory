import { describe, it, expect } from 'vitest';

import { MAX_BYTES, movePage, scanName, validateScan } from './scan';

describe('document assembly', () => {
  it('moves pages without changing the original list', () => {
    const pages = ['1', '2', '3'];
    expect(movePage(pages, 0, 2)).toEqual(['2', '3', '1']);
    expect(movePage(pages, -1, 1)).toEqual(pages);
    expect(movePage(pages, 1, 3)).toEqual(pages);
    expect(pages).toEqual(['1', '2', '3']);
  });
  it('keeps the chosen date, ignores path separators and rejects missing or unsafe names', () => {
    expect(scanName('../Acme / Binder.pdf', 'Home', '2024-02-29')).toBe(
      '2024-02-29 - Home - Acme Binder.pdf',
    );
    expect(scanName('home.pdf', 'Home', '')).toBe('Home - home.pdf');
    expect(scanName('..', 'Home', '')).toBeNull();
    expect(scanName('Invoice', 'Home', '2025-02-29')).toBeNull();
    expect(scanName('a', '../', '')).toBeNull();
    expect(scanName('水'.repeat(80), 'Document', '')).toBeNull();
  });
  it('keeps an unrecognized page and rejects inconsistent or oversized handoffs', () => {
    const base = {
      file: new File(['doc'], 'paper.pdf', { type: 'application/pdf' }),
      pageCount: 1,
      recognizedPages: 0,
    };
    expect(() => validateScan(base)).not.toThrow();
    for (const delta of [
      { pageCount: 0 },
      { pageCount: 13 },
      { recognizedPages: 2 },
      { recognizedPages: -1 },
      { file: { size: MAX_BYTES + 1, type: 'application/pdf' } as File },
    ]) {
      expect(() => validateScan({ ...base, ...delta })).toThrow();
    }
  });
});
