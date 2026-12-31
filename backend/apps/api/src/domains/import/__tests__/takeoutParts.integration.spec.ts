import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ModuleRef } from '@nestjs/core';
import { DataSource } from 'typeorm';

import type { LoggerService } from '@ci/common/logging';
import type { EventService } from '@ci/domains/events';
import {
  EntityIdentifierEntity,
  EntityIdentifierService,
  GraphIngestService,
  NodeEntity,
  RelationshipEntity,
} from '@ci/domains/graph';
import {
  BaseEntity,
  CalendarEventService,
  ContentBaseEntity,
  ContentEntity,
  ContentService,
  EventBaseEntity,
  EventEntity,
  GraphDeltaWriter,
} from '@ci/domains/memory';
import { UserEntity } from '@ci/domains/user';

import { dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { unpackArchives } from '../archive/unpack';
import {
  details,
  LONG,
  PARTS,
  picture,
  type TakeoutZips,
  WHOLE,
  writeZips,
  YEAR,
} from '../datasources/__tests__/support/splitTakeout';
import '../datasources/google_photos';
import { MediaStage } from '../stages/MediaStage';
import { ParseStage } from '../stages/ParseStage';
import { PushStage } from '../stages/PushStage';
import type { StageRunContext } from '../types';

import {
  createStagingHarness,
  IMPORT_DATABASE_ENV,
  importDatabase,
  type StagingHarness,
} from './support/stagingHarness';

/**
 * A Google Photos export in several zips, from the zips to `ci.events`, against
 * real Postgres: unpack, parse, media and push are the real stages, and the
 * events, the content rows, the people and the graph are written by the real
 * services. Only the object store is a stand-in, which gives a file the id of
 * its bytes as the real one does.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/takeoutParts.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(120_000);

const logger = () =>
  ({
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }) as unknown as LoggerService;

const ROME = '41.9 12.5';
const PERSON = 'Made Up Person';

/** What a person sees of one photo. */
interface SeenPhoto {
  file: string;
  title: string;
  description: string | null;
  time: string;
  place: string | null;
  people: string[];
  /** The people the graph links to it. */
  linked: string[];
}

describeWithDatabase(`a Google Photos export in several parts (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;
  let memory: DataSource;
  let events: CalendarEventService;
  let contents: ContentService;
  const dirs: string[] = [];

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());

    memory = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(IMPORT_DATABASE_ENV),
      entities: [BaseEntity, UserEntity, ContentBaseEntity, ContentEntity, EventBaseEntity, EventEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public', max: 4 },
    });
    await memory.initialize();

    const signals = { send: jest.fn(async () => []) } as unknown as EventService;
    const deltas = new GraphDeltaWriter(memory, logger());

    events = new CalendarEventService(
      memory.getRepository(EventEntity),
      memory.getRepository(EventBaseEntity),
      signals,
      memory,
      deltas,
      undefined,
      // The pipeline's side of a corrected time or place, tested in its domain.
      {
        get: () => ({ reopenTimeDecisions: async () => 0, reopenLocationDecisions: async () => 0 }),
      } as unknown as ModuleRef,
    );
    contents = new ContentService(
      memory.getRepository(ContentEntity),
      memory.getRepository(ContentBaseEntity),
      memory.getRepository(EventEntity),
      signals,
      deltas,
    );
  });

  async function forgetEverything(): Promise<void> {
    const user = [harness.userId];

    for (const sql of [
      `DELETE FROM ci.record_sources WHERE user_id = $1::uuid`,
      `DELETE FROM ci.graph_deltas WHERE owner_user_id = $1::uuid`,
      `DELETE FROM ci.relationships WHERE owner_user_id = $1::uuid`,
      `DELETE FROM ci.content WHERE user_id = $1::uuid`,
      `DELETE FROM ci.events WHERE user_id = $1::uuid`,
      `UPDATE ci.users SET entity_id = NULL WHERE id = $1::uuid`,
      `DELETE FROM ci.entity_identifiers WHERE owner_user_id = $1::uuid`,
      `DELETE FROM ci.entities WHERE owner_user_id = $1::uuid`,
    ]) {
      await memory.query(sql, user);
    }
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    await forgetEverything();
  });

  afterAll(async () => {
    if (memory?.isInitialized) {
      await memory.destroy();
    }

    await teardown?.();
  });

  /**
   * One import of these zips, as the run after an upload does it. With `cutOff`
   * the push fails at first, and is tried again.
   */
  async function importZips(zips: TakeoutZips, { cutOff = false } = {}): Promise<string> {
    const runId = await harness.startRun();
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takeout-parts-'));
    const context: StageRunContext = {
      userId: harness.userId,
      runId,
      stageId: randomUUID(),
      scratchDir,
      progress: async () => undefined,
    };

    dirs.push(scratchDir);
    await writeZips(scratchDir, zips);
    await unpackArchives(scratchDir, undefined, { deleteArchives: true });

    const parsed = await new ParseStage(harness.dataSource, logger()).run(context);

    await harness.dataSource.query(
      `UPDATE ci_import.import_stages SET status = 'completed', detail = $2::jsonb
        WHERE run_id = $1::uuid AND kind = 'parse'`,
      [runId, JSON.stringify(parsed.detail)],
    );

    const store = {
      uploadWithDedupInfo: async (_ctx: unknown, file: { path: string }) => {
        const hash = createHash('sha256').update(fs.readFileSync(file.path)).digest('hex');

        // A uuid of the bytes, so that the same photo is the same file in every run.
        return {
          file: { id: hash.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-8$4-$5'), hash },
        };
      },
    };

    // Nothing is saved yet, so nothing is asked of the message service.
    await new MediaStage(harness.dataSource, store as never, contents, {} as never, logger()).run(context);

    const identifiers = new EntityIdentifierService(
      harness.dataSource.getRepository(EntityIdentifierEntity),
      logger(),
    );
    const graph = new GraphIngestService(
      harness.dataSource.getRepository(NodeEntity),
      harness.dataSource.getRepository(RelationshipEntity),
      identifiers,
      logger(),
      new GraphDeltaWriter(harness.dataSource, logger()),
    );
    const unused = {} as never;
    const pushStage = new PushStage(
      harness.dataSource,
      unused,
      contents,
      events,
      unused,
      unused,
      unused,
      unused,
      unused,
      // A photo with a place is a position too. Not what is looked at here.
      { create: async () => undefined } as never,
      unused,
      graph,
      { send: async () => [] } as never,
      logger(),
    );

    if (cutOff) {
      await expect(pushStage.run(context)).rejects.toThrow('cut off');
    }

    expect((await pushStage.run(context)).detail).toMatchObject({ failed: 0 });

    return runId;
  }

  /** Every photo and video in memory, by file name. */
  async function inMemory(): Promise<SeenPhoto[]> {
    const rows = await memory.query<Array<SeenPhoto & { time: Date }>>(
      `SELECT e.metadata->>'filename' AS file, base.name AS title, base.description,
              e.start_time AS time,
              ST_Y(e.location_coordinates::geometry) || ' ' || ST_X(e.location_coordinates::geometry) AS place,
              ARRAY(SELECT p.name FROM ci.entities p
                     WHERE p.entity_id = ANY(e.participant_entity_ids) ORDER BY p.name) AS people,
              ARRAY(SELECT p.name FROM ci.relationships r JOIN ci.entities p ON p.entity_id = r.from_entity_id
                     WHERE r.to_entity_id = e.event_id AND r.relationship_type = 'PARTICIPATED_IN'
                     ORDER BY p.name) AS linked
         FROM ci.events e
         JOIN ci.entities base ON base.entity_id = e.event_id
        WHERE e.user_id = $1::uuid AND NOT COALESCE(e.is_deleted, false)
        ORDER BY (e.metadata->>'filename') COLLATE "C", e.start_time`,
      [harness.userId],
    );

    return rows.map((row) => ({ ...row, time: row.time.toISOString() }));
  }

  /** The event of a photo, by its file name. The newest one when there are more. */
  async function eventOf(file: string): Promise<string> {
    const [{ id }] = await memory.query<Array<{ id: string }>>(
      `SELECT event_id AS id FROM ci.events WHERE user_id = $1::uuid AND metadata->>'filename' = $2
        ORDER BY created_at DESC`,
      [harness.userId, file],
    );

    return id;
  }

  /** When an event was last changed. */
  async function lastChange(): Promise<Date> {
    const [{ at }] = await memory.query<Array<{ at: Date }>>(
      `SELECT max(updated_at) AS at FROM ci.events WHERE user_id = $1::uuid`,
      [harness.userId],
    );

    return at;
  }

  /** The export as it used to go in: an import for each zip. */
  async function importOneByOne(zips: TakeoutZips): Promise<void> {
    for (const [name, entries] of Object.entries(zips)) {
      await importZips({ [name]: entries });
    }
  }

  it('puts the parts in memory as if Takeout had made one file', async () => {
    await importZips(WHOLE);

    const whole = await inMemory();

    expect(
      whole.map(({ file, title, place, people, linked }) => [file, title, place, people, linked]),
    ).toEqual([
      ['IMG_0001.jpg', 'album photo', ROME, [PERSON], []],
      ['IMG_0002-edited.jpg', 'IMG_0002-edited.jpg', null, [], []],
      ['IMG_0002.jpg', 'second photo', ROME, [], []],
      ['PXL_20230809_203449253.jpg', 'pixel', ROME, [PERSON], []],
      ['Screenshot_20231027_123303_Facebook(1).jpg', 'second screenshot', ROME, [], []],
      ['Screenshot_20231027_123303_Facebook.jpg', 'first screenshot', ROME, [], []],
      ['VID_0001.mp4', 'video', ROME, [], []],
      [`${LONG}P.jpg`, 'long name', ROME, [], []],
    ]);

    await forgetEverything();
    await importZips(PARTS);

    expect(await inMemory()).toEqual(whole);
  });

  it('completes the photos an earlier import saved without details, and makes no copies', async () => {
    await importZips(WHOLE);

    const whole = await inMemory();

    await forgetEverything();
    await importOneByOne(PARTS);

    const before = await inMemory();

    // Every photo is there once, all but one without its details.
    expect(before.filter(({ place }) => place === ROME).map(({ file }) => file)).toEqual(['IMG_0002.jpg']);
    expect(before.map(({ file }) => file)).toEqual(
      whole.map(({ file }) => file).filter((file) => file !== 'IMG_0002-edited.jpg'),
    );

    await importZips(PARTS);

    const after = await inMemory();

    expect(after.map((photo) => ({ ...photo, linked: [] }))).toEqual(whole);
    // The graph has them too. For a new photo a later step does that.
    expect(after.filter(({ linked }) => linked.length > 0).map(({ file, linked }) => [file, linked])).toEqual(
      [
        ['IMG_0001.jpg', [PERSON]],
        ['PXL_20230809_203449253.jpg', [PERSON]],
      ],
    );

    // Again: there is nothing left to do.
    const changed = await lastChange();

    await importZips(PARTS);

    expect(await inMemory()).toEqual(after);
    expect(await lastChange()).toEqual(changed);
  });

  it.each([
    ['', true],
    [', also of photos from before arrivals were recorded', false],
  ])('makes no copies when an import of all parts is cut off and goes on%s', async (_what, recorded) => {
    await importZips(WHOLE);

    const whole = await inMemory();

    await forgetEverything();
    await importOneByOne(PARTS);

    if (!recorded) {
      await memory.query(`DELETE FROM ci.record_sources WHERE user_id = $1::uuid`, [harness.userId]);
    }

    // The database is full when the first photo was found and is to be completed.
    jest
      .spyOn(events, 'update')
      .mockRejectedValueOnce(Object.assign(new Error('cut off'), { code: '53100' }));
    await importZips(PARTS, { cutOff: true });

    expect((await inMemory()).map((photo) => ({ ...photo, linked: [] }))).toEqual(whole);
  });

  it('leaves what a person changed on such a photo as it is', async () => {
    await importOneByOne(PARTS);

    const ctx = { userId: harness.userId };

    await events.update(ctx, await eventOf('IMG_0001.jpg'), {
      title: 'Lunch with Ada',
      description: 'By the fountain',
    });
    await events.update(ctx, await eventOf('VID_0001.mp4'), {
      start_time: new Date('2023-08-01T12:00:00Z'),
      location_coordinates: { type: 'Point', coordinates: [13, 43] },
    });
    await importZips(PARTS);

    const photos = Object.fromEntries((await inMemory()).map((photo) => [photo.file, photo]));

    expect(photos['IMG_0001.jpg']).toMatchObject({
      title: 'Lunch with Ada',
      description: 'By the fountain',
      place: ROME,
      people: [PERSON],
    });
    expect(photos['VID_0001.mp4']).toMatchObject({
      title: 'video',
      time: '2023-08-01T12:00:00.000Z',
      place: '43 13',
    });
  });

  it('does not bring back a photo that a person deleted', async () => {
    await importOneByOne(PARTS);
    await importZips(PARTS);
    await events.remove({ userId: harness.userId }, await eventOf('IMG_0001.jpg'));

    const rest = await inMemory();

    expect(rest.map(({ file }) => file)).not.toContain('IMG_0001.jpg');

    await importZips(PARTS);
    expect(await inMemory()).toEqual(rest);

    // Nor without its details.
    await importOneByOne(PARTS);
    expect(await inMemory()).toEqual(rest);
  });

  it('saves a photo again, with its details, that a person deleted while it had none', async () => {
    await importOneByOne(PARTS);
    await events.remove({ userId: harness.userId }, await eventOf('IMG_0001.jpg'));
    await importZips(PARTS);

    expect((await inMemory()).filter(({ file }) => file === 'IMG_0001.jpg')).toMatchObject([
      { title: 'album photo', place: ROME, people: [PERSON] },
    ]);
  });

  it('completes a photo when a person deleted the copy of it that had the details', async () => {
    await importOneByOne(PARTS);

    const photo = await eventOf('IMG_0001.jpg');
    const from = (system: string) =>
      memory.query(`UPDATE ci.events SET source_system = $2 WHERE event_id = $1::uuid`, [photo, system]);

    // An import used to save such a copy, because it did not find the photo.
    await from('elsewhere');
    await importZips(PARTS);
    await from('google_photos');

    const copy = await eventOf('IMG_0001.jpg');

    expect(copy).not.toBe(photo);
    await events.remove({ userId: harness.userId }, copy);
    await importZips(PARTS);

    expect((await inMemory()).filter(({ file }) => file === 'IMG_0001.jpg')).toMatchObject([
      { title: 'album photo', place: ROME, people: [PERSON] },
    ]);
  });

  it('replaces a place that was only estimated meanwhile', async () => {
    await importOneByOne(PARTS);
    // What the pipeline writes on a photo without a place (`enrich.event_location`).
    await memory.query(
      `UPDATE ci.events
          SET location_coordinates = ST_SetSRID(ST_MakePoint(1, 2), 4326)::geography, is_inferred = true,
              metadata = metadata || '{"location_source": "estimated"}',
              inference_sources = '{"method": "temporal_nn"}'
        WHERE user_id = $1::uuid AND location_coordinates IS NULL`,
      [harness.userId],
    );
    await importZips(PARTS);

    const photos = await inMemory();
    const estimated = await memory.query<Array<{ file: string }>>(
      `SELECT metadata->>'filename' AS file FROM ci.events
        WHERE user_id = $1::uuid AND (is_inferred OR metadata->>'location_source' = 'estimated')`,
      [harness.userId],
    );

    // An edited copy has no .json of its own, so its place is the estimate.
    expect(photos.filter(({ place }) => place !== ROME).map(({ file }) => file)).toEqual([
      'IMG_0002-edited.jpg',
    ]);
    expect(estimated).toEqual([]);
  });

  it('takes nothing from a complete photo when a part is imported again on its own', async () => {
    await importZips(PARTS);

    const whole = await inMemory();

    await importOneByOne(PARTS);

    expect(await inMemory()).toEqual(whole);
  });

  it('corrects the time of an edited copy and a motion clip with that of their photo', async () => {
    const zips = {
      'takeout-20260406T202814Z-001.zip': {
        [`${YEAR}/IMG_0003.HEIC`]: picture('still'),
        [`${YEAR}/IMG_0003-edited.HEIC`]: picture('edited still'),
        [`${YEAR}/IMG_0003.MP4`]: Buffer.from('clip'),
      },
      'takeout-20260406T202814Z-002.zip': {
        [`${YEAR}/IMG_0003.HEIC.supplemental-metadata.json`]: details('still'),
      },
    };

    await importOneByOne(zips);
    await importZips(zips);

    const photos = await inMemory();
    const times = (file: string) => photos.filter((photo) => photo.file === file).map(({ time }) => time);
    const [taken] = times('IMG_0003.HEIC');

    expect(taken).toMatch(/^2023-08-09/);
    expect(times('IMG_0003.HEIC')).toHaveLength(1);
    expect(times('IMG_0003-edited.HEIC')).toEqual([taken]);
    // The importer also gives a clip without a date of its own the time of its file.
    expect(times('IMG_0003.MP4')).toContain(taken);
  });

  it('keeps two photos apart that are the same picture', async () => {
    const twins = {
      'takeout-20260406T202814Z-001.zip': {
        [`${YEAR}/IMG_0004.jpg`]: picture('twin'),
        [`${YEAR}/IMG_0004(1).jpg`]: picture('twin'),
      },
      'takeout-20260406T202814Z-002.zip': {
        [`${YEAR}/IMG_0004.jpg.supplemental-metadata.json`]: details('first of two'),
        [`${YEAR}/IMG_0004.jpg.supplemental-metadata(1).json`]: details('second of two'),
      },
    };
    const titles = async () => (await inMemory()).map(({ title }) => title).sort();

    await importOneByOne(twins);
    await importZips(twins);

    expect(await titles()).toEqual(['first of two', 'second of two']);

    const changed = await lastChange();

    await importZips(twins);

    expect(await titles()).toEqual(['first of two', 'second of two']);
    expect(await lastChange()).toEqual(changed);
  });

  it('says of a run how many photos came without their details', async () => {
    const { 'takeout-20260406T202814Z-11-001.zip': _missing, ...others } = PARTS;
    const part = await importZips(others);
    const whole = await importZips(WHOLE);
    // A run that never read anything, and one that waits for its turn.
    const waiting = await harness.startRun();

    const runs = await harness.service.listRuns({ userId: harness.userId });
    const said = Object.fromEntries(runs.map((run) => [run.id, run.photosWithoutDetails]));

    expect(said[part]).toBe(1);
    expect(said[whole]).toBeNull();
    expect(said[waiting]).toBeNull();
  });
});
