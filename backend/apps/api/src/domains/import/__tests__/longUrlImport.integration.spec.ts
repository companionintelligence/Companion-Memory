import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { DataSource } from 'typeorm';

import type { LoggerService } from '@ci/common/logging';
import { BrowserActivityEntity, BrowserActivityService } from '@ci/domains/browser-activity';
import type { EventService } from '@ci/domains/events';
import {
  EntityIdentifierEntity,
  EntityIdentifierService,
  GraphIngestService,
  NodeEntity,
  RelationshipEntity as GraphRelationshipEntity,
} from '@ci/domains/graph';
import {
  BaseEntity,
  ContentBaseEntity,
  ContentEntity,
  ContentService,
  EventBaseEntity,
  EventEntity,
  GraphDeltaWriter,
  GraphNodeEntity,
  RelationshipEntity,
} from '@ci/domains/memory';
import { UserEntity } from '@ci/domains/user';

import { dataSourceConnection } from '../../__tests__/support/databaseConnection';
import { GRAPH_ENTITY_ENTITIES } from '../../__tests__/support/graphEntityServices';
import '../datasources/chromium';
import '../datasources/firefox';
import '../datasources/google_chrome';
import { allDataSources } from '../datasources/registry';
import type { ImportParams } from '../datasources/timeline';
import { PushStage } from '../stages/PushStage';
import type { StageRunContext } from '../types';

import {
  createStagingHarness,
  IMPORT_DATABASE_ENV,
  importDatabase,
  type StagingHarness,
} from './support/stagingHarness';

/**
 * A browser keeps URLs of any length, and a btree index entry stops at about
 * 2.7KB. The browser identity is the URL plus a time, and it was indexed as it
 * stood in staging, on the destination row and in the provenance ledger, so one
 * long URL failed the whole import.
 *
 * Real Postgres, because the limit IS the index. The destinations are the real
 * browser-activity and content services, since each has its own unique index.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/longUrlImport.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(120_000);

/** Random, so Postgres cannot compress it under the index limit. */
const longUrl = (chars: number) =>
  `https://example.com/redirect?state=${randomBytes(chars).toString('base64url').slice(0, chars)}`;

const chromeTime = (ms: number) => (BigInt(ms) + 11_644_473_600_000n) * 1000n;

interface BrowserData {
  visits?: Array<{ url: string; ms: number }>;
  downloads?: Array<{ url: string; ms: number }>;
  bookmarks?: Array<{ url: string; ms: number }>;
}

/** A Chromium profile: the `History` database and the `Bookmarks` JSON. */
async function chromiumProfile(dir: string, data: BrowserData): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const history = path.join(dir, 'History');
  const db = new Database(history);
  db.exec(`
    CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT);
    CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER);
    CREATE TABLE downloads (id INTEGER PRIMARY KEY, guid TEXT, target_path TEXT, start_time INTEGER,
      received_bytes INTEGER, total_bytes INTEGER, state INTEGER, mime_type TEXT, referrer TEXT, tab_url TEXT);
    CREATE TABLE downloads_url_chains (id INTEGER, chain_index INTEGER, url TEXT);
  `);
  (data.visits ?? []).forEach(({ url, ms }, index) => {
    db.prepare('INSERT INTO urls (id, url, title) VALUES (?, ?, ?)').run(index + 1, url, `Page ${index}`);
    db.prepare('INSERT INTO visits (url, visit_time) VALUES (?, ?)').run(index + 1, chromeTime(ms));
  });
  (data.downloads ?? []).forEach(({ url, ms }, index) => {
    db.prepare('INSERT INTO downloads (id, guid, target_path, start_time, state) VALUES (?, ?, ?, ?, 1)').run(
      index + 1,
      `guid-${index}`,
      '/downloads/file.bin',
      chromeTime(ms),
    );
    db.prepare('INSERT INTO downloads_url_chains (id, chain_index, url) VALUES (?, 0, ?)').run(
      index + 1,
      url,
    );
  });
  db.close();

  const bookmarks = path.join(dir, 'Bookmarks');
  await writeFile(
    bookmarks,
    JSON.stringify({
      roots: {
        bookmark_bar: {
          type: 'folder',
          name: 'Bar',
          children: (data.bookmarks ?? []).map(({ url, ms }, index) => ({
            type: 'url',
            name: `Saved ${index}`,
            url,
            date_added: String(chromeTime(ms)),
          })),
        },
      },
    }),
  );

  return [history, bookmarks];
}

/** A Firefox `places.sqlite` holding history and bookmarks. */
async function firefoxProfile(dir: string, data: BrowserData): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const places = path.join(dir, 'places.sqlite');
  const db = new Database(places);
  db.exec(`
    CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, description TEXT);
    CREATE TABLE moz_historyvisits (id INTEGER PRIMARY KEY, place_id INTEGER, visit_date INTEGER);
    CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, guid TEXT, type INTEGER, fk INTEGER,
      parent INTEGER, title TEXT, dateAdded INTEGER);
  `);
  let place = 0;
  const addPlace = (url: string) => {
    place += 1;
    db.prepare('INSERT INTO moz_places (id, url, title) VALUES (?, ?, ?)').run(place, url, `Page ${place}`);

    return place;
  };

  for (const { url, ms } of data.visits ?? []) {
    db.prepare('INSERT INTO moz_historyvisits (place_id, visit_date) VALUES (?, ?)').run(
      addPlace(url),
      ms * 1000,
    );
  }

  for (const { url, ms } of data.bookmarks ?? []) {
    db.prepare('INSERT INTO moz_bookmarks (type, fk, title, dateAdded) VALUES (1, ?, ?, ?)').run(
      addPlace(url),
      'Saved',
      ms * 1000,
    );
  }

  db.close();

  return [places];
}

/** A Google Takeout `Chrome/` folder: `History.json` and `Bookmarks.html`. */
async function takeoutExport(dir: string, data: BrowserData): Promise<string[]> {
  const chrome = path.join(dir, 'Chrome');
  await mkdir(chrome, { recursive: true });
  await writeFile(
    path.join(chrome, 'History.json'),
    JSON.stringify({
      'Browser History': (data.visits ?? []).map(({ url, ms }) => ({
        url,
        title: 'Page',
        time_usec: ms * 1000,
      })),
    }),
  );
  const links = (data.bookmarks ?? [])
    .map(({ url, ms }) => `<DT><A HREF="${url}" ADD_DATE="${Math.floor(ms / 1000)}">Saved</A>`)
    .join('\n');
  await writeFile(
    path.join(chrome, 'Bookmarks.html'),
    `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p>\n${links}\n</DL>`,
  );

  return [dir];
}

describeWithDatabase(`importing browser history with very long URLs (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;
  let destinations: DataSource;
  let browserActivity: BrowserActivityService;
  let push: PushStage;
  let tree: string;

  const logger = {
    setContext: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  } as unknown as LoggerService;
  const events = { send: jest.fn(async () => ['job']) } as unknown as EventService;

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());
    tree = await mkdtemp(path.join(os.tmpdir(), 'ci-long-url-'));

    destinations = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(IMPORT_DATABASE_ENV),
      entities: [
        BrowserActivityEntity,
        EventEntity,
        BaseEntity,
        EventBaseEntity,
        ContentEntity,
        ContentBaseEntity,
        GraphNodeEntity,
        RelationshipEntity,
        UserEntity,
        ...GRAPH_ENTITY_ENTITIES,
      ],
      synchronize: false,
      extra: { options: '-c search_path=ci,public' },
    });
    await destinations.initialize();

    browserActivity = new BrowserActivityService(
      destinations.getRepository(BrowserActivityEntity),
      events,
      logger,
      destinations,
    );
    const contents = new ContentService(
      destinations.getRepository(ContentEntity),
      destinations.getRepository(ContentBaseEntity),
      destinations.getRepository(EventEntity),
      events,
      new GraphDeltaWriter(destinations, logger),
    );
    const graph = new GraphIngestService(
      harness.dataSource.getRepository(NodeEntity),
      harness.dataSource.getRepository(GraphRelationshipEntity),
      new EntityIdentifierService(harness.dataSource.getRepository(EntityIdentifierEntity), logger),
      logger,
      new GraphDeltaWriter(harness.dataSource, logger),
    );
    // Browser records route only to browser-activity and content.
    const unused = {} as never;
    push = new PushStage(
      harness.dataSource,
      unused,
      contents,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      browserActivity,
      graph,
      events,
      logger,
    );
  });

  afterAll(async () => {
    if (destinations?.isInitialized) {
      for (const table of ['record_sources', 'browser_activity', 'content']) {
        await destinations.query(`DELETE FROM ci.${table} WHERE user_id = $1::uuid`, [harness.userId]);
      }

      await destinations.destroy();
    }

    await teardown();
    await rm(tree, { recursive: true, force: true });
  });

  /** Parse `files` with an importer into a fresh run, then push it. */
  async function runImport(importerName: string, files: string[]) {
    const importer = allDataSources()
      .find((source) => source.name === importerName)
      ?.newFileImporter?.();
    if (!importer) {
      throw new Error(`missing importer ${importerName}`);
    }

    const { writer, runId } = await harness.writerFor(importerName);
    for (const fullPath of files) {
      await importer.fileImport({}, { filename: path.basename(fullPath), fullPath }, {
        pipeline: writer,
        timeframe: {},
        log: () => {},
      } as unknown as ImportParams);
    }

    await writer.settled();

    const context: StageRunContext = {
      userId: harness.userId,
      runId,
      stageId: '44444444-4444-4444-8444-444444444444',
      scratchDir: tree,
      progress: async () => undefined,
    };

    return push.run(context);
  }

  const activityRows = () =>
    destinations.query<Array<{ action_type: string; url: string; source_system: string; source_id: string }>>(
      `SELECT action_type, url, source_system, source_id FROM ci.browser_activity
        WHERE user_id = $1::uuid ORDER BY source_system, action_type, url`,
      [harness.userId],
    );
  const contentRows = () =>
    destinations.query<Array<{ url: string; source_system: string; source_id: string }>>(
      `SELECT url, source_system, source_id FROM ci.content
        WHERE user_id = $1::uuid ORDER BY source_system, url`,
      [harness.userId],
    );
  const clear = async () => {
    for (const table of ['record_sources', 'browser_activity', 'content']) {
      await destinations.query(`DELETE FROM ci.${table} WHERE user_id = $1::uuid`, [harness.userId]);
    }
  };

  beforeEach(clear);

  it('imports visits, downloads and bookmarks from all three importers, and re-imports them as duplicates', async () => {
    const long = longUrl(4000);
    const normal = 'https://example.com/page';
    const visitMs = Date.UTC(2026, 0, 5, 12, 0, 0);
    const savedMs = Date.UTC(2026, 0, 4, 9, 30, 0);
    const profile: BrowserData = {
      visits: [
        { url: long, ms: visitMs },
        { url: normal, ms: visitMs + 1000 },
      ],
      downloads: [{ url: long, ms: visitMs + 2000 }],
      bookmarks: [{ url: long, ms: savedMs }],
    };

    const chromium = await chromiumProfile(path.join(tree, 'chromium'), profile);
    const firefox = await firefoxProfile(path.join(tree, 'firefox'), profile);
    // The same Chrome visit and bookmark as Takeout reports them.
    const takeout = await takeoutExport(path.join(tree, 'takeout'), {
      visits: [{ url: long, ms: visitMs }],
      bookmarks: [{ url: long, ms: savedMs }],
    });

    for (const [name, files] of [
      ['chromium', chromium],
      ['firefox', firefox],
      ['google_chrome', takeout],
    ] as const) {
      const outcome = await runImport(name, files);
      expect(outcome.detail).toMatchObject({ failed: 0 });
    }

    const activity = await activityRows();
    expect(activity.map((row) => [row.source_system, row.action_type, row.url])).toEqual([
      ['chromium', 'download', long],
      ['chromium', 'visit', normal],
      ['chromium', 'visit', long],
      ['firefox', 'visit', normal],
      ['firefox', 'visit', long],
    ]);
    const content = await contentRows();
    // Takeout and the profile's own database described one Chrome bookmark.
    expect(content.map((row) => [row.source_system, row.url])).toEqual([
      ['chromium', long],
      ['firefox', long],
    ]);
    // The readable identity is unchanged for an ordinary URL.
    expect(activity.map((row) => row.source_id)).toContain(`visit:${visitMs + 1000}:${normal}`);

    const ledger = await destinations.query<Array<{ source_id: string }>>(
      `SELECT DISTINCT source_id FROM ci.record_sources WHERE user_id = $1::uuid`,
      [harness.userId],
    );
    expect(new Set(ledger.map((row) => row.source_id))).toEqual(
      new Set([...activity, ...content].map((row) => row.source_id)),
    );

    for (const [name, files] of [
      ['chromium', chromium],
      ['firefox', firefox],
      ['google_chrome', takeout],
    ] as const) {
      const outcome = await runImport(name, files);
      expect(outcome.detail).toMatchObject({ failed: 0, pushed: 0 });
    }

    expect(await activityRows()).toEqual(activity);
    expect(await contentRows()).toEqual(content);
  });

  it('matches rows stored under the readable identity before long ids were shortened', async () => {
    // The longest URL here is close to the limit but still fits every index,
    // so it could have been imported before and must keep the same identity.
    const urls = ['https://example.com/stored', longUrl(2500)];
    const ms = Date.UTC(2026, 1, 1, 8, 0, 0);

    await browserActivity.createMany(
      { userId: harness.userId },
      urls.map((url, index) => ({
        time: new Date(ms + index).toISOString(),
        url,
        action_type: 'visit',
        source_type: 'ci-import-tools',
        source_system: 'chromium',
        source_id: `visit:${ms + index}:${url}`,
      })),
    );

    const outcome = await runImport(
      'chromium',
      await chromiumProfile(path.join(tree, 'stored'), {
        visits: urls.map((url, index) => ({ url, ms: ms + index })),
      }),
    );

    expect(outcome.detail).toMatchObject({ failed: 0, pushed: 0, deduped: 2 });
    expect(await activityRows()).toHaveLength(2);
  });
});
