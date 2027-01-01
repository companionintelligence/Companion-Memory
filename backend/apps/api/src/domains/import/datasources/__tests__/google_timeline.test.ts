import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { StagedItem } from '../../entities/StagedItemEntity';
import { destinationsFor, toCanonical } from '../../push/canonical';
import { toEventInput, toPositionInput } from '../../push/inputs';
import { hashItem } from '../../staging/identity';
import { dropReasonFor, UNCLASSIFIED } from '../../telemetry/dropReasons';
import '../google_location';
import {
  fromE7,
  GoogleTimelineFileImporter,
  layoutFromHead,
  MAX_SEGMENT_LENGTH,
  normalizeActivityType,
  normalizeSemanticType,
  parseLatLng,
  parseTime,
  travelTitle,
} from '../google_timeline';
import { dataSourcesRecognize } from '../registry';
import type { ContentsReport, Graph, ImportPipeline, Item, Timeframe } from '../timeline';

const FIXTURES = path.join(__dirname, 'fixtures');
const ANDROID = path.join(FIXTURES, 'google-timeline-android', 'Timeline.json');
const IPHONE = path.join(FIXTURES, 'google-timeline-iphone', 'location-history.json');
const TAKEOUT = path.join(FIXTURES, 'google-timeline-takeout', 'Semantic Location History');

interface Run {
  items: Item[];
  drops: Record<string, number>;
  consumed: number;
  contents: ContentsReport[];
  logged: string[];
}

async function importPath(target: string, timeframe?: Timeframe): Promise<Run> {
  const run: Run = { items: [], drops: {}, consumed: 0, contents: [], logged: [] };
  const pipeline: ImportPipeline = {
    push: (graph: Graph) => {
      if (graph.item) {
        run.items.push(graph.item);
      }
    },
    drop: (reason) => {
      run.drops[reason] = (run.drops[reason] ?? 0) + 1;
    },
    consumed: (n) => {
      run.consumed += n;
    },
    contents: (report) => run.contents.push(report),
  };
  await new GoogleTimelineFileImporter().fileImport(
    {},
    { filename: path.basename(target), fullPath: target },
    { pipeline, timeframe, log: (_level, message) => run.logged.push(message) },
  );

  return run;
}

function ofClass(run: Run, classification: string): Item[] {
  return run.items.filter((item) => item.classification === classification);
}

function at(items: Item[], iso: string): Item {
  const found = items.find((item) => item.timestamp?.toISOString() === iso);
  if (!found) {
    throw new Error(`no item at ${iso}`);
  }

  return found;
}

function totalDrops(run: Run): number {
  return Object.values(run.drops).reduce((sum, n) => sum + n, 0);
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gtl-'));
}

/** The staged row the writer would make of `item`, for the push's own mapping. */
function staged(item: Item): StagedItem {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    runId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    dataSource: 'google_timeline',
    classification: item.classification ?? null,
    contentHash: hashItem(item, 'google_timeline'),
    occurredAt: item.timestamp ?? null,
    timespanEnd: item.timespanEnd ?? null,
    latitude: item.location?.latitude ?? null,
    longitude: item.location?.longitude ?? null,
    filename: item.content?.filename ?? null,
    mediaType: item.content?.mediaType ?? null,
    originalLocation: null,
    intermediateLocation: null,
    metadata: item.metadata ?? {},
    createdAt: new Date('2027-01-01T00:00:00Z'),
  } as StagedItem;
}

describe('google_timeline: Android Timeline.json', () => {
  let run: Run;

  beforeAll(async () => {
    run = await importPath(ANDROID);
  });

  it('reads every visit, leg, trip summary and point, and accounts for the rest', () => {
    expect(ofClass(run, 'visit')).toHaveLength(5);
    expect(ofClass(run, 'travel')).toHaveLength(2);
    expect(ofClass(run, 'journey')).toHaveLength(1);
    expect(ofClass(run, 'location')).toHaveLength(6);
    // A Wi-Fi scan and an activity guess have no home in Memory.
    expect(run.drops).toEqual({ unimported_signal: 2 });
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
  });

  it('reports what the file held and its first and last time', () => {
    expect(run.contents).toEqual([
      {
        counts: { visits: 5, activities: 2, trip_summaries: 1, points: 6 },
        firstTime: new Date('2024-05-31T23:00:00.000Z'),
        lastTime: new Date('2024-06-09T17:00:00.000Z'),
      },
    ]);
  });

  it('calls a home visit Home, keeps its place ID and probability and locates it', () => {
    const home = at(ofClass(run, 'visit'), '2024-05-31T23:00:00.000Z');
    expect(home.metadata).toEqual({
      SemanticType: 'home',
      PlaceId: 'ChIJfake_home_000001',
      Probability: 0.95,
      Name: 'Home',
      PrivatePlace: 'home',
      Place: 'Home',
    });
    expect(home.location).toEqual({ latitude: 38.7131, longitude: -9.1302 });
    expect(home.timespanEnd?.toISOString()).toBe('2024-06-01T07:30:00.000Z');
    expect(home.content).toBeUndefined();
  });

  it('calls a work visit Work and leaves other visits unnamed', () => {
    const visits = ofClass(run, 'visit');
    expect(at(visits, '2024-06-01T08:00:00.000Z').metadata).toMatchObject({
      SemanticType: 'work',
      Name: 'Work',
      PrivatePlace: 'work',
    });

    const cafe = at(visits, '2024-06-01T16:45:00.000Z');
    expect(cafe.metadata).toEqual({
      SemanticType: 'unknown',
      PlaceId: 'ChIJfake_cafe_000003',
      Probability: 0.64,
    });
    expect(cafe.content).toEqual({ filename: 'Visit' });
    expect(at(visits, '2024-06-08T09:00:00.000Z').metadata?.SemanticType).toBe('searched_address');
  });

  it('keeps a leg off the map and its ends in metadata', () => {
    const walk = at(ofClass(run, 'travel'), '2024-06-01T07:30:00.000Z');
    expect(walk.location).toBeUndefined();
    expect(walk.metadata).toEqual({
      Title: 'Walking, 1.5 km',
      ActivityType: 'WALKING',
      DistanceMeters: 1520.4,
      Probability: 0.87,
      StartLatitude: 38.7131,
      StartLongitude: -9.1302,
      EndLatitude: 38.7223,
      EndLongitude: -9.1393,
    });
    expect(walk.timespanEnd?.toISOString()).toBe('2024-06-01T08:00:00.000Z');
    expect(at(ofClass(run, 'travel'), '2024-06-07T08:00:00.000Z').metadata?.Title).toBe('Train, 274 km');
  });

  it('places a trip summary at its first destination that a visit locates', () => {
    const [trip] = ofClass(run, 'journey');
    expect(trip?.metadata).toEqual({
      Title: 'Trip',
      DestinationPlaceIds: ['ChIJfake_porto_hotel_04', 'ChIJfake_porto_museum05'],
      DistanceFromOriginKms: 274,
    });
    expect(trip?.location).toEqual({ latitude: 41.1496, longitude: -8.611 });
    expect(trip?.timestamp?.toISOString()).toBe('2024-06-07T08:00:00.000Z');
    expect(trip?.timespanEnd?.toISOString()).toBe('2024-06-09T17:00:00.000Z');
  });

  it('gives each point the activity of the leg it falls in, even when the path comes first', () => {
    const points = ofClass(run, 'location');
    for (const iso of ['2024-06-01T07:35:00.000Z', '2024-06-01T07:45:00.000Z', '2024-06-01T07:55:00.000Z']) {
      expect(at(points, iso).metadata).toEqual({ ActivityType: 'WALKING' });
    }

    expect(at(points, '2024-06-01T08:30:00.000Z').metadata).toEqual({});
    expect(at(points, '2024-06-01T07:40:00.000Z').metadata).toEqual({
      ActivityType: 'WALKING',
      Accuracy: 12,
      Altitude: 60.5,
      Speed: 1.3,
    });
    expect(at(points, '2024-06-01T06:00:00.000Z').metadata).toEqual({ Accuracy: 20, Altitude: 55, Speed: 0 });
  });
});

describe('google_timeline: iPhone location-history.json', () => {
  let run: Run;

  beforeAll(async () => {
    run = await importPath(IPHONE);
  });

  it('reads string numbers, geo: points and placeID', () => {
    expect(ofClass(run, 'visit')).toHaveLength(3);
    expect(ofClass(run, 'travel')).toHaveLength(2);
    expect(ofClass(run, 'journey')).toHaveLength(1);
    expect(ofClass(run, 'location')).toHaveLength(4);
    expect(run.drops).toEqual({});
    expect(run.consumed).toBe(run.items.length);

    const home = at(ofClass(run, 'visit'), '2024-06-30T23:00:00.000Z');
    expect(home.metadata).toEqual({
      SemanticType: 'home',
      PlaceId: 'ChIJfake_home_000001',
      Probability: 0.93,
      Name: 'Home',
      PrivatePlace: 'home',
      Place: 'Home',
    });
    expect(home.location).toEqual({ latitude: 38.7131, longitude: -9.1302 });
    expect(at(ofClass(run, 'visit'), '2024-07-01T07:40:00.000Z').metadata?.Name).toBe('Work');
  });

  it('upper-snakes the activity type', () => {
    const drive = at(ofClass(run, 'travel'), '2024-07-05T09:00:00.000Z');
    expect(drive.metadata).toMatchObject({
      ActivityType: 'IN_PASSENGER_VEHICLE',
      DistanceMeters: 30500,
      Title: 'Driving, 30.5 km',
    });
  });

  it('locates a trip summary from a visit later in the file', () => {
    const [trip] = ofClass(run, 'journey');
    expect(trip?.metadata).toEqual({
      Title: 'Trip',
      DestinationPlaceIds: ['ChIJfake_cascais_beach6'],
      DistanceFromOriginKms: 28,
    });
    expect(trip?.location).toEqual({ latitude: 38.6979, longitude: -9.4215 });
  });

  it('times path points from the segment start, negative offsets included', () => {
    const points = ofClass(run, 'location');
    expect(at(points, '2024-07-01T07:15:00.000Z').metadata).toEqual({ ActivityType: 'WALKING' });
    expect(at(points, '2024-07-01T07:25:00.000Z').metadata).toEqual({ ActivityType: 'WALKING' });
    expect(at(points, '2024-07-01T06:55:00.000Z').metadata).toEqual({});
    expect(at(points, '2024-07-05T10:00:00.000Z').metadata).toEqual({ ActivityType: 'IN_PASSENGER_VEHICLE' });
  });

  it('reports what the file held', () => {
    expect(run.contents).toEqual([
      {
        counts: { visits: 3, activities: 2, trip_summaries: 1, points: 4 },
        firstTime: new Date('2024-06-30T23:00:00.000Z'),
        lastTime: new Date('2024-07-06T17:00:00.000Z'),
      },
    ]);
  });
});

describe('google_timeline: Takeout Semantic Location History', () => {
  let run: Run;

  beforeAll(async () => {
    run = await importPath(TAKEOUT);
  });

  it('reads every month file as one source', () => {
    expect(ofClass(run, 'visit')).toHaveLength(4);
    expect(ofClass(run, 'travel')).toHaveLength(2);
    expect(ofClass(run, 'journey')).toHaveLength(0);
    expect(ofClass(run, 'location')).toHaveLength(2);
    // waypointPath points have no time, so they cannot be positions.
    expect(run.drops).toEqual({ position_without_time: 2 });
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
    expect(run.contents).toHaveLength(1);
    // Nor route points: the two the run reports are the two it stored.
    expect(run.contents[0]).toEqual({
      counts: { visits: 4, activities: 2, trip_summaries: 0, points: 2 },
      firstTime: new Date('2019-06-01T07:00:00.000Z'),
      lastTime: new Date('2019-07-02T18:20:00.000Z'),
    });
  });

  it('replaces the name and address of home and work with Home and Work', () => {
    const visits = ofClass(run, 'visit');
    expect(at(visits, '2019-06-01T07:00:00.000Z').metadata).toEqual({
      SemanticType: 'home',
      PlaceId: 'ChIJfake_home_000001',
      Probability: 0.965,
      Name: 'Home',
      PrivatePlace: 'home',
      Place: 'Home',
    });
    expect(at(visits, '2019-06-01T09:30:00.000Z').metadata).toMatchObject({
      Name: 'Work',
      Place: 'Work',
      PrivatePlace: 'work',
    });
    expect(at(visits, '2019-06-01T09:30:00.000Z').metadata?.Address).toBeUndefined();
  });

  it('keeps the name and address of other places, child visits included', () => {
    const visits = ofClass(run, 'visit');
    expect(at(visits, '2019-07-02T17:00:00.000Z').metadata).toEqual({
      SemanticType: 'unknown',
      PlaceId: 'ChIJfake_cafe_000003',
      Probability: 0.8,
      Name: 'Cafe Inventado',
      Address: 'Travessa Imaginaria 3, 1200-000 Lisboa',
    });
    expect(at(visits, '2019-07-02T17:10:00.000Z').metadata).toMatchObject({
      SemanticType: 'searched_address',
      Name: 'Quiosque Inventado',
    });
  });

  it('reads E7 legs and timed raw paths', () => {
    const walk = at(ofClass(run, 'travel'), '2019-06-01T09:00:00.000Z');
    expect(walk.metadata).toMatchObject({
      ActivityType: 'WALKING',
      DistanceMeters: 1510,
      StartLatitude: 38.7131,
    });
    expect(at(ofClass(run, 'travel'), '2019-07-02T18:00:00.000Z').metadata?.ActivityType).toBe('IN_BUS');

    const points = ofClass(run, 'location');
    expect(at(points, '2019-06-01T09:10:00.000Z').metadata).toEqual({
      ActivityType: 'WALKING',
      Accuracy: 10,
    });
    expect(at(points, '2019-06-01T09:10:00.000Z').location).toEqual({ latitude: 38.716, longitude: -9.134 });
    expect(at(points, '2019-07-02T17:20:00.000Z').metadata).toEqual({ Accuracy: 15 });
  });
});

describe('google_timeline: routing through the push', () => {
  let items: Item[];

  beforeAll(async () => {
    items = (await importPath(ANDROID)).items;
  });

  it('files a visit as an event at the place that also donates a fix', () => {
    const home = staged(at(ofClass({ items } as Run, 'visit'), '2024-05-31T23:00:00.000Z'));
    const rec = toCanonical(home);
    expect(rec.kind).toBe('location.fix');
    expect(destinationsFor(rec)).toEqual(['events', 'position']);

    const event = toEventInput(rec);
    expect(event).toMatchObject({
      title: 'Home',
      event_type: 'visit',
      category: 'location',
      location_name: 'Home',
    });
    expect(event.location_coordinates).toEqual({ type: 'Point', coordinates: [-9.1302, 38.7131] });
    expect(event.end_time?.toISOString()).toBe('2024-06-01T07:30:00.000Z');
    // The marker reaches the event's metadata beside Google's own label.
    expect(event.metadata).toMatchObject({ SemanticType: 'home', PrivatePlace: 'home' });
    expect(toPositionInput(rec)).toMatchObject({ name: 'Home', address: 'Home' });
  });

  it('titles an unnamed visit "Visit" and leaves its fix for the geocoder to name', () => {
    const cafe = staged(at(ofClass({ items } as Run, 'visit'), '2024-06-01T16:45:00.000Z'));
    const rec = toCanonical(cafe);
    const event = toEventInput(rec);
    expect(event.title).toBe('Visit');
    expect(event.location_name).toBeUndefined();

    const position = toPositionInput(rec);
    expect(position?.name).toBeUndefined();
    expect(position?.address).toBeUndefined();
  });

  it('files a leg and a trip summary as events only', () => {
    const walk = toCanonical(staged(at(ofClass({ items } as Run, 'travel'), '2024-06-01T07:30:00.000Z')));
    expect(walk.kind).toBe('travel.trip');
    expect(destinationsFor(walk)).toEqual(['events']);
    expect(toEventInput(walk)).toMatchObject({
      title: 'Walking, 1.5 km',
      event_type: 'travel',
      category: 'travel',
    });
    expect(toEventInput(walk).location_coordinates).toBeUndefined();

    const [trip] = ofClass({ items } as Run, 'journey');
    const journey = toCanonical(staged(trip as Item));
    expect(journey.kind).toBe('travel.journey');
    expect(destinationsFor(journey)).toEqual(['events']);
    expect(toEventInput(journey)).toMatchObject({ title: 'Trip', event_type: 'journey', category: 'travel' });
  });

  it('files a path point as a position with its activity', () => {
    const point = toCanonical(staged(at(ofClass({ items } as Run, 'location'), '2024-06-01T07:40:00.000Z')));
    expect(destinationsFor(point)).toEqual(['position']);
    const position = toPositionInput(point);
    expect(position).toMatchObject({ activity_type: 'WALKING', accuracy_meters: 12, altitude_meters: 60.5 });
    expect(position?.name).toBeUndefined();
  });
});

describe('google_timeline: stable identity', () => {
  it('gives the same rows the same ids when the file is imported again', async () => {
    const first = await importPath(ANDROID);
    const second = await importPath(ANDROID);
    const ids = (run: Run) => run.items.map((item) => hashItem(item, 'google_timeline')).sort();

    expect(ids(second)).toEqual(ids(first));
    expect(new Set(ids(first)).size).toBe(first.items.length);
  });

  it('keeps the ids of an older export inside a newer one', async () => {
    const older = JSON.parse(fs.readFileSync(ANDROID, 'utf8')) as {
      semanticSegments: unknown[];
      rawSignals: unknown[];
    };
    const newer = {
      ...older,
      semanticSegments: [
        ...older.semanticSegments,
        {
          startTime: '2024-06-10T09:00:00.000+01:00',
          endTime: '2024-06-10T10:00:00.000+01:00',
          visit: {
            topCandidate: {
              placeId: 'ChIJfake_cafe_000003',
              semanticType: 'UNKNOWN',
              placeLocation: { latLng: '38.7105000°, -9.1366000°' },
            },
          },
        },
      ],
      rawSignals: [
        ...older.rawSignals,
        { position: { LatLng: '38.7105000°, -9.1366000°', timestamp: '2024-06-10T09:30:00.000+01:00' } },
      ],
    };
    const dir = tmpDir();
    const file = path.join(dir, 'Timeline.json');
    fs.writeFileSync(file, JSON.stringify(newer));

    const before = new Set((await importPath(ANDROID)).items.map((item) => item.id));
    const after = (await importPath(file)).items.map((item) => item.id);

    expect(after).toHaveLength(before.size + 2);
    expect([...before].every((id) => after.includes(id))).toBe(true);
  });
});

/** An Android export of the given segments and raw signals, written to a fresh folder. */
function androidFile(semanticSegments: unknown[], rawSignals: unknown[] = []): string {
  const file = path.join(tmpDir(), 'Timeline.json');
  fs.writeFileSync(file, JSON.stringify({ semanticSegments, rawSignals, userLocationProfile: {} }));

  return file;
}

function visitSegment(
  start: string,
  end: string,
  placeId: string,
  semanticType: string,
  latLng: string,
): unknown {
  return {
    startTime: start,
    endTime: end,
    visit: { hierarchyLevel: 0, topCandidate: { placeId, semanticType, placeLocation: { latLng } } },
  };
}

function tripSegment(start: string, end: string | undefined, destinations: string[]): unknown {
  return {
    startTime: start,
    ...(end ? { endTime: end } : {}),
    timelineMemory: {
      trip: {
        distanceFromOriginKms: 25,
        destinations: destinations.map((placeId) => ({ identifier: { placeId } })),
      },
    },
  };
}

const HOME = '38.7131000°, -9.1302000°';
const WORK = '38.7365000°, -9.1425000°';

describe('google_timeline: placing a trip summary', () => {
  it('places a trip none of whose destinations a visit has at its longest stay away from home', async () => {
    const run = await importPath(
      androidFile([
        // Google names the town; the visits there are a cafe, a guesthouse and a palace.
        tripSegment('2024-03-01T09:00:00Z', '2024-03-03T18:00:00Z', ['ChIJfake_town_sintra01']),
        visitSegment(
          '2024-03-01T07:00:00Z',
          '2024-03-01T09:00:00Z',
          'ChIJfake_home_000001',
          'INFERRED_HOME',
          HOME,
        ),
        visitSegment(
          '2024-03-01T11:00:00Z',
          '2024-03-01T12:00:00Z',
          'ChIJfake_sintra_cafe02',
          'UNKNOWN',
          '38.7980000°, -9.3880000°',
        ),
        visitSegment(
          '2024-03-01T20:00:00Z',
          '2024-03-02T09:00:00Z',
          'ChIJfake_sintra_inn003',
          'UNKNOWN',
          '38.7972000°, -9.3904000°',
        ),
        visitSegment(
          '2024-03-02T10:00:00Z',
          '2024-03-02T13:00:00Z',
          'ChIJfake_sintra_palac4',
          'SEARCHED_ADDRESS',
          '38.7876000°, -9.3906000°',
        ),
        // Back home a day later: longer than any stay in Sintra, and never the trip's place.
        visitSegment(
          '2024-03-02T16:00:00Z',
          '2024-03-04T08:00:00Z',
          'ChIJfake_home_000001',
          'INFERRED_HOME',
          HOME,
        ),
      ]),
    );

    const [trip] = ofClass(run, 'journey');
    expect(trip?.location).toEqual({ latitude: 38.7972, longitude: -9.3904 });
    expect(trip?.metadata?.DestinationPlaceIds).toEqual(['ChIJfake_town_sintra01']);
  });

  it('still prefers a destination a visit has, wherever it sits in the file', async () => {
    const run = await importPath(
      androidFile([
        visitSegment(
          '2024-03-01T20:00:00Z',
          '2024-03-02T09:00:00Z',
          'ChIJfake_sintra_inn003',
          'UNKNOWN',
          '38.7972000°, -9.3904000°',
        ),
        visitSegment(
          '2024-03-02T10:00:00Z',
          '2024-03-02T11:00:00Z',
          'ChIJfake_sintra_palac4',
          'UNKNOWN',
          '38.7876000°, -9.3906000°',
        ),
        tripSegment('2024-03-01T09:00:00Z', '2024-03-03T18:00:00Z', [
          'ChIJfake_town_sintra01',
          'ChIJfake_sintra_palac4',
        ]),
      ]),
    );

    expect(ofClass(run, 'journey')[0]?.location).toEqual({ latitude: 38.7876, longitude: -9.3906 });
  });

  it('never places a trip at home or work, by destination or by stay', async () => {
    const run = await importPath(
      androidFile([
        tripSegment('2024-03-05T08:00:00Z', '2024-03-05T20:00:00Z', [
          'ChIJfake_home_000001',
          'ChIJfake_work_000002',
        ]),
        visitSegment(
          '2024-03-05T06:00:00Z',
          '2024-03-05T09:00:00Z',
          'ChIJfake_home_000001',
          'INFERRED_HOME',
          HOME,
        ),
        visitSegment(
          '2024-03-05T09:30:00Z',
          '2024-03-05T18:00:00Z',
          'ChIJfake_work_000002',
          'INFERRED_WORK',
          WORK,
        ),
        // The same place seen once without its label is still home.
        visitSegment('2024-03-05T18:30:00Z', '2024-03-05T23:00:00Z', 'ChIJfake_home_000001', 'UNKNOWN', HOME),
      ]),
    );

    const [trip] = ofClass(run, 'journey');
    expect(trip).toBeDefined();
    expect(trip?.location).toBeUndefined();
  });

  it('leaves a trip unlocated when nothing places it', async () => {
    const run = await importPath(
      androidFile([
        tripSegment('2024-03-07T08:00:00Z', undefined, ['ChIJfake_town_sintra01']),
        tripSegment('2024-03-08T08:00:00Z', '2024-03-08T20:00:00Z', []),
        visitSegment(
          '2024-03-07T10:00:00Z',
          '2024-03-07T12:00:00Z',
          'ChIJfake_sintra_cafe02',
          'UNKNOWN',
          '38.7980000°, -9.3880000°',
        ),
      ]),
    );

    expect(ofClass(run, 'journey').map((trip) => trip.location)).toEqual([undefined, undefined]);
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
  });
});

describe('google_timeline: points at the same instant', () => {
  it('keeps one fix per instant, the raw position with its accuracy', async () => {
    const point = '38.7139000°, -9.1335000°';
    const run = await importPath(
      androidFile(
        [
          // Two path segments that share their boundary point, as Google splits a long path.
          {
            startTime: '2024-04-01T10:00:00Z',
            endTime: '2024-04-01T10:02:00Z',
            timelinePath: [
              { point: '38.7130000°, -9.1330000°', time: '2024-04-01T10:00:00Z' },
              { point, time: '2024-04-01T10:02:00Z' },
            ],
          },
          {
            startTime: '2024-04-01T10:02:00Z',
            endTime: '2024-04-01T10:04:00Z',
            timelinePath: [
              { point, time: '2024-04-01T10:02:00Z' },
              { point: '38.7145000°, -9.1340000°', time: '2024-04-01T10:04:00Z' },
            ],
          },
        ],
        [{ position: { LatLng: point, accuracyMeters: 8, timestamp: '2024-04-01T10:02:00Z' } }],
      ),
    );

    const points = ofClass(run, 'location');
    const hashes = points.map((item) => hashItem(item, 'google_timeline'));
    // Five records, three instants. Staging keeps the first record of a key and `ci.position` one fix per user and
    // time, so the copies fall away; the raw position is read first and is the one kept.
    expect(points).toHaveLength(5);
    expect(new Set(hashes).size).toBe(3);
    const first = points.find((item) => item.timestamp?.toISOString() === '2024-04-01T10:02:00.000Z');
    expect(first?.metadata).toEqual({ Accuracy: 8 });
    expect(first?.location).toEqual({ latitude: 38.7139, longitude: -9.1335 });
  });
});

/** The visits the import names Home or Work, where it keeps them private. */
function isPrivateVisit(item: Item): boolean {
  return (
    item.classification === 'visit' && (item.metadata?.Name === 'Home' || item.metadata?.Name === 'Work')
  );
}

/** A Takeout month file's place visit. */
function takeoutVisit(
  start: string,
  end: string,
  placeId: string,
  semanticType: string,
  name: string,
): unknown {
  return {
    placeVisit: {
      location: { latitudeE7: 387365000, longitudeE7: -91425000, placeId, semanticType, name },
      duration: { startTimestamp: start, endTimestamp: end },
    },
  };
}

/** Two Takeout months: work unlabelled in June, labelled in July. */
function writeTwoMonths(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '2019_JUNE.json'),
    JSON.stringify({
      timelineObjects: [
        takeoutVisit(
          '2019-06-03T10:00:00Z',
          '2019-06-03T12:00:00Z',
          'ChIJfake_cafe_000003',
          'TYPE_UNKNOWN',
          'Cafe Inventado',
        ),
        takeoutVisit(
          '2019-06-03T13:00:00Z',
          '2019-06-03T18:00:00Z',
          'ChIJfake_work_000002',
          'TYPE_UNKNOWN',
          'Escritorio Inventado',
        ),
      ],
    }),
  );
  fs.writeFileSync(
    path.join(dir, '2019_JULY.json'),
    JSON.stringify({
      timelineObjects: [
        takeoutVisit(
          '2019-07-01T09:00:00Z',
          '2019-07-01T17:00:00Z',
          'ChIJfake_work_000002',
          'TYPE_WORK',
          'Escritorio Inventado',
        ),
      ],
    }),
  );
}

describe('google_timeline: home and work found anywhere in the file', () => {
  const CAFE = '38.7105000°, -9.1366000°';

  it('names a visit Home when Google labels its place home only later in the file', async () => {
    const run = await importPath(
      androidFile([
        visitSegment('2024-05-01T08:00:00Z', '2024-05-01T09:00:00Z', 'ChIJfake_home_000001', 'UNKNOWN', HOME),
        visitSegment('2024-05-01T10:00:00Z', '2024-05-01T11:00:00Z', 'ChIJfake_cafe_000003', 'UNKNOWN', CAFE),
        // No coordinates: named, but given no place name to geocode.
        {
          startTime: '2024-05-02T08:00:00Z',
          endTime: '2024-05-02T09:00:00Z',
          visit: { topCandidate: { placeId: 'ChIJfake_home_000001', semanticType: 'UNKNOWN' } },
        },
        // No place ID: matched by its coordinate.
        {
          startTime: '2024-05-02T18:00:00Z',
          endTime: '2024-05-02T19:00:00Z',
          visit: { topCandidate: { semanticType: 'UNKNOWN', placeLocation: { latLng: WORK } } },
        },
        visitSegment(
          '2024-05-03T09:00:00Z',
          '2024-05-03T17:00:00Z',
          'ChIJfake_work_000002',
          'INFERRED_WORK',
          WORK,
        ),
        visitSegment(
          '2024-05-03T20:00:00Z',
          '2024-05-04T07:00:00Z',
          'ChIJfake_home_000001',
          'INFERRED_HOME',
          HOME,
        ),
      ]),
    );

    const visits = ofClass(run, 'visit');
    expect(visits).toHaveLength(6);
    // Google's own label is kept as written; only the title and place name follow the place.
    expect(at(visits, '2024-05-01T08:00:00.000Z').metadata).toEqual({
      SemanticType: 'unknown',
      PlaceId: 'ChIJfake_home_000001',
      Name: 'Home',
      PrivatePlace: 'home',
      Place: 'Home',
    });
    expect(at(visits, '2024-05-01T08:00:00.000Z').location).toEqual({
      latitude: 38.7131,
      longitude: -9.1302,
    });
    expect(at(visits, '2024-05-02T08:00:00.000Z').metadata).toEqual({
      SemanticType: 'unknown',
      PlaceId: 'ChIJfake_home_000001',
      Name: 'Home',
      PrivatePlace: 'home',
    });
    expect(at(visits, '2024-05-02T18:00:00.000Z').metadata).toEqual({
      SemanticType: 'unknown',
      Name: 'Work',
      PrivatePlace: 'work',
      Place: 'Work',
    });
    expect(at(visits, '2024-05-01T10:00:00.000Z').metadata).toEqual({
      SemanticType: 'unknown',
      PlaceId: 'ChIJfake_cafe_000003',
    });
    expect(run.contents[0]?.counts.visits).toBe(6);
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
  });

  it('names a visit Home by the coordinate of a labelled visit that has no place ID either', async () => {
    const run = await importPath(
      androidFile([
        {
          startTime: '2024-05-01T08:00:00Z',
          endTime: '2024-05-01T09:00:00Z',
          visit: { topCandidate: { semanticType: 'UNKNOWN', placeLocation: { latLng: HOME } } },
        },
        visitSegment('2024-05-01T10:00:00Z', '2024-05-01T11:00:00Z', 'ChIJfake_cafe_000003', 'UNKNOWN', CAFE),
        {
          startTime: '2024-05-02T20:00:00Z',
          endTime: '2024-05-03T07:00:00Z',
          visit: { topCandidate: { semanticType: 'INFERRED_HOME', placeLocation: { latLng: HOME } } },
        },
      ]),
    );

    const visits = ofClass(run, 'visit');
    expect(at(visits, '2024-05-01T08:00:00.000Z').metadata).toEqual({
      SemanticType: 'unknown',
      Name: 'Home',
      PrivatePlace: 'home',
      Place: 'Home',
    });
    expect(at(visits, '2024-05-01T10:00:00.000Z').metadata?.Name).toBeUndefined();
    // Both home visits come before the cafe.
    expect(run.items.slice(0, 2).every(isPrivateVisit)).toBe(true);
  });

  it('emits every private visit before any other record of the file', async () => {
    const run = await importPath(
      androidFile(
        [
          {
            startTime: '2024-05-01T07:50:00Z',
            endTime: '2024-05-01T08:00:00Z',
            timelinePath: [{ point: HOME, time: '2024-05-01T07:55:00Z' }],
          },
          {
            startTime: '2024-05-01T09:00:00Z',
            endTime: '2024-05-01T10:00:00Z',
            activity: {
              start: { latLng: HOME },
              end: { latLng: CAFE },
              distanceMeters: 800,
              topCandidate: { type: 'WALKING' },
            },
          },
          tripSegment('2024-05-01T07:00:00Z', '2024-05-01T12:00:00Z', ['ChIJfake_cafe_000003']),
          visitSegment(
            '2024-05-01T10:00:00Z',
            '2024-05-01T11:00:00Z',
            'ChIJfake_cafe_000003',
            'UNKNOWN',
            CAFE,
          ),
          visitSegment(
            '2024-05-01T12:00:00Z',
            '2024-05-01T13:00:00Z',
            'ChIJfake_home_000001',
            'UNKNOWN',
            HOME,
          ),
          visitSegment(
            '2024-05-01T13:00:00Z',
            '2024-05-01T23:00:00Z',
            'ChIJfake_home_000001',
            'INFERRED_HOME',
            HOME,
          ),
        ],
        [{ position: { LatLng: HOME, accuracyMeters: 12, timestamp: '2024-05-01T07:58:00Z' } }],
      ),
    );

    const order = run.items.map(isPrivateVisit);
    expect(order).toEqual([true, true, false, false, false, false, false]);
    // The marker is on the private visits, the unlabelled one included, and on nothing else.
    expect(run.items.map((item) => item.metadata?.PrivatePlace)).toEqual([
      'home',
      'home',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(run.items[0]?.metadata?.SemanticType).toBe('unknown');
    expect(run.items.slice(2).map((item) => item.classification)).toEqual([
      'travel',
      'visit',
      'journey',
      'location',
      'location',
    ]);
  });

  it.each([
    // [what the import is handed, where the months sit inside it]
    ['a Semantic Location History folder', 'Semantic Location History', '2019'],
    ['a year folder on its own', '2019', ''],
    ['month files picked without their folders', '', ''],
  ])(
    'applies a label from one Takeout month to every month of %s, and emits those visits first',
    async (_layout, handed, inside) => {
      const target = path.join(tmpDir(), handed);
      writeTwoMonths(path.join(target, inside));

      const run = await importPath(target);
      expect(run.items.map((item) => [item.timestamp?.toISOString(), item.metadata?.Name])).toEqual([
        ['2019-07-01T09:00:00.000Z', 'Work'],
        ['2019-06-03T13:00:00.000Z', 'Work'],
        ['2019-06-03T10:00:00.000Z', 'Cafe Inventado'],
      ]);
      expect(at(run.items, '2019-06-03T13:00:00.000Z').metadata).toEqual({
        SemanticType: 'unknown',
        PlaceId: 'ChIJfake_work_000002',
        Name: 'Work',
        PrivatePlace: 'work',
        Place: 'Work',
      });
      expect(run.contents).toHaveLength(1);
    },
  );

  it('marks a place private from the frequent places list when no visit there is labelled', async () => {
    const file = path.join(tmpDir(), 'Timeline.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        semanticSegments: [
          visitSegment(
            '2024-05-01T10:00:00Z',
            '2024-05-01T11:00:00Z',
            'ChIJfake_cafe_000003',
            'UNKNOWN',
            CAFE,
          ),
          visitSegment(
            '2024-05-01T12:00:00Z',
            '2024-05-01T23:00:00Z',
            'ChIJfake_home_000001',
            'UNKNOWN',
            HOME,
          ),
          visitSegment(
            '2024-05-02T09:00:00Z',
            '2024-05-02T17:00:00Z',
            'ChIJfake_work_000002',
            'UNKNOWN',
            WORK,
          ),
        ],
        rawSignals: [{ position: { LatLng: HOME, accuracyMeters: 9, timestamp: '2024-05-01T12:30:00Z' } }],
        // Last in the file, as the phone writes it.
        userLocationProfile: {
          frequentPlaces: [
            { placeId: 'ChIJfake_home_000001', placeLocation: HOME, label: 'HOME' },
            { placeId: 'ChIJfake_work_000002', placeLocation: WORK, label: 'WORK' },
            { placeId: 'ChIJfake_cafe_000003', placeLocation: CAFE },
          ],
          frequentTrips: [{ waypointIds: ['ChIJfake_home_000001', 'ChIJfake_work_000002'], mode: 'WALKING' }],
        },
      }),
    );

    const run = await importPath(file);
    expect(run.items.map((item) => [item.classification, item.metadata?.Name])).toEqual([
      ['visit', 'Home'],
      ['visit', 'Work'],
      ['visit', undefined],
      ['location', undefined],
    ]);
    expect(at(run.items, '2024-05-01T12:00:00.000Z').metadata).toEqual({
      SemanticType: 'unknown',
      PlaceId: 'ChIJfake_home_000001',
      Name: 'Home',
      PrivatePlace: 'home',
      Place: 'Home',
    });
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
  });
});

describe('google_timeline: recognition', () => {
  const importer = new GoogleTimelineFileImporter();
  const recognize = (target: string) =>
    importer.recognize({}, { filename: path.basename(target), fullPath: target });

  it('knows each layout by its content', async () => {
    expect((await recognize(ANDROID)).confidence).toBe(1);
    expect((await recognize(IPHONE)).confidence).toBe(1);
    expect((await recognize(TAKEOUT)).confidence).toBe(1);
  });

  it('knows an Android export whatever the phone named it', async () => {
    const dir = tmpDir();
    const renamed = path.join(dir, 'Zeitachse.json');
    fs.copyFileSync(ANDROID, renamed);
    expect((await recognize(renamed)).confidence).toBe(1);

    const run = await importPath(renamed);
    expect(ofClass(run, 'visit')).toHaveLength(5);
  });

  it('leaves Records.json to google_location', async () => {
    const legacy = path.join(FIXTURES, 'google-location-legacy');
    expect((await recognize(path.join(legacy, 'Records.json'))).confidence).toBe(0);

    const matches = await dataSourcesRecognize(
      {},
      { filename: 'google-location-legacy', fullPath: legacy },
      {},
      { descend: true },
    );
    const names = matches.map((match) => match.data_source.name);
    expect(names).toContain('google_location');
    expect(names).not.toContain('google_timeline');
  });

  it('ranks ahead of the catch-all for a phone export', async () => {
    const dir = path.dirname(ANDROID);
    const matches = await dataSourcesRecognize(
      {},
      { filename: path.basename(dir), fullPath: dir },
      {},
      { descend: true },
    );
    expect(matches[0]?.data_source.name).toBe('google_timeline');
    expect(matches[0]?.matchedPath).toBe(ANDROID);
  });

  it('claims the Takeout folder once, not each month', async () => {
    const root = path.join(FIXTURES, 'google-timeline-takeout');
    const matches = await dataSourcesRecognize(
      {},
      { filename: 'google-timeline-takeout', fullPath: root },
      {},
      {
        descend: true,
      },
    );
    const timeline = matches.filter((match) => match.data_source.name === 'google_timeline');
    expect(timeline.map((match) => match.matchedPath)).toEqual([TAKEOUT]);
  });

  it('claims a year folder, or month files picked together, as one unit, but only when that is all it holds', async () => {
    const claimed = async (dir: string) =>
      (await dataSourcesRecognize({}, { filename: path.basename(dir), fullPath: dir }, {}, { descend: true }))
        .filter((match) => match.data_source.name === 'google_timeline')
        .map((match) => match.matchedPath);

    const year = path.join(tmpDir(), '2019');
    writeTwoMonths(year);
    fs.writeFileSync(path.join(year, '.DS_Store'), '');
    expect(await claimed(year)).toEqual([year]);

    const picked = tmpDir();
    writeTwoMonths(picked);
    expect(await claimed(picked)).toEqual([picked]);

    // Something else beside them: each month is its own unit, and the folder is left to the other importers.
    const mixed = tmpDir();
    writeTwoMonths(mixed);
    fs.writeFileSync(path.join(mixed, 'notes.txt'), 'made-up');
    expect((await claimed(mixed)).sort()).toEqual(
      [path.join(mixed, '2019_JULY.json'), path.join(mixed, '2019_JUNE.json')].sort(),
    );

    // A month name on a file that is not a Timeline month: not claimed at all.
    const odd = tmpDir();
    writeTwoMonths(odd);
    fs.writeFileSync(path.join(odd, '2019_AUGUST.json'), '{"something": []}');
    expect(await claimed(odd)).not.toContain(odd);
  });

  it('claims a Takeout folder from its listing alone, but only by its name and shape', async () => {
    const named = path.join(tmpDir(), 'Semantic Location History');
    fs.mkdirSync(path.join(named, '2020'), { recursive: true });
    fs.writeFileSync(path.join(named, '2020', '2020_MARCH.json'), '');
    expect((await recognize(named)).confidence).toBe(0.9);

    const other = path.join(tmpDir(), 'notes');
    fs.mkdirSync(path.join(other, '2020'), { recursive: true });
    fs.writeFileSync(path.join(other, '2020', '2020_MARCH.json'), '');
    expect((await recognize(other)).confidence).toBe(0);
  });

  it('does not claim other JSON', async () => {
    const dir = tmpDir();
    const cases: Record<string, string> = {
      'list.json': '[{"startTime": "2024-01-01", "name": "x"}]',
      'object.json': '{"locations": [{"latitudeE7": 1}]}',
      'nested.json': '{"data": {"semanticSegments": []}}',
      'Timeline.txt': fs.readFileSync(ANDROID, 'utf8'),
    };
    for (const [name, text] of Object.entries(cases)) {
      fs.writeFileSync(path.join(dir, name), text);
      expect((await recognize(path.join(dir, name))).confidence).toBe(0);
    }
  });

  it('follows no symlink out of a Takeout folder', async () => {
    const outside = tmpDir();
    fs.mkdirSync(path.join(outside, '2021'));
    fs.copyFileSync(
      path.join(TAKEOUT, '2019', '2019_JUNE.json'),
      path.join(outside, '2021', '2021_JUNE.json'),
    );
    const root = path.join(tmpDir(), 'Semantic Location History');
    fs.mkdirSync(path.join(root, '2022'), { recursive: true });
    fs.symlinkSync(path.join(outside, '2021'), path.join(root, '2021'));
    fs.symlinkSync(path.join(outside, '2021', '2021_JUNE.json'), path.join(root, '2022', '2022_JUNE.json'));

    expect((await recognize(root)).confidence).toBe(0);
    expect((await importPath(root)).items).toHaveLength(0);
  });
});

describe('google_timeline: damaged and hostile files', () => {
  it('keeps what a cut-short export held and says it was cut', async () => {
    const text = fs.readFileSync(ANDROID, 'utf8');
    const cut = text.slice(0, text.indexOf('"timelineMemory"'));
    const file = path.join(tmpDir(), 'Timeline.json');
    fs.writeFileSync(file, cut);

    const run = await importPath(file);
    expect(ofClass(run, 'visit')).toHaveLength(3);
    expect(ofClass(run, 'travel')).toHaveLength(1);
    expect(ofClass(run, 'location')).toHaveLength(4);
    expect(run.drops).toEqual({ unreadable_file: 1 });
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
    expect(run.logged).toContain('read Google Timeline file failed');
  });

  it('skips a segment too long to hold, once', async () => {
    const file = path.join(tmpDir(), 'Timeline.json');
    const huge = 'x'.repeat(MAX_SEGMENT_LENGTH + 10);
    fs.writeFileSync(
      file,
      `{"semanticSegments": [{"startTime": "2024-01-01T00:00:00Z", "visit": {"note": "${huge}"}}, ` +
        '{"startTime": "2024-01-02T00:00:00Z", "endTime": "2024-01-02T01:00:00Z", ' +
        '"visit": {"topCandidate": {"semanticType": "UNKNOWN", "placeLocation": {"latLng": "38.71°, -9.13°"}}}}]}',
    );

    const run = await importPath(file);
    expect(ofClass(run, 'visit')).toHaveLength(1);
    expect(run.drops).toEqual({ oversized_entry: 1 });
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
  });

  it('counts broken segments and bad times once each', async () => {
    const file = path.join(tmpDir(), 'Timeline.json');
    fs.writeFileSync(
      file,
      '{"semanticSegments": [' +
        '{"startTime": "2024-01-01T00:00:00Z", "visit": {oops}},' +
        '{"endTime": "2024-01-01T01:00:00Z", "visit": {}},' +
        '{"startTime": "yesterday", "activity": {}},' +
        '{"startTime": "2024-01-01T00:00:00Z", "somethingNew": {}},' +
        '{"startTime": "2024-01-01T00:00:00Z", "timelinePath": [{"point": "999°, 0°", "time": "2024-01-01T00:01:00Z"}, {"point": "38.7°, -9.1°"}]}' +
        ']}',
    );

    const run = await importPath(file);
    expect(run.items).toHaveLength(0);
    expect(run.drops).toEqual({
      malformed_entry: 1,
      segment_without_time: 1,
      invalid_timestamp: 1,
      unknown_segment: 1,
      position_without_fix: 1,
      position_without_time: 1,
    });
    expect(run.consumed).toBe(totalDrops(run));
  });

  it('honours the import timeframe', async () => {
    const run = await importPath(ANDROID, {
      since: new Date('2024-06-05T00:00:00Z'),
      until: new Date('2024-06-30T00:00:00Z'),
    });
    expect(ofClass(run, 'visit')).toHaveLength(2);
    expect(ofClass(run, 'travel')).toHaveLength(1);
    expect(ofClass(run, 'journey')).toHaveLength(1);
    expect(run.drops.outside_timeframe).toBe(3 + 1 + 6);
    expect(run.consumed).toBe(run.items.length + totalDrops(run));
  });

  it('does not throw on garbage or an empty file', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'garbage.json'), '\u0000\u0001 not json {[');
    fs.writeFileSync(path.join(dir, 'empty.json'), '');
    for (const name of ['garbage.json', 'empty.json']) {
      const run = await importPath(path.join(dir, name));
      expect(run.items).toHaveLength(0);
    }
  });

  it('classifies every drop slug it uses', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'google_timeline.ts'), 'utf8');
    const slugs = [...source.matchAll(/\bdrop\??\.?\(?\s*'([a-z0-9_]+)'/g)].map(
      (match) => match[1] as string,
    );
    expect(slugs.length).toBeGreaterThan(5);
    for (const slug of slugs) {
      expect(dropReasonFor(slug)).not.toBe(UNCLASSIFIED);
    }
  });
});

describe('google_timeline: value normalizing', () => {
  it('reads the three coordinate spellings and rejects impossible ones', () => {
    expect(parseLatLng('38.7139000°, -9.1335000°')).toEqual({ lat: 38.7139, lon: -9.1335 });
    expect(parseLatLng('geo:38.713900,-9.133500')).toEqual({ lat: 38.7139, lon: -9.1335 });
    expect(parseLatLng({ latitudeE7: 387139000, longitudeE7: -91335000 })).toEqual({
      lat: 38.7139,
      lon: -9.1335,
    });
    expect(parseLatLng('0°, 0°')).toBeUndefined();
    expect(parseLatLng('91°, 0°')).toBeUndefined();
    expect(parseLatLng('geo:abc')).toBeUndefined();
    expect(parseLatLng(42)).toBeUndefined();
  });

  it('unwraps E7 values written as unsigned integers', () => {
    expect(fromE7(387139000, 4_294_967_296 - 91_335_000)).toEqual({ lat: 38.7139, lon: -9.1335 });
  });

  it('reads ISO times and epoch milliseconds, and refuses nonsense', () => {
    expect(parseTime('2024-06-01T00:00:00.000+01:00')).toEqual({
      ok: true,
      date: new Date('2024-05-31T23:00:00Z'),
    });
    expect(parseTime('1559372400000')).toEqual({ ok: true, date: new Date('2019-06-01T07:00:00Z') });
    expect(parseTime(undefined)).toEqual({ ok: false, missing: true });
    expect(parseTime('soon')).toEqual({ ok: false, missing: false });
    expect(parseTime('0')).toEqual({ ok: false, missing: false });
  });

  it('normalizes Google labels', () => {
    expect(normalizeSemanticType('INFERRED_HOME')).toBe('home');
    expect(normalizeSemanticType('Home')).toBe('home');
    expect(normalizeSemanticType('TYPE_WORK')).toBe('work');
    expect(normalizeSemanticType('TYPE_ALIASED_LOCATION')).toBe('aliased_location');
    expect(normalizeSemanticType('SEARCHED_ADDRESS')).toBe('searched_address');
    expect(normalizeSemanticType(undefined)).toBe('unknown');
    expect(normalizeActivityType('in passenger vehicle')).toBe('IN_PASSENGER_VEHICLE');
    expect(normalizeActivityType('WALKING')).toBe('WALKING');
    expect(normalizeActivityType('')).toBe('UNKNOWN_ACTIVITY_TYPE');
    expect(travelTitle('IN_SUBWAY', 800)).toBe('Subway, 800 m');
    expect(travelTitle('KAYAKING', undefined)).toBe('Kayaking');
  });

  it('tells the layouts apart from their first bytes', () => {
    expect(layoutFromHead('\uFEFF{"semanticSegments": [')).toBe('android');
    expect(layoutFromHead('{\n  "rawSignals": [')).toBe('android');
    expect(layoutFromHead('[{"endTime": "x", "startTime": "y", "visit": {"topCandidate": {}}}')).toBe(
      'iphone',
    );
    expect(layoutFromHead('{"timelineObjects": [')).toBe('takeout');
    expect(layoutFromHead('{"locations": [')).toBeNull();
    expect(layoutFromHead('[1, 2, 3]')).toBeNull();
  });
});
