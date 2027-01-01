import { ForecastAccessService } from '../ForecastAccessService';

describe('Forecast owner controls', () => {
  const rows = new Map<string, Record<string, boolean>>();
  const query = jest.fn(async (_sql: string, [id, patch]: [string, string?]) => {
    const row = rows.get(id);
    if (!row) {
      return [];
    }

    if (patch) {
      Object.assign(row, JSON.parse(patch));
    }

    return [{ preferences: row }];
  });
  const access = new ForecastAccessService({ query } as never);

  beforeEach(() => {
    rows.clear();
    rows.set('a', { training: true, assistant: true });
    rows.set('b', { training: true });
    query.mockClear();
  });

  it('a personal pause stops new forecasts, training and sharing without changing another owner', async () => {
    await access.save('a', { paused: true });
    for (const kind of ['timeline', 'training', 'places', 'metrics', 'assistant'] as const) {
      expect(await access.allows('a', kind)).toBe(false);
    }

    expect(await access.allows('b', 'training')).toBe(true);
    expect(await access.allows('b', 'timeline')).toBe(true);
    expect(await access.allows('b', 'assistant')).toBe(false);
    await access.save('a', { paused: false });
    expect(await access.allows('a', 'assistant')).toBe(true);
  });

  it('uses an explicit opt-in for learning and assistant use and separates optional inputs', async () => {
    rows.set('a', {});
    expect(await access.allows('a', 'training')).toBe(false);
    expect(await access.allows('a', 'assistant')).toBe(false);
    await access.save('a', { places: false });
    expect(await access.allows('a', 'places')).toBe(false);
    expect(await access.allows('a', 'metrics')).toBe(true);
    expect(await access.allows('a', 'timeline')).toBe(true);
  });

  it('does not fall back to a different owner or accept arbitrary settings', async () => {
    await expect(access.preferences('missing')).rejects.toThrow();
    await expect(access.save('a', { userId: 'b' } as never)).rejects.toThrow();
    await expect(access.save('a', { training: 'true' } as never)).rejects.toThrow();
    expect(query).toHaveBeenCalledTimes(1);
  });
});
