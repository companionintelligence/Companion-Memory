/* Google Location History (Legacy Takeout) MVP
   Recognizes directory containing Records.json and parses minimal location points.
*/
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { streamJsonArrayItems } from './_json_array_stream';
import type { FileImporter, DirEntry, Recognition } from './registry';
import { registerDataSource } from './registry';
import type { ImportParams, Graph } from './timeline';
import { timeframeContains } from './timeline';

type GoogleLocationOptions = Record<string, never>;

// The current Takeout names the file Records.json; the 2018-2019 exports name it Location History.json. Both hold
// the same {"locations": [...]} shape.
const LOCATION_FILE_NAMES = ['Records.json', 'Location History.json'];

async function findLocationFile(dir: string): Promise<string | undefined> {
  for (const name of LOCATION_FILE_NAMES) {
    try {
      if ((await stat(path.join(dir, name))).isFile()) {
        return path.join(dir, name);
      }
    } catch {
      /* not this name */
    }
  }

  return undefined;
}

interface LegacyLocationRaw {
  latitudeE7?: number;
  longitudeE7?: number;
  accuracy?: number;
  altitude?: number;
  timestamp?: string | number;
  timestampMs?: string;
}

export class GoogleLocationFileImporter implements FileImporter {
  async recognize(_ctx: unknown, entry: DirEntry): Promise<Recognition> {
    const base = entry.fullPath || entry.fsRoot || entry.filename;
    if (!base) {
      return { confidence: 0 };
    }

    try {
      if ((await stat(base)).isDirectory()) {
        const hasRecords = (await findLocationFile(base)) !== undefined;

        if (hasRecords) {
          // heuristic similar to Go: folder name contains "Location History" + file present
          const name = path.basename(base);
          if (/location history/i.test(name)) {
            return { confidence: 0.95 };
          }

          return { confidence: 0.8 };
        }
      }
    } catch {
      /* ignore */
    }

    return { confidence: 0 };
  }

  async fileImport(_ctx: unknown, entry: DirEntry, params: ImportParams): Promise<void> {
    const root = entry.fullPath || entry.fsRoot || entry.filename;
    if (!root) {
      return;
    }

    const recPath = await findLocationFile(root);
    if (!recPath) {
      return;
    }

    // The file is read as a stream, one location at a time. Reading it whole into a string fails above about
    // 512 MB ("Invalid string length"), and a Timeline Takeout's Records.json is often larger than that.
    // U-22: report what was READ, not just what survived. Every element below either pushes or drops, and
    // `consumed` is counted per element so the denominator is the real one even for a file that is cut short.
    let idx = 0;
    try {
      for await (const raw of streamJsonArrayItems(recPath, 'locations', {
        onMalformed: () => params.pipeline.drop?.('malformed_entry'),
      })) {
        params.pipeline.consumed?.(1);
        const loc = (raw ?? {}) as LegacyLocationRaw;
        // Only divide a coordinate that's actually present — a missing axis must
        // stay missing, not become 0 (which would plant the point on null island).
        const lat = loc.latitudeE7 !== undefined ? loc.latitudeE7 / 1e7 : undefined;
        const lon = loc.longitudeE7 !== undefined ? loc.longitudeE7 / 1e7 : undefined;
        // timestamp field variations
        let ts: Date | undefined;
        if (typeof loc.timestamp === 'number') {
          const d = new Date(loc.timestamp);
          if (!isNaN(d.getTime())) {
            ts = d;
          } // ms epoch
        } else if (typeof loc.timestamp === 'string' && loc.timestamp.trim()) {
          // Newer legacy Records.json uses an ISO 8601 string; older numeric-epoch
          // strings still parse as a number.
          const num = Number(loc.timestamp);
          const d = Number.isFinite(num) ? new Date(num) : new Date(loc.timestamp);
          if (!isNaN(d.getTime())) {
            ts = d;
          }
        }

        if (!ts && loc.timestampMs) {
          const num = Number(loc.timestampMs);
          if (!isNaN(num)) {
            ts = new Date(num);
          }
        }

        if (!timeframeContains(params.timeframe, ts)) {
          params.pipeline.drop?.('outside_timeframe');
          continue;
        }

        // Need both axes; (0,0) is null island, not a real fix.
        if (lat === undefined || lon === undefined || (lat === 0 && lon === 0)) {
          params.pipeline.drop?.('position_without_fix');
          continue;
        }

        // Per-file ordinal (only consumed by pushed rows) keeps bit-identical
        // timestamp+coord stationary samples distinct, so they don't collapse on the dedup hash.
        const item = {
          id: `google_location:${ts ? ts.toISOString() : 'nots'}:${lat},${lon}:${idx++}`,
          classification: 'location',
          timestamp: ts,
          location: { latitude: lat, longitude: lon },
          // No `Title`/`Name`: a Records.json fix has no name, and this parser
          // used to invent one — `Location ${lat}, ${lon}` — so the item would
          // not be titled by the synthetic `location.txt` filename. That title
          // was never rendered: a raw GPS `location.fix` routes to `position`
          // ONLY (destinationsFor in push/canonical.ts — it leaves the events
          // timeline entirely), so the string's single effect was to land in
          // `ci.position.name`, where a coordinate pair is not a place name. A
          // position with NO name is precisely what makes the row a candidate
          // for the reverse-geocoder to fill with a real one. Same shape gpx
          // already follows: emit `Name` only when the source actually carries
          // one.
          metadata: {
            Accuracy: loc.accuracy,
            Altitude: loc.altitude,
          },
          content: { filename: 'location.txt', data: async () => Buffer.from('') },
        };
        const g: Graph = { item };
        params.pipeline.push(g);
      }
    } catch (e) {
      // An unreadable or truncated file must show up in the run, not only in the log: without a drop the run
      // reconciles at 0 = 0 + 0 and looks like a file with nothing in it.
      params.log?.('error', 'read location file failed', {
        error: (e as Error).message,
        file: path.basename(recPath),
      });
      params.pipeline.drop?.('unreadable_file');
    }
  }
}

registerDataSource({
  name: 'google_location',
  title: 'Google Location History (Legacy)',
  icon: 'google_location.svg',
  description: 'Legacy Takeout Records.json parser (MVP)',
  newOptions: () => ({}) as GoogleLocationOptions,
  newFileImporter: () => new GoogleLocationFileImporter(),
});
