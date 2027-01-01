import { IEC_UNITS, formatBytes as formatSharedBytes } from '@ci/common';
import { Calendar, User, MapPin, Package, FileText, Contact, Lightbulb, Target } from '@ci/shadcn/icons';

import { HOUR_MINUTE, type DateTimeFormatter } from '@/lib/dateTimeFormat';

import type { EntityItem } from '../../MemoryPage/useEntityService';

export function formatDuration(minutes: number): string {
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const mins = minutes % 60;

  const parts: string[] = [];
  if (days > 0) {
    parts.push(`${days} day${days !== 1 ? 's' : ''}`);
  }

  if (hours > 0) {
    parts.push(`${hours} hour${hours !== 1 ? 's' : ''}`);
  }

  if (mins > 0) {
    parts.push(`${mins} minute${mins !== 1 ? 's' : ''}`);
  }

  return parts.join(', ');
}

/**
 * The date a grid card shows ("Jan 15, 2026"). Date only, despite the name: it used to take an
 * optional "HH:MM" to append, forced to 12-hour, and no caller ever passed one — times go through
 * `useDateTimeFormat()` so they follow the person's time format.
 */
export function formatDateTime(dateStr: string): string {
  try {
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) {
      return dateStr;
    }

    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return dateStr;
  }
}

/**
 * `EventType.timeSource` for a row whose source gave it NO time — `startTime`
 * is only the import wall clock (a Google Maps saved place, a Reddit
 * affiliation, …), not evidence of anything. Mirrors `TIME_SOURCES.INGEST` in
 * the backend's `pipeline/stages/clean/TemporalRepairStage`; mirrored rather
 * than imported because the frontend has no dependency on backend source at
 * all. `dateBucket.test.ts` pins this string against a fixture built from the
 * same shape push/inputs.ts stamps, so the copy cannot drift silently.
 */
export const INGEST_TIME_SOURCE = 'ingest';

/**
 * The canonical timestamp for an entity, matching the server's ordering logic
 * (`SearchResolver.getEntityTimestamp`, which keys off `time ?? startTime`,
 * then `purchasedAt` for receipts).
 * Keeping the same field priority here ensures the date-group headers we render
 * line up with the chronological order the API already returned. Entities with
 * no domain timestamp (people, places, concepts, …) return null and fall into
 * the trailing "No date" bucket — unless a People/Places date filter stamped
 * `bucketAppearedAt` (the first real activity in that window), in which case
 * they group on the day they showed up, not the day the row was imported.
 *
 * An `EventType` whose `timeSource` is `'ingest'` gets the same treatment: the
 * value in `startTime` is not a real date — it is the moment the import ran,
 * substituted because the column is NOT NULL (see EventEntity.timeSource on
 * the backend) — so it is treated as undated rather than sorted/grouped as a
 * real instant. That is what keeps a bulk import's Google Maps saved places
 * ("Home", "Work", "Gym") from pinning themselves to the top of the dated
 * timeline; they fall into the trailing "No date" group instead (see
 * {@link groupEntitiesByBucket}), and {@link EventCard} shows "Date unknown"
 * for them rather than a fabricated time.
 *
 * Reads the aliased `bucketTime`/`bucketStartTime` fields selected directly on
 * the search query's node so access is type-safe under fragment masking (rather
 * than casting through the masked spread fragments).
 */
export function getEntityTimestamp(entity: EntityItem): Date | null {
  let raw: unknown;

  switch (entity.__typename) {
    case 'CommunicationType':
    case 'BrowserActivityType':
      raw = entity.bucketTime;
      break;
    case 'EventType':
      if (entity.bucketTimeSource === INGEST_TIME_SOURCE) {
        return null;
      }

      raw = entity.bucketStartTime;
      break;
    case 'PersonType':
    case 'PlaceType':
      raw = entity.bucketAppearedAt;
      break;
    case 'ReceiptType':
      raw = entity.bucketPurchasedAt;
      break;
    default:
      return null;
  }

  if (raw instanceof Date) {
    return isNaN(raw.getTime()) ? null : raw;
  }

  if (typeof raw === 'string') {
    const date = new Date(raw);

    return isNaN(date.getTime()) ? null : date;
  }

  return null;
}

/**
 * Compact event time for timeline cards: just the time range for a same-day
 * event ("8 AM – 5 PM"), a single time when there's no end, and short dates
 * only when the event spans multiple days. The surrounding date-group header
 * already carries the month/year context, so the card stays uncluttered.
 */
export function formatEventTimeRange(
  start: string,
  end: string | null | undefined,
  fmt: DateTimeFormatter,
): string {
  const startDate = new Date(start);

  if (isNaN(startDate.getTime())) {
    return '';
  }

  const time = (d: Date) => {
    const opts: Intl.DateTimeFormatOptions = { hour: 'numeric' };

    // On the hour, 12-hour drops the minutes ("8 AM"). A bare "08" does not read as a time, so
    // 24-hour always keeps them ("08:00").
    if (d.getMinutes() !== 0 || fmt.timeFormat === 'h23') {
      opts.minute = '2-digit';
    }

    return fmt.time(d, opts, 'en-US');
  };

  const dateTime = (d: Date) => `${fmt.date(d, { month: 'short', day: 'numeric' }, 'en-US')}, ${time(d)}`;

  if (!end) {
    return time(startDate);
  }

  const endDate = new Date(end);

  if (isNaN(endDate.getTime())) {
    return time(startDate);
  }

  if (startDate.toDateString() === endDate.toDateString()) {
    return `${time(startDate)} – ${time(endDate)}`;
  }

  return `${dateTime(startDate)} – ${dateTime(endDate)}`;
}

const MEDIA_FILENAME_RE =
  /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp|dng|raw|cr2|nef|mp4|mov|m4v|avi|mkv|webm|3gp|mpe?g|wmv)$/i;
const VIDEO_FILENAME_RE = /\.(mp4|mov|m4v|avi|mkv|webm|3gp|mpe?g|wmv)$/i;

/**
 * Reduce a reverse-geocoded street address to a compact "City, ST" so it can
 * sit inside an event title. Reverse geocoding yields full addresses like
 * "1642 Rambla Pacifico St, Malibu, CA 90265, USA"; we keep the locality and
 * the (zip-stripped) region. Best-effort — anything we can't parse confidently
 * is returned trimmed but otherwise untouched.
 */
function shortPlace(locationName?: string | null): string | null {
  const name = locationName?.trim();

  if (!name) {
    return null;
  }

  const parts = name
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length <= 1) {
    return name.length <= 28 ? name : null;
  }

  const withoutCountry = /^(usa|united states|us)$/i.test(parts[parts.length - 1])
    ? parts.slice(0, -1)
    : parts;

  // The region chunk often carries a zip ("CA 90265") — drop the digits.
  const region = withoutCountry[withoutCountry.length - 1]?.replace(/\s*\d{4,}.*$/, '').trim();
  const city = withoutCountry.length >= 2 ? withoutCountry[withoutCountry.length - 2] : withoutCountry[0];

  const result = [city, region].filter(Boolean).join(', ');

  return result.length > 0 && result.length <= 28 ? result : null;
}

/**
 * The title Google Timeline's importer gives a visit Google did not name
 * (`backend/apps/api/src/domains/import/datasources/google_timeline.ts`). It
 * says only what the event is; the place is unknown until the reverse
 * geocoder names the visit's coordinates in `locationName`.
 */
const UNNAMED_VISIT_TITLE = 'Visit';

/**
 * The place name to show in place of an unnamed visit's "Visit" title, or null
 * when there is none to show or the title is anything else. Only a `visit`
 * event qualifies, so a calendar entry someone titled "Visit" keeps its title.
 */
export function unnamedVisitPlace(input: {
  title?: string | null;
  eventType?: string | null;
  locationName?: string | null;
}): string | null {
  if (input.eventType !== 'visit' || input.title?.trim() !== UNNAMED_VISIT_TITLE) {
    return null;
  }

  return input.locationName?.trim() || null;
}

/**
 * A human-readable title for an event. Imported photo/video events arrive titled
 * with their raw filename or an opaque id ("DSC00838.jpg", "IMG_0301.MP4",
 * "50231557_2415233981880"); when that's all we have, derive a readable
 * "Photo · Malibu, CA · Jun 17, 2026" from the capture time and resolved place.
 * An authored title (an LLM caption, a calendar summary — anything with
 * whitespace that isn't a bare filename) is always preferred and passed through.
 * A visit titled only "Visit" shows its place name once it has one (see
 * {@link unnamedVisitPlace}).
 */
export function eventDisplayTitle(input: {
  title?: string | null;
  startTime?: string | Date | null;
  locationName?: string | null;
  mediaContentType?: string | null;
  eventType?: string | null;
}): string {
  const visitPlace = unnamedVisitPlace(input);
  if (visitPlace) {
    return visitPlace;
  }

  const title = input.title?.trim() ?? '';
  const isMediaEvent =
    input.mediaContentType?.startsWith('image/') === true ||
    input.mediaContentType?.startsWith('video/') === true ||
    MEDIA_FILENAME_RE.test(title);

  // Keep a genuinely authored title (has spaces and isn't a filename), and keep
  // any title at all for non-media events — only media events get the rewrite.
  const looksAuthored = /\s/.test(title) && !MEDIA_FILENAME_RE.test(title);

  if (title && (looksAuthored || !isMediaEvent)) {
    return title;
  }

  const isVideo = input.mediaContentType?.startsWith('video/') === true || VIDEO_FILENAME_RE.test(title);
  const noun = isVideo ? 'Video' : 'Photo';

  const place = shortPlace(input.locationName);

  const date = input.startTime ? new Date(input.startTime) : null;
  const datePart =
    date && !isNaN(date.getTime())
      ? date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      : null;

  const derived = [noun, place, datePart].filter((part): part is string => Boolean(part)).join(' · ');

  // Fall back to the raw title if we somehow derived nothing (no date, no place).
  return derived || title || noun;
}

interface DateBucket {
  key: string;
  label: string;
}

/**
 * Coarse, human-friendly bucket for a date: Upcoming / In The Next Week /
 * Tomorrow / Today / Yesterday / This Week / This Month / "Month Year".
 *
 * The forward direction exists because memory is no longer purely the past:
 * a calendar import carries future events, and with only lower-bound checks
 * the "Today" test (`day >= today`) was open-ended upward — an event in June
 * 2027 rendered under Today, pinned to the top of every newest-first view.
 */
export function getDateBucket(date: Date, now: Date = new Date()): DateBucket {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

  const today = startOfDay(now);
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const weekAhead = new Date(today);
  weekAhead.setDate(today.getDate() + 7);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - today.getDay()); // back to Sunday
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const day = startOfDay(date).getTime();

  if (day >= weekAhead.getTime()) {
    return { key: 'upcoming', label: 'Upcoming' };
  }

  if (day > tomorrow.getTime()) {
    return { key: 'next-week', label: 'In The Next Week' };
  }

  if (day >= tomorrow.getTime()) {
    return { key: 'tomorrow', label: 'Tomorrow' };
  }

  if (day >= today.getTime()) {
    return { key: 'today', label: 'Today' };
  }

  if (day >= yesterday.getTime()) {
    return { key: 'yesterday', label: 'Yesterday' };
  }

  if (day >= weekStart.getTime()) {
    return { key: 'week', label: 'This Week' };
  }

  if (day >= monthStart.getTime()) {
    return { key: 'month', label: 'This Month' };
  }

  return {
    key: `${date.getFullYear()}-${date.getMonth()}`,
    label: date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
  };
}

export interface EntityDateGroup {
  /**
   * Unique React key: the bucket id plus the group's ordinal. The ordinal keeps
   * keys distinct even if a bucket recurs non-contiguously (which can happen
   * under a relevance/name sort), avoiding duplicate-key collisions.
   */
  key: string;
  /** Coarse bucket id used to merge adjacent entities of the same day-bucket. */
  bucket: string;
  label: string;
  entities: EntityItem[];
}

/**
 * Whether the active sort keeps results in date order, so contiguous date-group
 * headers stay meaningful. Explicit time sorts are chronological; relevance and
 * name sorts interleave dates, so the contiguous grouping below would emit
 * repeated, out-of-order headers — callers render a flat, header-less list then.
 *
 * The "Default" (no explicit sort) case depends on whether a free-text query is
 * active: the server orders by relevance when one is present and by time
 * otherwise (SearchResolver: `candidateSource === 'query' ? 'relevance' :
 * 'time'`). Pass `hasQuery` so we only group when the data is actually
 * time-ordered. Mirrors the `sortBy` values from the toolbar's SORT_OPTIONS.
 */
export function isChronologicalSort(sortBy: string | null | undefined, hasQuery = false): boolean {
  if (sortBy === 'time') {
    return true;
  }

  if (sortBy === 'relevance' || sortBy === 'name') {
    return false;
  }

  return !hasQuery;
}

/** Bucket id + label for the single trailing group of entities with no date. */
export const UNDATED_BUCKET = 'undated';
const UNDATED_LABEL = 'No date';

/**
 * Move every entity {@link getEntityTimestamp} cannot date to the end, keeping
 * the server's order within each half.
 *
 * Ten of the thirteen result types (Content, Person, Place, Item, Note, File,
 * Concept, Answer, Thread, FileChunk) have no domain timestamp, so the server
 * orders them by `created_at` — the row-write time. After a bulk import that is
 * *now*, which parks tens of thousands of import artifacts ahead of the user's
 * real timeline. They are still results worth showing, just not worth showing
 * first, so the browse leads with what can actually be placed in time.
 *
 * Only a within-page reordering: it cannot pull a dated memory forward from a
 * page the client has not fetched. Ordering the undated types by something
 * other than write time is a server-side fix (SearchResolver.getEntityTimestamp).
 */
export function orderDatedFirst(entities: EntityItem[]): EntityItem[] {
  const dated: EntityItem[] = [];
  const undated: EntityItem[] = [];

  for (const entity of entities) {
    (getEntityTimestamp(entity) ? dated : undated).push(entity);
  }

  return undated.length === 0 ? entities : [...dated, ...undated];
}

/**
 * Segment an already-ordered list of entities into contiguous date groups,
 * preserving the incoming (server-provided) order rather than re-sorting. A new
 * group starts whenever the bucket changes, so appended pages merge seamlessly
 * into the trailing group. Used by both List and Timeline for a consistent
 * Today / Yesterday / This Week / … layout.
 *
 * Undated entities are the exception: they are collected into ONE group at the
 * end rather than segmenting wherever they happen to fall. Interleaved with
 * dated rows they otherwise chopped the run into dozens of alternating
 * "No date" / "Today" sections (see {@link orderDatedFirst}).
 *
 * Only meaningful when the results are in chronological order (see
 * {@link isChronologicalSort}); under a relevance/name sort a bucket can recur
 * non-contiguously, so each group carries a unique `key` (bucket + ordinal)
 * distinct from the `bucket` used to merge adjacent same-day entities.
 */
export function groupEntitiesByBucket(entities: EntityItem[], now: Date = new Date()): EntityDateGroup[] {
  const groups: EntityDateGroup[] = [];
  const undated: EntityItem[] = [];

  for (const entity of entities) {
    const timestamp = getEntityTimestamp(entity);

    if (!timestamp) {
      undated.push(entity);
      continue;
    }

    const { key: bucket, label } = getDateBucket(timestamp, now);
    const current = groups[groups.length - 1];

    if (current && current.bucket === bucket) {
      current.entities.push(entity);
    } else {
      groups.push({ key: `${bucket}-${groups.length}`, bucket, label, entities: [entity] });
    }
  }

  if (undated.length > 0) {
    groups.push({
      key: `${UNDATED_BUCKET}-${groups.length}`,
      bucket: UNDATED_BUCKET,
      label: UNDATED_LABEL,
      entities: undated,
    });
  }

  return groups;
}

/**
 * The scroll-footer status line shared by List, Gallery and Timeline.
 *
 * The point is the denominator: "30 loaded" says nothing against a corpus of
 * 900k, so the count the server already returns (`search.totalCount`) is shown
 * alongside it — the user can tell a 12-result filter from a 700,000-result one
 * before deciding to scroll. `totalCount` is omitted only when the server did
 * not supply one (0 while the first page is still in flight) or when it would
 * contradict what is on screen.
 */
export function formatLoadedCount(input: {
  loaded: number;
  totalCount: number;
  loadingMore: boolean;
  hasNextPage: boolean;
  /** Disambiguate matches from slides or media shown alongside the count. */
  showMatchUnit?: boolean;
}): string {
  const { loaded, totalCount, loadingMore, hasNextPage, showMatchUnit } = input;
  const hasTotal = totalCount > 0 && totalCount >= loaded;
  const unit = showMatchUnit ? ((hasTotal ? totalCount : loaded) === 1 ? ' match' : ' matches') : '';
  const ofTotal = hasTotal ? ` of ${totalCount.toLocaleString()}` : '';
  const count = `${loaded.toLocaleString()}${ofTotal}${unit} loaded`;

  if (loadingMore) {
    return `${count} · loading…`;
  }

  return hasNextPage ? count : `${count} · end`;
}

/** Compact per-row timestamp: time-of-day for today, "Mon D" this year, otherwise "Mon D, YYYY". */
export function formatRowTime(date: Date | null, fmt: DateTimeFormatter, now: Date = new Date()): string {
  if (!date) {
    return '';
  }

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return fmt.time(date, HOUR_MINUTE, 'en-US');
  }

  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function getEntityTypeIcon(type: string) {
  switch (type.toLowerCase()) {
    case 'person':
      return <User className="h-4 w-4" />;
    case 'event':
      return <Calendar className="h-4 w-4" />;
    case 'place':
    case 'location':
      return <MapPin className="h-4 w-4" />;
    case 'thing':
    case 'object':
      return <Package className="h-4 w-4" />;
    case 'content':
      return <FileText className="h-4 w-4" />;
    case 'contact':
      return <Contact className="h-4 w-4" />;
    case 'concept':
      return <Lightbulb className="h-4 w-4" />;
    default:
      return <Target className="h-4 w-4" />;
  }
}

/** "1.5 KiB" — the explorer's binary units, a fraction only where there is one, a string taken as digits. */
export function formatBytes(bytes: number | string, decimals = 2) {
  const count = typeof bytes === 'string' ? parseInt(bytes) : bytes;

  if (!+count) {
    return '0 Bytes';
  }

  return formatSharedBytes(count, { units: IEC_UNITS, decimals, trimZeros: true });
}
