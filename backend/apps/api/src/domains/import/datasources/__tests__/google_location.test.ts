import fs from 'node:fs';
import os from 'node:os';
import path from 'path';

import { dropReasonFor } from '../../telemetry/dropReasons';
import { GoogleLocationFileImporter } from '../google_location';
import type { ImportParams } from '../timeline';

import type { EmittedGraph } from './support/emitted';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');

// Write a throwaway Location History dir with the given location records.
function tmpRecords(locations: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gloc-'));
  fs.writeFileSync(path.join(dir, 'Records.json'), JSON.stringify({ locations }));

  return dir;
}

async function importRecords(locations: unknown[]) {
  const dir = tmpRecords(locations);
  const fi = new GoogleLocationFileImporter();
  const pipeline: EmittedGraph[] = [];
  await fi.fileImport({}, { filename: path.basename(dir), fullPath: dir }, {
    pipeline,
    timeframe: {},
    log: () => {},
  } as unknown as ImportParams);

  return pipeline.filter((p) => p.item);
}

describe('Google Location History (Legacy) MVP', () => {
  it('recognizes directory with Records.json', async () => {
    const dir = path.join(FIXTURES_DIR, 'google-location-legacy');
    const fi = new GoogleLocationFileImporter();
    const rec = await fi.recognize({}, { filename: path.basename(dir), fullPath: dir });
    expect(rec.confidence).toBeGreaterThan(0.7);
  });
  it('imports single location', async () => {
    const dir = path.join(FIXTURES_DIR, 'google-location-legacy');
    const fi = new GoogleLocationFileImporter();
    const pipeline: EmittedGraph[] = [];
    await fi.fileImport({}, { filename: path.basename(dir), fullPath: dir }, {
      pipeline,
      timeframe: {},
      log: () => {},
    } as unknown as ImportParams);
    const items = pipeline.filter((p) => p.item);
    expect(items.length).toBe(1);
    expect(items[0].item.location!.latitude).toBeCloseTo(37.4221234, 6);
  });

  it('parses an ISO-8601 string timestamp (newer legacy format)', async () => {
    const items = await importRecords([
      { latitudeE7: 374221234, longitudeE7: -1220839876, timestamp: '2024-11-02T00:26:40Z' },
    ]);
    expect(items.length).toBe(1);
    expect(items[0].item.timestamp instanceof Date).toBe(true);
    expect(items[0].item.timestamp!.toISOString()).toBe('2024-11-02T00:26:40.000Z');
  });

  it('skips a record missing one coordinate axis (no null-island fallback)', async () => {
    const items = await importRecords([
      { latitudeE7: 374221234, timestampMs: '1730500000000' }, // no longitude
    ]);
    expect(items.length).toBe(0);
  });

  it('skips a (0,0) null-island record', async () => {
    const items = await importRecords([{ latitudeE7: 0, longitudeE7: 0, timestampMs: '1730500000000' }]);
    expect(items.length).toBe(0);
  });

  it('does not invent a name for a fix that has none', async () => {
    // This parser used to stamp `Title: 'Location 37.42212, -122.08399'` so the
    // item would not be titled by the synthetic `location.txt` filename. That
    // title is never rendered: a raw-GPS `location.fix` routes to `position`
    // ONLY (destinationsFor), so the string's single effect was landing in
    // `ci.position.name` — a coordinate pair where a place name belongs, which
    // then reads as "already named" in the Places view. A fix with NO name is
    // what makes the row a reverse-geocode candidate.
    const items = await importRecords([
      { latitudeE7: 374221234, longitudeE7: -1220839876, timestamp: '2024-11-02T00:26:40Z' },
    ]);
    expect(items.length).toBe(1);
    expect(items[0].item.metadata.Title).toBeUndefined();
    expect(items[0].item.metadata.Name).toBeUndefined();
    // The geometry is still there — only the fabricated label is gone.
    expect(items[0].item.location).toEqual({ latitude: 37.4221234, longitude: -122.0839876 });
  });

  it('keeps duplicate timestamp+coord stationary samples distinct (no dedup collapse)', async () => {
    // Two bit-identical fixes (same timestamp, same lat/lon) would collapse to one
    // row on the dedup hash without a stable per-record id.
    const dup = { latitudeE7: 374221234, longitudeE7: -1220839876, timestamp: '2024-11-02T00:26:40Z' };
    const items = await importRecords([dup, dup]);
    expect(items.length).toBe(2);
    const ids = items.map((p) => p.item.id!);
    expect(ids.every((id) => !!id)).toBe(true); // every id truthy
    expect(new Set(ids).size).toBe(items.length); // all ids unique

    // Re-importing the same export yields identical ids (idempotent).
    const again = await importRecords([dup, dup]);
    expect(again.map((p) => p.item.id!)).toEqual(ids);
  });
});

describe('Google Location History: older file name and unreadable files', () => {
  function dirWith(fileName: string, text: string, dirName = 'Location History'): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gloc-'));
    const dir = path.join(root, dirName);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, fileName), text);

    return dir;
  }

  function ledgerParams() {
    const ledger = { produced: 0, consumed: 0, drops: {} as Record<string, number> };
    const pipeline = {
      push: (g: EmittedGraph) => {
        if (g.item) {
          ledger.produced += 1;
        }
      },
      drop: (reason: string) => {
        ledger.drops[reason] = (ledger.drops[reason] ?? 0) + 1;
      },
      consumed: (n: number) => {
        ledger.consumed += n;
      },
    };

    return { ledger, params: { pipeline, timeframe: {}, log: () => {} } as unknown as ImportParams };
  }

  const fix = (n: number) => ({
    latitudeE7: 374221234 + n,
    longitudeE7: -1220839876,
    timestampMs: String(1730500000000 + n),
  });

  it('recognizes and imports the 2018-2019 name, Location History.json', async () => {
    const dir = dirWith('Location History.json', JSON.stringify({ locations: [fix(1), fix(2)] }));
    const fi = new GoogleLocationFileImporter();
    expect(
      (await fi.recognize({}, { filename: path.basename(dir), fullPath: dir })).confidence,
    ).toBeGreaterThan(0.9);
    const { ledger, params } = ledgerParams();
    await fi.fileImport({}, { filename: path.basename(dir), fullPath: dir }, params);
    expect(ledger).toEqual({ produced: 2, consumed: 2, drops: {} });
  });

  it('counts every location it read, and what it drops, against the same total', async () => {
    const dir = dirWith('Records.json', JSON.stringify({ locations: [fix(1), { latitudeE7: 5 }, fix(3)] }));
    const { ledger, params } = ledgerParams();
    await new GoogleLocationFileImporter().fileImport({}, { filename: 'x', fullPath: dir }, params);
    expect(ledger).toEqual({ produced: 2, consumed: 3, drops: { position_without_fix: 1 } });
  });

  it('keeps what it read from a truncated file and reports the file as unreadable', async () => {
    const whole = JSON.stringify({ locations: [fix(1), fix(2), fix(3)] });
    const dir = dirWith('Records.json', whole.slice(0, whole.length - 40));
    const { ledger, params } = ledgerParams();
    await new GoogleLocationFileImporter().fileImport({}, { filename: 'x', fullPath: dir }, params);
    expect(ledger.produced).toBe(2);
    expect(ledger.consumed).toBe(2);
    expect(ledger.drops).toEqual({ unreadable_file: 1 });
    expect(dropReasonFor('unreadable_file')).toBe('unreadable_source');
  });

  it('reports a file that is not JSON at all instead of looking like an empty one', async () => {
    const dir = dirWith('Records.json', '{"locations": [ not json');
    const { ledger, params } = ledgerParams();
    await new GoogleLocationFileImporter().fileImport({}, { filename: 'x', fullPath: dir }, params);
    expect(ledger.produced).toBe(0);
    expect(ledger.drops.unreadable_file).toBe(1);
  });
});
