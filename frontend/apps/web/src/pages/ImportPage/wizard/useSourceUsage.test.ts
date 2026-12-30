import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ImportRun } from '../useImportApi';

import { creditedSources, useSourceUsage } from './useSourceUsage';

const api = vi.hoisted(() => ({ ready: true, listRuns: vi.fn() }));

vi.mock('../useImportApi', () => ({ useImportApi: () => api }));

/**
 * The crediting rules behind the picker's "imported ✓" — born from a real
 * misfire: an Amazon "All Data Categories.zip" whose lone readme.md detected as
 * `notion` and whose address-book CSV detected as `contact_list`, lighting the
 * Notion and Outlook Contacts tiles for services never imported.
 */
describe('creditedSources', () => {
  it('a declared run credits declared ∩ detected — stray recognitions never escape the card', () => {
    // An Amazon-card drop: amazon-family importers declared; the greedy
    // recognizers still detect notion + contact_list inside.
    expect(
      creditedSources({
        dataSources: ['audible', 'amazon', 'prime_video', 'contact_list', 'notion'],
        declaredSources: ['amazon', 'audible', 'prime_video', 'amazon_music', 'kindle_reading'],
      }),
    ).toEqual(['audible', 'amazon', 'prime_video']);
  });

  it('a bundle declaration credits only the members the archive actually contained', () => {
    // Google card declares every member; this Takeout had no browser history.
    expect(
      creditedSources({
        dataSources: ['google_photos', 'gmail'],
        declaredSources: ['google_photos', 'gmail', 'chromium', 'calendar'],
      }),
    ).toEqual(['google_photos', 'gmail']);
  });

  it('an undeclared run credits only its dominant source (dataSources is most-rows-first)', () => {
    expect(
      creditedSources({
        dataSources: ['audible', 'amazon', 'contact_list', 'notion'],
        declaredSources: null,
      }),
    ).toEqual(['audible']);
  });

  it('treats runs from before the column existed (field absent) as undeclared', () => {
    expect(creditedSources({ dataSources: ['spotify'] })).toEqual(['spotify']);
  });

  it('credits nothing for an undeclared run that detected nothing', () => {
    expect(creditedSources({ dataSources: [], declaredSources: null })).toEqual([]);
  });
});

describe('useSourceUsage', () => {
  function finished(overrides: Partial<ImportRun>): Partial<ImportRun> {
    return { status: 'completed', declaredSources: null, finishedAt: '2026-12-20T10:00:00Z', ...overrides };
  }

  it('dates a source from the runs that saved it, not from an upload that waits for Sync', async () => {
    // The tile says "imported" beside this date. The records of an upload that
    // was only read are not in memory, however it ended.
    api.listRuns.mockResolvedValue([
      finished({ dataSources: ['spotify'], requestedStages: ['unpack', 'parse', 'media', 'push'] }),
      finished({
        status: 'partial',
        dataSources: ['facebook'],
        requestedStages: ['unpack', 'parse', 'media', 'push'],
      }),
      finished({ dataSources: ['strava'], requestedStages: ['unpack', 'parse', 'media'] }),
      finished({
        status: 'partial',
        dataSources: ['instagram'],
        requestedStages: ['unpack', 'parse', 'media'],
      }),
    ]);

    const { result } = renderHook(() => useSourceUsage());

    await waitFor(() => expect(result.current.size).toBeGreaterThan(0));
    expect([...result.current.keys()].sort()).toEqual(['facebook', 'spotify']);
  });
});
