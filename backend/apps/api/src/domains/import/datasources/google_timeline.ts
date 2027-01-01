/* Google Timeline, as the phone exports it and as old Takeout archives hold it.

   Since 2024 Google keeps Timeline on the phone, and the Takeout that `google_location` reads no longer has it.
   This reads the three layouts Google has written into visits, travel legs, trip summaries and path points:

   - Android (Settings > Location > Location services > Timeline > Export Timeline data) writes ONE object,
     `{semanticSegments, rawSignals, userLocationProfile}`. Its file name follows the phone's language
     (`Timeline.json`, `Zeitachse.json`, ...), so it is recognized by what it holds, never by name.
   - iPhone (Google Maps > Settings > Personal content > Export Timeline data) writes `location-history.json`: a
     top-level list whose numbers are strings, coordinates `geo:lat,lng`, the place as `placeID`, path points timed
     by `durationMinutesOffsetFromStartTime` and the path segments at the end of the file.
   - Takeout, before the move, wrote `Semantic Location History/<year>/<year>_<MONTH>.json`, each holding
     `timelineObjects` of `placeVisit` and `activitySegment` with E7 coordinates.

   `Records.json` (raw fixes, read by google_location) has none of these keys and is never claimed here.

   What becomes what:
   - a visit is an event of type `visit` at the place, which also donates a position fix (push/canonical.ts);
   - a travel leg is an event of type `travel` with no coordinates of its own, so Memory's map does not get a pin
     per leg. Its ends ride in metadata;
   - a trip summary is an event of type `journey`, placed at its first destination that a visit in the same file
     locates. Google often names the trip's town rather than a place visited there, so a trip none of whose
     destinations a visit locates is placed at its longest stay instead. Home and work never place a trip;
   - a path point is a position fix only, carrying the `ActivityType` of the travel leg it falls in.

   Before anything is emitted, a first pass over the visits collects every place ID Google labels home or work
   anywhere in the file (for Takeout, in any month), with one coordinate each, and the coordinate of every labelled
   visit that has no place ID. Android's `userLocationProfile.frequentPlaces` adds the places it labels `HOME` or
   `WORK`. A visit at one of those places (by place ID, or by coordinate when it has no place ID) is private even
   when Google left it unlabelled: it is titled and named `Home` / `Work` like a labelled one, keeping Google's own
   `SemanticType`, and every private visit carries `PrivatePlace` (`home` or `work`). Private visits are emitted
   before every other record of the file, and the push writes in that order (staged ids are uuid v7 in push order,
   PushStage reads `ORDER BY id` and writes events before positions), so they are in `ci.events` before any
   position or other visit from the file reaches the enrichment pipeline.

   Home and work are NOT written as known places. A known place is what the person confirmed, it holds one home
   and one work with no dates, and an export can be years old: writing Google's guess over the person's answer
   would be wrong more often than right. A visit Google labels home or work is titled `Home` / `Work` instead, and
   that title is also its place name, so the place is known without its coordinates being sent to a geocoder.
*/
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { streamJsonArrayItems } from './_json_array_stream';
import type { DirEntry, FileImporter, Recognition } from './registry';
import { registerDataSource } from './registry';
import { readHead, stripBom } from './sniff';
import type { Graph, ImportParams, ImportPipeline, Item, Metadata } from './timeline';
import { timeframeContains } from './timeline';

type GoogleTimelineOptions = Record<string, never>;

export const GOOGLE_TIMELINE_SOURCE = 'google_timeline';

export type TimelineLayout = 'android' | 'iphone' | 'takeout';

/** How much of a file recognition reads. The keys it looks for sit in the first segment. */
const HEAD_BYTES = 64 * 1024;

/**
 * The longest single segment that is parsed. Real ones are a few kilobytes, and a long path a few hundred; a
 * segment past this is a corrupt file, and holding it would only wait for the process to run out of memory.
 */
export const MAX_SEGMENT_LENGTH = 16 * 1024 * 1024;

/** Limits on what is held between passes. Far past any real export (one leg per trip, a few thousand a year). */
const MAX_ACTIVITY_SPANS = 1_000_000;
const MAX_PLACES = 1_000_000;
const MAX_STAYS = 1_000_000;
const MAX_JOURNEYS = 100_000;
const MAX_DESTINATIONS = 100;

/** Limits on the Takeout folder walk. */
const MAX_YEAR_DIRS = 200;
const MAX_FILES_PER_YEAR = 64;
/** Month files read as one unit from a folder that holds nothing else: twenty years of them. */
const MAX_LOOSE_MONTHS = 240;

/**
 * Android's `userLocationProfile` holds a few frequent places and trips, a few kilobytes. One past this is not
 * that object, and is not read.
 */
const MAX_PROFILE_LENGTH = 1024 * 1024;
const MAX_FREQUENT_PLACES = 1000;
/** How many month files recognition opens before it decides. */
const MAX_SNIFFED_MONTHS = 12;

/** Times outside this range are read as broken, not as history. */
const EARLIEST = Date.UTC(1990, 0, 1);
const LATEST = Date.UTC(2100, 0, 1);

const MONTH_FILE = /^(\d{4})_[^/\\]+\.json$/i;
const YEAR_DIR = /^\d{4}$/;

// ---------------------------------------------------------------------------
// Recognition
// ---------------------------------------------------------------------------

/** Android: the first key is one of the export's three, or the segment list opens near the top. */
const ANDROID_FIRST_KEY = /^\{\s*"(?:semanticSegments|rawSignals|userLocationProfile)"\s*:/;
const ANDROID_SEGMENTS = /"semanticSegments"\s*:\s*\[/;
/** Takeout month file. */
const TAKEOUT_FIRST_KEY = /^\{\s*"timelineObjects"\s*:\s*\[/;
/** iPhone: a top-level list of segments with a start time and one of the keys only this export writes. */
const IPHONE_MARKERS =
  /"(?:topCandidate|timelinePath|timelineMemory|durationMinutesOffsetFromStartTime)"\s*:/;

/** Which layout a file's first bytes show, or null for anything else (including `Records.json`). */
export function layoutFromHead(head: string): TimelineLayout | null {
  const text = stripBom(head).trimStart();

  if (text.startsWith('{')) {
    if (TAKEOUT_FIRST_KEY.test(text)) {
      return 'takeout';
    }

    if (ANDROID_FIRST_KEY.test(text) || (ANDROID_SEGMENTS.test(text) && text.includes('"startTime"'))) {
      return 'android';
    }

    return null;
  }

  if (
    text.startsWith('[') &&
    /^\[\s*\{/.test(text) &&
    text.includes('"startTime"') &&
    IPHONE_MARKERS.test(text)
  ) {
    return 'iphone';
  }

  return null;
}

async function layoutOfFile(filePath: string): Promise<TimelineLayout | null> {
  if (path.extname(filePath).toLowerCase() !== '.json') {
    return null;
  }

  const head = await readHead(filePath, HEAD_BYTES);

  return head == null ? null : layoutFromHead(head);
}

async function entriesOf(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * The Takeout month files under `dir`, when `dir` is a `Semantic Location History` folder: year folders holding
 * `<year>_<month>.json`. Matched by shape, not by the folder's name, which Takeout translates. Only real files
 * and folders are followed; a symlink is neither, so the walk cannot leave the tree it was given.
 */
async function takeoutMonthFiles(dir: string, entries?: Dirent[]): Promise<string[]> {
  const files: string[] = [];
  const years = (entries ?? (await entriesOf(dir)))
    .filter((entry) => entry.isDirectory() && YEAR_DIR.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_YEAR_DIRS);

  for (const year of years) {
    const yearDir = path.join(dir, year.name);
    const months = (await entriesOf(yearDir))
      .filter((entry) => entry.isFile() && MONTH_FILE.exec(entry.name)?.[1] === year.name)
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_FILES_PER_YEAR);
    files.push(...months.map((entry) => path.join(yearDir, entry.name)));
  }

  return files;
}

/**
 * The month files directly in `dir` when they are all it holds (dot files aside): a Takeout year folder taken out
 * of `Semantic Location History`, or month files picked together without their folders. A folder holding anything
 * else is not one unit, so each file in it is left to be recognized on its own.
 */
function looseMonthFiles(dir: string, entries: Dirent[]): string[] {
  const shown = entries.filter((entry) => !entry.name.startsWith('.'));
  if (
    shown.length === 0 ||
    shown.length > MAX_LOOSE_MONTHS ||
    !shown.every((entry) => entry.isFile() && MONTH_FILE.test(entry.name))
  ) {
    return [];
  }

  return shown.map((entry) => path.join(dir, entry.name)).sort((a, b) => a.localeCompare(b));
}

/**
 * The month files a folder is read as: a `Semantic Location History` tree (`tree`), or a folder of loose month
 * files (`loose`). Empty when it is neither.
 */
async function monthFilesOf(dir: string): Promise<{ files: string[]; loose: boolean }> {
  const entries = await entriesOf(dir);
  const tree = await takeoutMonthFiles(dir, entries);

  return tree.length > 0
    ? { files: tree, loose: false }
    : { files: looseMonthFiles(dir, entries), loose: true };
}

// ---------------------------------------------------------------------------
// Normalizing Google's values
// ---------------------------------------------------------------------------

export interface LatLon {
  lat: number;
  lon: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A number, or a string that is one (the iPhone export writes every number as a string). */
export function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());

    return Number.isFinite(parsed) ? parsed : undefined;
  }

  return undefined;
}

function toText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();

    return trimmed === '' ? undefined : trimmed;
  }

  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

function validLatLon(lat: number | undefined, lon: number | undefined): LatLon | undefined {
  if (lat === undefined || lon === undefined) {
    return undefined;
  }

  if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
    return undefined;
  }

  return { lat, lon };
}

/**
 * An E7 coordinate pair. Older Takeout files wrote some values as unsigned 32-bit integers, so a latitude past
 * 90° or a longitude past 180° is wrapped back into range before it is read.
 */
export function fromE7(latE7: unknown, lonE7: unknown): LatLon | undefined {
  let lat = toNumber(latE7);
  let lon = toNumber(lonE7);
  if (lat === undefined || lon === undefined) {
    return undefined;
  }

  if (lat > 900_000_000) {
    lat -= 4_294_967_296;
  }

  if (lon > 1_800_000_000) {
    lon -= 4_294_967_296;
  }

  return validLatLon(lat / 1e7, lon / 1e7);
}

/**
 * A point as the phone exports write it: Android `"38.7139°, -9.1335°"`, iPhone `"geo:38.7139,-9.1335"`, either
 * wrapped as `{latLng}` / `{LatLng}`, or Takeout's `{latitudeE7, longitudeE7}` / `{latE7, lngE7}`.
 */
export function parseLatLng(value: unknown): LatLon | undefined {
  if (typeof value === 'string') {
    const parts = value
      .trim()
      .replace(/^geo:/i, '')
      .replace(/°/g, '')
      .split(',')
      .map((part) => part.trim());
    if (parts.length !== 2) {
      return undefined;
    }

    return validLatLon(toNumber(parts[0]), toNumber(parts[1]));
  }

  if (!isRecord(value)) {
    return undefined;
  }

  if (value.latLng !== undefined || value.LatLng !== undefined) {
    return parseLatLng(value.latLng ?? value.LatLng);
  }

  if (value.latitudeE7 !== undefined || value.longitudeE7 !== undefined) {
    return fromE7(value.latitudeE7, value.longitudeE7);
  }

  if (value.latE7 !== undefined || value.lngE7 !== undefined) {
    return fromE7(value.latE7, value.lngE7);
  }

  return undefined;
}

type TimeRead = { ok: true; date: Date } | { ok: false; missing: boolean };

/** An ISO time, or epoch milliseconds as a number or string (`startTimestampMs`). */
export function parseTime(value: unknown): TimeRead {
  if (value === undefined || value === null || value === '') {
    return { ok: false, missing: true };
  }

  let ms: number | undefined;
  if (typeof value === 'number') {
    ms = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    ms = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  }

  if (ms === undefined || !Number.isFinite(ms) || ms < EARLIEST || ms >= LATEST) {
    return { ok: false, missing: false };
  }

  return { ok: true, date: new Date(ms) };
}

/**
 * Google's place label, lowercase: `INFERRED_HOME` (Android), `Home` (iPhone) and `TYPE_HOME` (Takeout) all
 * become `home`; `SEARCHED_ADDRESS` becomes `searched_address`. Missing becomes `unknown`.
 */
export function normalizeSemanticType(value: unknown): string {
  const text = toText(value);
  if (!text) {
    return 'unknown';
  }

  const snake = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(?:type|inferred)_/, '');

  return snake === '' ? 'unknown' : snake;
}

/** Google's activity type in upper snake case: `in passenger vehicle` (iPhone) becomes `IN_PASSENGER_VEHICLE`. */
export function normalizeActivityType(value: unknown): string {
  const text = toText(value);
  if (!text) {
    return 'UNKNOWN_ACTIVITY_TYPE';
  }

  const snake = text
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  return snake === '' ? 'UNKNOWN_ACTIVITY_TYPE' : snake;
}

const ACTIVITY_LABELS: Record<string, string> = {
  WALKING: 'Walking',
  ON_FOOT: 'Walking',
  RUNNING: 'Running',
  HIKING: 'Hiking',
  CYCLING: 'Cycling',
  ON_BICYCLE: 'Cycling',
  IN_PASSENGER_VEHICLE: 'Driving',
  IN_VEHICLE: 'Driving',
  IN_TAXI: 'Taxi',
  MOTORCYCLING: 'Motorcycling',
  IN_BUS: 'Bus',
  IN_TRAIN: 'Train',
  IN_SUBWAY: 'Subway',
  IN_TRAM: 'Tram',
  IN_FERRY: 'Ferry',
  BOATING: 'Boating',
  SAILING: 'Sailing',
  FLYING: 'Flight',
  SKIING: 'Skiing',
  UNKNOWN_ACTIVITY_TYPE: 'Travel',
};

/** A travel event's title: "Walking, 1.2 km". */
export function travelTitle(activityType: string, distanceMeters: number | undefined): string {
  const label =
    ACTIVITY_LABELS[activityType] ??
    activityType.charAt(0) + activityType.slice(1).toLowerCase().replace(/_/g, ' ');
  if (distanceMeters === undefined || distanceMeters <= 0) {
    return label;
  }

  const distance =
    distanceMeters < 1000
      ? `${Math.round(distanceMeters)} m`
      : `${Number((distanceMeters / 1000).toFixed(1))} km`;

  return `${label}, ${distance}`;
}

/** What a visit Google labels home or work is called, title and place name both. */
const LABELLED_PLACES: Record<string, string> = { home: 'Home', work: 'Work' };

/** An Android or iPhone visit's place ID, label and place, without its times. */
function phoneVisitKey(visit: Record<string, unknown>): VisitKey {
  const top = isRecord(visit.topCandidate) ? visit.topCandidate : {};
  const placeId = toText(top.placeId ?? top.placeID);
  const coords = parseLatLng(top.placeLocation);

  return {
    semanticType: normalizeSemanticType(top.semanticType),
    ...(placeId ? { placeId } : {}),
    ...(coords ? { coords } : {}),
  };
}

/** The same for a Takeout `placeVisit` or child visit. */
function takeoutVisitKey(visit: Record<string, unknown>): VisitKey {
  const location = isRecord(visit.location) ? visit.location : {};
  const placeId = toText(location.placeId);
  const coords = parseLatLng(location) ?? fromE7(visit.centerLatE7, visit.centerLngE7);

  return {
    semanticType: normalizeSemanticType(location.semanticType),
    ...(placeId ? { placeId } : {}),
    ...(coords ? { coords } : {}),
  };
}

/** A point to about 10 cm, so a place's E7 and degree spellings meet. */
function coordsKey(coords: LatLon): string {
  return `${coords.lat.toFixed(6)},${coords.lon.toFixed(6)}`;
}

/** The reader's passes over a file, in order: see `TimelineReader.readAll`. */
type Pass = 'scan' | 'private' | 'first' | 'paths';

// ---------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------

interface ActivitySpan {
  start: number;
  end: number;
  activityType: string;
}

/** What a place ID resolves to: where the first visit to it was, and whether any visit there was home or work. */
interface KnownPlace {
  coords: LatLon;
  homeOrWork: boolean;
}

/** A place Google labels home or work somewhere in the file: how often each, and one coordinate. */
interface PrivatePlace {
  home: number;
  work: number;
  coords?: LatLon;
}

/** What decides whether a visit is private, read before its times. */
interface VisitKey {
  placeId?: string;
  semanticType: string;
  coords?: LatLon;
}

/** A located visit with an end, kept for placing trip summaries by time. */
interface Stay {
  start: number;
  end: number;
  coords: LatLon;
  homeOrWork: boolean;
  placeId?: string;
}

interface PendingJourney {
  start: Date;
  end?: Date;
  placeIds: string[];
  distanceFromOriginKms?: number;
}

interface VisitFields {
  start: Date;
  end?: Date;
  coords?: LatLon;
  placeId?: string;
  /** Normalized, as `normalizeSemanticType` gives it. */
  semanticType: string;
  probability?: number;
  name?: string;
  address?: string;
}

interface TravelFields {
  start: Date;
  end?: Date;
  activityType: string;
  distanceMeters?: number;
  from?: LatLon;
  to?: LatLon;
  probability?: number;
}

interface PointFields {
  time: Date;
  coords: LatLon;
  accuracy?: number;
  altitude?: number;
  speed?: number;
}

/**
 * One import's reading state. Which places are home or work is only known once every visit has been read, and
 * those visits have to be emitted before anything else, so every file is first read for those places (`scan`) and
 * then for the visits at them (`private`). The Android and iPhone files interleave path segments with the legs they
 * belong to (a path can come before its leg, and the iPhone file puts every path at the end), so a point's activity
 * is only known once every leg has been read: each file is then read once for the other visits, legs and trip
 * summaries (`first`) and once more for points (`paths`). `_json_array_stream` reads one array per pass, and the
 * Android object holds two, so its `rawSignals` get a pass of their own, before the points. Beyond one segment, what
 * is held between passes is small and capped: leg spans, place IDs (the private ones with one coordinate each),
 * visit stays and trip summaries.
 */
class TimelineReader {
  private readonly spans: ActivitySpan[] = [];

  private spansSorted = true;

  private readonly places = new Map<string, KnownPlace>();

  /** Places Google labels home or work, by place ID. Filled by the scan pass, before anything is emitted. */
  private readonly privatePlaces = new Map<string, PrivatePlace>();

  /** The same places by their coordinate, for a visit that carries no place ID. */
  private readonly privateCoords = new Map<string, PrivatePlace>();

  private readonly stays: Stay[] = [];

  private staysSorted = true;

  private readonly journeys: PendingJourney[] = [];

  private readonly counts = { visits: 0, activities: 0, trip_summaries: 0, points: 0 };

  private first: number | undefined;

  private last: number | undefined;

  constructor(private readonly params: ImportParams) {}

  private get pipeline(): ImportPipeline {
    return this.params.pipeline;
  }

  private drop(reason: string): void {
    this.pipeline.consumed?.(1);
    this.pipeline.drop?.(reason);
  }

  private push(item: Item): void {
    this.pipeline.consumed?.(1);
    const graph: Graph = { item };
    this.pipeline.push(graph);
  }

  private seen(date: Date): void {
    const ms = date.getTime();
    this.first = this.first === undefined || ms < this.first ? ms : this.first;
    this.last = this.last === undefined || ms > this.last ? ms : this.last;
  }

  /** The start time of a segment, or undefined after counting it as dropped. */
  private startOf(value: unknown): Date | undefined {
    const read = parseTime(value);
    if (read.ok) {
      this.seen(read.date);

      return read.date;
    }

    if (read.missing) {
      this.drop('segment_without_time');
    } else {
      this.drop('invalid_timestamp');
    }

    return undefined;
  }

  /** An end time at or after `start`, or undefined. */
  private endOf(value: unknown, start: Date): Date | undefined {
    const read = parseTime(value);
    if (!read.ok || read.date.getTime() < start.getTime()) {
      return undefined;
    }

    this.seen(read.date);

    return read.date;
  }

  private inTimeframe(date: Date): boolean {
    if (timeframeContains(this.params.timeframe, date)) {
      return true;
    }

    this.drop('outside_timeframe');

    return false;
  }

  // --- what each record becomes -------------------------------------------

  /** Scan pass: a place Google labels home or work here is private for the whole file. */
  private scanVisit(key: VisitKey): void {
    const label = LABELLED_PLACES[key.semanticType];
    if (!label) {
      return;
    }

    if (!key.placeId) {
      // A labelled visit with no place ID still names its coordinate, for the other visits there that carry no
      // place ID either.
      if (!key.coords) {
        return;
      }

      const coordKey = coordsKey(key.coords);
      let byCoords = this.privateCoords.get(coordKey);
      if (!byCoords) {
        if (this.privateCoords.size >= MAX_PLACES) {
          return;
        }

        byCoords = { home: 0, work: 0, coords: key.coords };
        this.privateCoords.set(coordKey, byCoords);
      }

      if (label === 'Home') {
        byCoords.home++;
      } else {
        byCoords.work++;
      }

      return;
    }

    let place = this.privatePlaces.get(key.placeId);
    if (!place) {
      if (this.privatePlaces.size >= MAX_PLACES) {
        return;
      }

      place = { home: 0, work: 0 };
      this.privatePlaces.set(key.placeId, place);
    }

    if (label === 'Home') {
      place.home++;
    } else {
      place.work++;
    }

    if (key.coords && !place.coords) {
      place.coords = key.coords;
      if (this.privateCoords.size < MAX_PLACES) {
        this.privateCoords.set(coordsKey(key.coords), place);
      }
    }
  }

  /**
   * `Home` or `Work` for a private visit: Google's own label, or for an unlabelled visit the label Google gives its
   * place elsewhere in the file (the more frequent one, home on a tie). A visit with no place ID is matched by its
   * coordinate instead.
   */
  private labelFor(key: VisitKey): string | undefined {
    const own = LABELLED_PLACES[key.semanticType];
    if (own) {
      return own;
    }

    const place = key.placeId
      ? this.privatePlaces.get(key.placeId)
      : key.coords
        ? this.privateCoords.get(coordsKey(key.coords))
        : undefined;

    return place ? (place.home >= place.work ? 'Home' : 'Work') : undefined;
  }

  private isPrivate(key: VisitKey): boolean {
    return this.labelFor(key) !== undefined;
  }

  /** Keeps what a trip summary needs to be placed: the place a visit's ID names, and the visit's stay. */
  private remember(fields: VisitFields, homeOrWork: boolean): void {
    if (!fields.coords) {
      return;
    }

    if (fields.placeId) {
      const known = this.places.get(fields.placeId);
      if (known) {
        known.homeOrWork ||= homeOrWork;
      } else if (this.places.size < MAX_PLACES) {
        this.places.set(fields.placeId, { coords: fields.coords, homeOrWork });
      }
    }

    if (fields.end && this.stays.length < MAX_STAYS) {
      const stay: Stay = {
        start: fields.start.getTime(),
        end: fields.end.getTime(),
        coords: fields.coords,
        homeOrWork,
        ...(fields.placeId ? { placeId: fields.placeId } : {}),
      };
      const previous = this.stays[this.stays.length - 1];
      if (previous && previous.start > stay.start) {
        this.staysSorted = false;
      }

      this.stays.push(stay);
    }
  }

  private visit(fields: VisitFields): void {
    this.counts.visits++;
    const semanticType = fields.semanticType;
    const label = this.labelFor(fields);
    this.remember(fields, label !== undefined);

    if (!this.inTimeframe(fields.start)) {
      return;
    }

    const metadata: Metadata = { SemanticType: semanticType };
    if (fields.placeId) {
      metadata.PlaceId = fields.placeId;
    }

    if (fields.probability !== undefined) {
      metadata.Probability = fields.probability;
    }

    if (label) {
      // Which of the two it is, for whatever keeps private places out of lookups: set on every private visit,
      // including those Google left unlabelled, whose `SemanticType` stays as Google wrote it.
      metadata.PrivatePlace = label === 'Home' ? 'home' : 'work';
      // Both title and place name. Without coordinates the name is left off: a located event with a name is not
      // geocoded, and an unlocated one would be forward-geocoded as the word "Home".
      metadata.Name = label;
      if (fields.coords) {
        metadata.Place = label;
      }
    } else {
      if (fields.name) {
        metadata.Name = fields.name;
      }

      if (fields.address) {
        metadata.Address = fields.address;
      }
    }

    const where =
      fields.placeId ?? (fields.coords ? `${fields.coords.lat},${fields.coords.lon}` : 'unlocated');
    this.push({
      id: `${GOOGLE_TIMELINE_SOURCE}:visit:${fields.start.toISOString()}:${where}`,
      classification: 'visit',
      timestamp: fields.start,
      ...(fields.end ? { timespanEnd: fields.end } : {}),
      ...(fields.coords ? { location: { latitude: fields.coords.lat, longitude: fields.coords.lon } } : {}),
      metadata,
      // A visit Google did not name is titled "Visit": the event title falls back to the staged file name, and the
      // position fix refuses that name as a place name, which leaves the fix for the reverse geocoder to name.
      ...(metadata.Name === undefined ? { content: { filename: 'Visit' } } : {}),
    });
  }

  private travel(fields: TravelFields): void {
    this.counts.activities++;
    if (fields.end && this.spans.length < MAX_ACTIVITY_SPANS) {
      const span = {
        start: fields.start.getTime(),
        end: fields.end.getTime(),
        activityType: fields.activityType,
      };
      const previous = this.spans[this.spans.length - 1];
      if (previous && previous.start > span.start) {
        this.spansSorted = false;
      }

      this.spans.push(span);
    }

    if (!this.inTimeframe(fields.start)) {
      return;
    }

    const metadata: Metadata = {
      Title: travelTitle(fields.activityType, fields.distanceMeters),
      ActivityType: fields.activityType,
    };
    if (fields.distanceMeters !== undefined) {
      metadata.DistanceMeters = fields.distanceMeters;
    }

    if (fields.probability !== undefined) {
      metadata.Probability = fields.probability;
    }

    // The ends stay in metadata and off the event itself: a located travel event would put a pin on Memory's map
    // for every leg, on top of the visits at both ends.
    if (fields.from) {
      metadata.StartLatitude = fields.from.lat;
      metadata.StartLongitude = fields.from.lon;
    }

    if (fields.to) {
      metadata.EndLatitude = fields.to.lat;
      metadata.EndLongitude = fields.to.lon;
    }

    this.push({
      id: `${GOOGLE_TIMELINE_SOURCE}:travel:${fields.start.toISOString()}`,
      classification: 'travel',
      timestamp: fields.start,
      ...(fields.end ? { timespanEnd: fields.end } : {}),
      metadata,
    });
  }

  /** A trip summary waits until every visit has been read, so its destination can be placed. */
  private journey(memory: unknown, start: Date, end: Date | undefined): void {
    this.counts.trip_summaries++;
    if (this.journeys.length >= MAX_JOURNEYS) {
      this.drop('journey_over_limit');

      return;
    }

    const trip = isRecord(memory) && isRecord(memory.trip) ? memory.trip : memory;
    const record = isRecord(trip) ? trip : {};
    const placeIds: string[] = [];
    for (const destination of Array.isArray(record.destinations) ? record.destinations : []) {
      if (placeIds.length >= MAX_DESTINATIONS) {
        break;
      }

      const identifier = isRecord(destination) ? destination.identifier : undefined;
      const placeId = isRecord(identifier)
        ? toText(identifier.placeId ?? identifier.placeID)
        : toText(
            identifier ?? (isRecord(destination) ? (destination.placeId ?? destination.placeID) : undefined),
          );
      if (placeId && !placeIds.includes(placeId)) {
        placeIds.push(placeId);
      }
    }

    this.journeys.push({
      start,
      end,
      placeIds,
      distanceFromOriginKms: toNumber(record.distanceFromOriginKms),
    });
  }

  /**
   * Where a trip summary goes, read once the whole segment list is in, so the order of the file does not matter.
   * First its first destination that a visit locates. Google often names the trip's town or region, which no visit
   * has, so next the visit inside the trip's span where the most of the trip was spent. Neither a destination nor a
   * stay that was ever home or work places a trip: a trip is time away, and its pin is what a shared journey shows.
   */
  private journeyPlace(pending: PendingJourney): LatLon | undefined {
    for (const placeId of pending.placeIds) {
      const known = this.places.get(placeId);
      if (known && !known.homeOrWork) {
        return known.coords;
      }
    }

    if (!pending.end) {
      return undefined;
    }

    const from = pending.start.getTime();
    const to = pending.end.getTime();
    let low = 0;
    let high = this.stays.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((this.stays[mid] as Stay).start < from) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    // Stays follow one another, so only the few just before the trip can still be going on when it starts.
    let best: Stay | undefined;
    let bestOverlap = 0;
    for (let index = Math.max(0, low - 8); index < this.stays.length; index++) {
      const stay = this.stays[index] as Stay;
      if (stay.start >= to) {
        break;
      }

      // A visit Google left unlabelled at a place it calls home elsewhere in the file is still home.
      const homeOrWork =
        stay.homeOrWork || (stay.placeId !== undefined && this.places.get(stay.placeId)?.homeOrWork);
      const overlap = Math.min(stay.end, to) - Math.max(stay.start, from);
      if (!homeOrWork && overlap > bestOverlap) {
        best = stay;
        bestOverlap = overlap;
      }
    }

    return best?.coords;
  }

  private emitJourneys(): void {
    if (!this.staysSorted) {
      this.stays.sort((a, b) => a.start - b.start);
      this.staysSorted = true;
    }

    for (const pending of this.journeys) {
      if (!this.inTimeframe(pending.start)) {
        continue;
      }

      const coords = this.journeyPlace(pending);
      const metadata: Metadata = { Title: 'Trip', DestinationPlaceIds: pending.placeIds };
      if (pending.distanceFromOriginKms !== undefined) {
        metadata.DistanceFromOriginKms = pending.distanceFromOriginKms;
      }

      this.push({
        id: `${GOOGLE_TIMELINE_SOURCE}:journey:${pending.start.toISOString()}`,
        classification: 'journey',
        timestamp: pending.start,
        ...(pending.end ? { timespanEnd: pending.end } : {}),
        ...(coords ? { location: { latitude: coords.lat, longitude: coords.lon } } : {}),
        metadata,
      });
    }

    this.journeys.length = 0;
    this.stays.length = 0;
  }

  private point(fields: PointFields): void {
    if (!this.inTimeframe(fields.time)) {
      return;
    }

    const metadata: Metadata = {};
    const activityType = this.activityAt(fields.time.getTime());
    if (activityType) {
      metadata.ActivityType = activityType;
    }

    if (fields.accuracy !== undefined && fields.accuracy > 0) {
      metadata.Accuracy = fields.accuracy;
    }

    if (fields.altitude !== undefined) {
      metadata.Altitude = fields.altitude;
    }

    if (fields.speed !== undefined && fields.speed >= 0) {
      metadata.Speed = fields.speed;
    }

    this.push({
      id: `${GOOGLE_TIMELINE_SOURCE}:point:${fields.time.toISOString()}`,
      classification: 'location',
      timestamp: fields.time,
      location: { latitude: fields.coords.lat, longitude: fields.coords.lon },
      metadata,
    });
  }

  /** Read one path point whose time and coordinates have been extracted; counts it either way. */
  private pathPoint(
    time: TimeRead,
    coords: LatLon | undefined,
    extra: Omit<PointFields, 'time' | 'coords'> = {},
  ): void {
    this.counts.points++;
    if (!time.ok) {
      this.drop(time.missing ? 'position_without_time' : 'invalid_timestamp');

      return;
    }

    this.seen(time.date);
    if (!coords) {
      this.drop('position_without_fix');

      return;
    }

    this.point({ time: time.date, coords, ...extra });
  }

  /** Called between the two passes, once every leg has been read. */
  private sortSpans(): void {
    if (!this.spansSorted) {
      this.spans.sort((a, b) => a.start - b.start);
      this.spansSorted = true;
    }
  }

  /** The activity of the leg `ms` falls in, if any. Legs barely overlap, so a short look back is enough. */
  private activityAt(ms: number): string | undefined {
    let low = 0;
    let high = this.spans.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if ((this.spans[mid] as ActivitySpan).start <= ms) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    for (let index = found; index >= 0 && index > found - 8; index--) {
      const span = this.spans[index] as ActivitySpan;
      if (span.end >= ms) {
        return span.activityType;
      }
    }

    return undefined;
  }

  // --- the passes -----------------------------------------------------------

  /**
   * Stream one array of the file. A `repeat` pass reads elements the first pass has already counted, so it
   * reports neither a broken element nor a cut-short file a second time.
   */
  private async each(
    filePath: string,
    key: string | null,
    visit: (element: unknown) => void,
    repeat = false,
  ): Promise<void> {
    try {
      for await (const element of streamJsonArrayItems(filePath, key, {
        maxElementLength: MAX_SEGMENT_LENGTH,
        ...(repeat
          ? {}
          : {
              onMalformed: () => this.drop('malformed_entry'),
              onOversized: () => this.drop('oversized_entry'),
            }),
      })) {
        visit(element);
      }
    } catch (error) {
      if (repeat) {
        return;
      }

      // A file cut short (an export interrupted on the phone) keeps what was read before the cut, and says so.
      this.params.log?.('error', 'read Google Timeline file failed', {
        error: (error as Error).message,
        file: path.basename(filePath),
      });
      this.drop('unreadable_file');
    }
  }

  /**
   * Read a drop's files: a phone export's one file, or every month of a Takeout folder. The private places of all of
   * them are known, and the visits at those places emitted, before any other record of any file.
   */
  async readAll(files: ReadonlyArray<{ file: string; layout: TimelineLayout }>): Promise<void> {
    for (const pass of ['scan', 'private'] as const) {
      for (const { file, layout } of files) {
        if (pass === 'scan' && layout === 'android') {
          await this.scanProfile(file);
        }

        await (layout === 'takeout'
          ? this.each(file, 'timelineObjects', (object) => this.takeoutObject(object, pass), true)
          : this.each(
              file,
              layout === 'android' ? 'semanticSegments' : null,
              (segment) => this.segment(segment, pass),
              true,
            ));
      }
    }

    for (const { file, layout } of files) {
      await this.read(file, layout);
    }
  }

  /**
   * Android's `userLocationProfile.frequentPlaces`: the places Google itself calls home and work, which marks them
   * private even where no visit there carries the label. Read on its own, as one small object, before anything is
   * emitted. What it cannot read it leaves: the visits still say what they say, and the first pass reports a file
   * cut short.
   */
  private async scanProfile(filePath: string): Promise<void> {
    try {
      for await (const profile of streamJsonArrayItems(filePath, 'userLocationProfile', {
        wholeValue: true,
        maxElementLength: MAX_PROFILE_LENGTH,
      })) {
        const places =
          isRecord(profile) && Array.isArray(profile.frequentPlaces) ? profile.frequentPlaces : [];
        for (const place of places.slice(0, MAX_FREQUENT_PLACES)) {
          if (!isRecord(place)) {
            continue;
          }

          const placeId = toText(place.placeId ?? place.placeID);
          const coords = parseLatLng(place.placeLocation);
          this.scanVisit({
            semanticType: normalizeSemanticType(place.label),
            ...(placeId ? { placeId } : {}),
            ...(coords ? { coords } : {}),
          });
        }
      }
    } catch {
      /* cut short: see above */
    }
  }

  private async read(filePath: string, layout: TimelineLayout): Promise<void> {
    if (layout === 'takeout') {
      await this.each(filePath, 'timelineObjects', (object) => this.takeoutObject(object, 'first'));
      // Takeout has no trip summaries, so nothing places a stay.
      this.stays.length = 0;
      this.sortSpans();
      await this.each(filePath, 'timelineObjects', (object) => this.takeoutObject(object, 'paths'), true);

      return;
    }

    const key = layout === 'android' ? 'semanticSegments' : null;
    await this.each(filePath, key, (segment) => this.segment(segment, 'first'));
    this.emitJourneys();
    this.sortSpans();
    // Android's raw positions before its path points. Memory keeps one fix per instant (`ci.position` is keyed on
    // time and user, and a point's ID on its time), and the first one staged is the one kept. Where a raw position
    // and a path point share an instant, the raw one carries the accuracy, altitude and speed the path point lacks.
    if (layout === 'android') {
      await this.each(filePath, 'rawSignals', (signal) => this.rawSignal(signal));
    }

    await this.each(filePath, key, (segment) => this.segment(segment, 'paths'), true);
  }

  /**
   * Android and iPhone segments. Pass `scan` notes home and work places, `private` reads the visits at them, `first`
   * the other visits, legs and trip summaries, and `paths` the points.
   */
  private segment(raw: unknown, pass: Pass): void {
    if (!isRecord(raw)) {
      if (pass === 'first') {
        this.drop('unknown_segment');
      }

      return;
    }

    if (Array.isArray(raw.timelinePath)) {
      if (pass === 'paths') {
        this.timelinePath(raw);
      }

      return;
    }

    if (pass === 'paths') {
      return;
    }

    if (isRecord(raw.visit)) {
      const key = phoneVisitKey(raw.visit);
      if (pass === 'scan') {
        this.scanVisit(key);

        return;
      }

      // Each visit is read by exactly one of `private` and `first`.
      if ((pass === 'private') !== this.isPrivate(key)) {
        return;
      }

      const start = this.startOf(raw.startTime);
      if (!start) {
        return;
      }

      const top = isRecord(raw.visit.topCandidate) ? raw.visit.topCandidate : {};
      this.visit({
        ...key,
        start,
        end: this.endOf(raw.endTime, start),
        probability: toNumber(top.probability) ?? toNumber(raw.visit.probability),
      });

      return;
    }

    if (pass !== 'first') {
      return;
    }

    if (!isRecord(raw.activity) && raw.timelineMemory === undefined) {
      this.drop('unknown_segment');

      return;
    }

    const start = this.startOf(raw.startTime);
    if (!start) {
      return;
    }

    const end = this.endOf(raw.endTime, start);
    if (isRecord(raw.activity)) {
      const activity = raw.activity;
      const top = isRecord(activity.topCandidate) ? activity.topCandidate : {};
      this.travel({
        start,
        end,
        activityType: normalizeActivityType(top.type),
        distanceMeters: toNumber(activity.distanceMeters),
        from: parseLatLng(activity.start),
        to: parseLatLng(activity.end),
        probability: toNumber(top.probability) ?? toNumber(activity.probability),
      });
    } else {
      this.journey(raw.timelineMemory, start, end);
    }
  }

  /** Android points carry their own `time`; iPhone points carry minutes from the segment's start. */
  private timelinePath(raw: Record<string, unknown>): void {
    const segmentStart = parseTime(raw.startTime);
    for (const entry of raw.timelinePath as unknown[]) {
      const point = isRecord(entry) ? entry : {};
      let time: TimeRead;
      if (point.time !== undefined) {
        time = parseTime(point.time);
      } else if (!segmentStart.ok) {
        time = segmentStart;
      } else {
        const offset = toNumber(point.durationMinutesOffsetFromStartTime);
        time =
          offset === undefined
            ? { ok: false, missing: true }
            : parseTime(segmentStart.date.getTime() + offset * 60_000);
      }

      this.pathPoint(time, parseLatLng(point.point));
    }
  }

  /** Android `rawSignals`: positions become points; Wi-Fi scans and activity guesses have no home here. */
  private rawSignal(raw: unknown): void {
    if (!isRecord(raw)) {
      this.drop('unknown_segment');

      return;
    }

    if (!isRecord(raw.position)) {
      this.drop('unimported_signal');

      return;
    }

    const position = raw.position;
    this.pathPoint(parseTime(position.timestamp), parseLatLng(position.LatLng ?? position.latLng), {
      accuracy: toNumber(position.accuracyMeters),
      altitude: toNumber(position.altitudeMeters),
      speed: toNumber(position.speedMetersPerSecond),
    });
  }

  /** Takeout `timelineObjects`, with the same passes as `segment`. */
  private takeoutObject(raw: unknown, pass: Pass): void {
    if (!isRecord(raw) || (!isRecord(raw.placeVisit) && !isRecord(raw.activitySegment))) {
      if (pass === 'first') {
        this.drop('unknown_segment');
      }

      return;
    }

    if (isRecord(raw.placeVisit)) {
      if (pass === 'paths') {
        this.takeoutPath(raw.placeVisit);

        return;
      }

      this.takeoutVisit(raw.placeVisit, pass);
      for (const child of Array.isArray(raw.placeVisit.childVisits) ? raw.placeVisit.childVisits : []) {
        if (isRecord(child)) {
          this.takeoutVisit(child, pass);
        } else if (pass === 'first') {
          this.drop('unknown_segment');
        }
      }

      return;
    }

    const segment = raw.activitySegment as Record<string, unknown>;
    if (pass === 'paths') {
      this.takeoutPath(segment);

      return;
    }

    if (pass !== 'first') {
      return;
    }

    const duration = isRecord(segment.duration) ? segment.duration : {};
    const start = this.startOf(duration.startTimestamp ?? duration.startTimestampMs);
    if (!start) {
      return;
    }

    const waypoints = isRecord(segment.waypointPath) ? segment.waypointPath : {};
    this.travel({
      start,
      end: this.endOf(duration.endTimestamp ?? duration.endTimestampMs, start),
      activityType: normalizeActivityType(segment.activityType),
      distanceMeters:
        toNumber(segment.distance) ?? toNumber(segment.distanceMeters) ?? toNumber(waypoints.distanceMeters),
      from: parseLatLng(segment.startLocation),
      to: parseLatLng(segment.endLocation),
    });
  }

  private takeoutVisit(visit: Record<string, unknown>, pass: Exclude<Pass, 'paths'>): void {
    const key = takeoutVisitKey(visit);
    if (pass === 'scan') {
      this.scanVisit(key);

      return;
    }

    if ((pass === 'private') !== this.isPrivate(key)) {
      return;
    }

    const duration = isRecord(visit.duration) ? visit.duration : {};
    const start = this.startOf(duration.startTimestamp ?? duration.startTimestampMs);
    if (!start) {
      return;
    }

    const location = isRecord(visit.location) ? visit.location : {};
    const confidence = toNumber(location.locationConfidence) ?? toNumber(visit.visitConfidence);
    this.visit({
      ...key,
      start,
      end: this.endOf(duration.endTimestamp ?? duration.endTimestampMs, start),
      probability: confidence === undefined ? undefined : confidence > 1 ? confidence / 100 : confidence,
      name: toText(location.name),
      address: toText(location.address),
    });
  }

  /**
   * Takeout paths. `simplifiedRawPath` points are timed and become positions. `waypointPath` points have no time
   * at all (they are the road the leg followed), and a position without a time is not one, so they are dropped.
   * Nor are they counted as route points: the run's route points are the file's timed path, and a Takeout leg
   * with a road line would otherwise report more of them than it stored.
   */
  private takeoutPath(segment: Record<string, unknown>): void {
    const raw = isRecord(segment.simplifiedRawPath) ? segment.simplifiedRawPath : {};
    for (const entry of Array.isArray(raw.points) ? raw.points : []) {
      const point = isRecord(entry) ? entry : {};
      this.pathPoint(parseTime(point.timestamp ?? point.timestampMs), parseLatLng(point), {
        accuracy: toNumber(point.accuracyMeters),
      });
    }

    const waypoints = isRecord(segment.waypointPath) ? segment.waypointPath : {};
    for (const entry of Array.isArray(waypoints.waypoints) ? waypoints.waypoints : []) {
      const time: TimeRead = isRecord(entry) ? parseTime(entry.timestamp) : { ok: false, missing: true };
      if (!time.ok && time.missing) {
        this.drop('position_without_time');
        continue;
      }

      this.pathPoint(time, parseLatLng(entry));
    }
  }

  /** What the file held, for the run report. */
  report(): void {
    this.pipeline.contents?.({
      counts: { ...this.counts },
      ...(this.first !== undefined ? { firstTime: new Date(this.first) } : {}),
      ...(this.last !== undefined ? { lastTime: new Date(this.last) } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
// The importer
// ---------------------------------------------------------------------------

export class GoogleTimelineFileImporter implements FileImporter {
  async recognize(_ctx: unknown, entry: DirEntry): Promise<Recognition> {
    const target = entry.fullPath || entry.fsRoot || entry.filename;
    if (!target) {
      return { confidence: 0 };
    }

    try {
      const info = await stat(target);
      if (info.isFile()) {
        return { confidence: (await layoutOfFile(target)) ? 1 : 0 };
      }

      if (info.isDirectory()) {
        // A Takeout `Semantic Location History` folder is claimed whole, so its month files are one source, not
        // one per month. Sure when a month file holds Timeline data; less sure from the folder's English name and
        // shape alone, which is all a cloud drive's file listing shows (archive/archiveListingRecognition.ts).
        const { files: months, loose } = await monthFilesOf(target);
        if (loose) {
          // A year folder on its own, or month files picked together: one unit, so a label in one month covers
          // the others and the private visits of all of them come first. Only when every file in it is one.
          for (const file of months) {
            if ((await layoutOfFile(file)) !== 'takeout') {
              return { confidence: 0 };
            }
          }

          return { confidence: months.length > 0 ? 1 : 0 };
        }

        for (const file of months.slice(0, MAX_SNIFFED_MONTHS)) {
          if ((await layoutOfFile(file)) === 'takeout') {
            return { confidence: 1 };
          }
        }

        if (months.length > 0 && /^semantic location history$/i.test(path.basename(target))) {
          return { confidence: 0.9 };
        }
      }
    } catch {
      /* unreadable: not ours */
    }

    return { confidence: 0 };
  }

  async fileImport(_ctx: unknown, entry: DirEntry, params: ImportParams): Promise<void> {
    const target = entry.fullPath || entry.fsRoot || entry.filename;
    if (!target) {
      return;
    }

    let files: string[];
    try {
      const info = await stat(target);
      files = info.isDirectory() ? (await monthFilesOf(target)).files : [target];
    } catch (error) {
      params.log?.('error', 'read Google Timeline file failed', {
        error: (error as Error).message,
        file: path.basename(target),
      });
      params.pipeline.consumed?.(1);
      params.pipeline.drop?.('unreadable_file');

      return;
    }

    const readable: Array<{ file: string; layout: TimelineLayout }> = [];
    for (const file of files) {
      const layout = await layoutOfFile(file);
      if (layout) {
        readable.push({ file, layout });
      } else if (files.length === 1) {
        // Handed a file that is not a Timeline export. A month folder can hold other files, which are skipped.
        params.log?.('warn', 'not a Google Timeline export', { file: path.basename(file) });
        params.pipeline.consumed?.(1);
        params.pipeline.drop?.('unreadable_file');
      }
    }

    const reader = new TimelineReader(params);
    await reader.readAll(readable);
    reader.report();
  }
}

registerDataSource({
  name: 'google_timeline',
  title: 'Google Timeline',
  icon: 'google_location.svg',
  description:
    'Timeline exported from the phone (Android Timeline.json, iPhone location-history.json) or old Takeout Semantic Location History',
  newOptions: () => ({}) as GoogleTimelineOptions,
  newFileImporter: () => new GoogleTimelineFileImporter(),
});
