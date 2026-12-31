import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  CommunicationBaseEntity,
  CommunicationEntity,
  CommunicationService,
  GraphDeltaWriter,
} from '@ci/domains/memory';
import { UserEntity } from '@ci/domains/user';

import { dataSourceConnection } from '../../__tests__/support/databaseConnection';
import '../datasources/sms_backup_restore';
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
 * Texts and calls of an SMS Backup & Restore file, from the file to
 * `ci.communications`, against real Postgres: the parse, the push and the writes
 * are the real ones.
 *
 * The id of a text used to be made from its time alone, so a second text of that
 * time was left out (#2967). The texts people already have keep that id, and a
 * backup imported again must find them.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/savedTexts.integration] SKIPPED — ${importDatabase.reason}`);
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

/**
 * 1 January 2021, 12:00 UTC, and the ids a text and a picture message of that time are
 * stored under in people's databases.
 */
const NOON = 1609502400000;
const STORED_TEXT = '2807549fa536d46b952ac30b4990fc0f214fc192';
const STORED_PICTURE = '3f81045ad4d36c2624a22f55ef31dbd05e845ed5';

const sms = (body: string, address = '+15551234567', type = 1) =>
  `<sms address="${address}" date="${NOON}" type="${type}" body="${body}" contact_name="(Unknown)" />`;

const ON_MY_WAY = sms('On my way');
const CODE = sms('Your code is 4821', '+15557654321');
const PICTURE = `<mms _id="17" address="+15551234567" date="${NOON}" msg_box="1" contact_name="(Unknown)"><parts><part ct="image/jpeg" data="BwcH" /></parts></mms>`;

interface StoredCommunication {
  id: string;
  sourceId: string;
  content: string;
  participants: Record<string, unknown>;
}

describeWithDatabase(`an SMS Backup & Restore file (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;
  let memory: DataSource;
  let communications: CommunicationService;
  const dirs: string[] = [];

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());

    memory = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(IMPORT_DATABASE_ENV),
      entities: [BaseEntity, UserEntity, CommunicationBaseEntity, CommunicationEntity],
      synchronize: false,
      extra: { options: '-c search_path=ci,public', max: 4 },
    });
    await memory.initialize();

    communications = new CommunicationService(
      memory.getRepository(CommunicationEntity),
      { send: jest.fn(async () => []) } as unknown as EventService,
      logger(),
      memory,
      new GraphDeltaWriter(memory, logger()),
    );
  });

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    for (const sql of [
      `DELETE FROM ci.record_sources WHERE user_id = $1::uuid`,
      `DELETE FROM ci.graph_deltas WHERE owner_user_id = $1::uuid`,
      `DELETE FROM ci.relationships WHERE owner_user_id = $1::uuid`,
      `DELETE FROM ci.communications WHERE user_id = $1::uuid`,
      `UPDATE ci.users SET entity_id = NULL WHERE id = $1::uuid`,
      `DELETE FROM ci.entity_identifiers WHERE owner_user_id = $1::uuid`,
      `DELETE FROM ci.entities WHERE owner_user_id = $1::uuid`,
    ]) {
      await memory.query(sql, [harness.userId]);
    }
  });

  afterAll(async () => {
    if (memory?.isInitialized) {
      await memory.destroy();
    }

    await teardown?.();
  });

  /** A run whose folder holds a backup with these entries. */
  async function runOf(...entries: string[]): Promise<StageRunContext> {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-texts-'));

    dirs.push(scratchDir);
    fs.writeFileSync(
      path.join(scratchDir, 'sms-20210102090000.xml'),
      `<?xml version='1.0' encoding='UTF-8'?>\n<smses count="${entries.length}">${entries.join('')}</smses>`,
    );

    return {
      userId: harness.userId,
      runId: await harness.startRun(),
      stageId: randomUUID(),
      scratchDir,
      progress: async () => undefined,
    };
  }

  async function read(context: StageRunContext): Promise<void> {
    const { detail } = await new ParseStage(harness.dataSource, logger()).run(context);

    await harness.dataSource.query(
      `UPDATE ci_import.import_stages SET status = 'completed', detail = $2::jsonb
        WHERE run_id = $1::uuid AND kind = 'parse'`,
      [context.runId, JSON.stringify(detail)],
    );
  }

  /** Give the one message a run staged the id the released version gave it. */
  async function asReleased({ runId }: StageRunContext, id = STORED_TEXT): Promise<void> {
    const staged = await harness.dataSource.query<unknown[]>(
      `SELECT 1 FROM ci_import.staged_items WHERE run_id = $1::uuid`,
      [runId],
    );

    expect(staged).toHaveLength(1);
    await harness.dataSource.query(
      `UPDATE ci_import.staged_items SET content_hash = $2 WHERE run_id = $1::uuid`,
      [runId, id],
    );
  }

  /** What the media stage does: store the pictures of a run, and write their files on the message. */
  async function storePictures({ runId }: StageRunContext): Promise<void> {
    await harness.dataSource.query(
      `UPDATE ci_import.staged_items
          SET metadata = metadata || jsonb_build_object('AttachmentFileIds', jsonb_build_array($2::text))
        WHERE run_id = $1::uuid`,
      [runId, randomUUID()],
    );
  }

  async function push(context: StageRunContext): Promise<void> {
    const graph = new GraphIngestService(
      harness.dataSource.getRepository(NodeEntity),
      harness.dataSource.getRepository(RelationshipEntity),
      new EntityIdentifierService(harness.dataSource.getRepository(EntityIdentifierEntity), logger()),
      logger(),
      new GraphDeltaWriter(harness.dataSource, logger()),
    );
    const unused = {} as never;
    const stage = new PushStage(
      harness.dataSource,
      communications,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      unused,
      graph,
      { send: async () => [] } as never,
      logger(),
    );

    expect((await stage.run(context)).detail).toMatchObject({ failed: 0 });
  }

  async function importBackup(...entries: string[]): Promise<void> {
    const context = await runOf(...entries);

    await read(context);
    await push(context);
  }

  const stored = () =>
    memory.query<StoredCommunication[]>(
      `SELECT id, source_id AS "sourceId", content, participants_metadata AS participants
         FROM ci.communications WHERE user_id = $1::uuid ORDER BY content COLLATE "C"`,
      [harness.userId],
    );

  it('stores every text of one time once, however often the backup is imported', async () => {
    await importBackup(ON_MY_WAY, CODE, CODE);

    const first = await stored();

    expect(first.map(({ content }) => content)).toEqual(['On my way', 'Your code is 4821']);

    await importBackup(CODE, ON_MY_WAY);

    expect(await stored()).toEqual(first);
  });

  it('adds the text that an earlier version left out, and keeps the one it stored', async () => {
    const released = await runOf(ON_MY_WAY);

    await read(released);
    await asReleased(released);
    await push(released);

    const [onMyWay, ...none] = await stored();

    expect(onMyWay).toMatchObject({ sourceId: STORED_TEXT, content: 'On my way' });
    expect(none).toEqual([]);

    await importBackup(CODE, ON_MY_WAY);

    const both = await stored();

    expect(both).toEqual([onMyWay, expect.objectContaining({ content: 'Your code is 4821' })]);

    await importBackup(CODE, ON_MY_WAY);

    expect(await stored()).toEqual(both);
  });

  it('stores a picture message once, though its picture is another file in the second import', async () => {
    const released = await runOf(PICTURE);

    await read(released);
    await asReleased(released, STORED_PICTURE);
    await storePictures(released);
    await push(released);

    const first = await stored();

    expect(first).toEqual([expect.objectContaining({ sourceId: STORED_PICTURE })]);

    const again = await runOf(PICTURE);

    await read(again);
    await storePictures(again);
    await push(again);

    expect(await stored()).toEqual(first);
  });

  it('stores a text once when an update arrives while its backup is being read', async () => {
    const context = await runOf(ON_MY_WAY);

    await read(context);
    await asReleased(context);
    // The reading starts again, and the rows it had staged stay.
    await read(context);
    await push(context);

    expect(await stored()).toEqual([
      expect.objectContaining({ sourceId: STORED_TEXT, content: 'On my way' }),
    ]);
  });

  it('stores a call you made as from you to the person you called', async () => {
    const call = (type: number, name: string) =>
      `<call number="+15551234567" date="${NOON + type}" type="${type}" duration="42" contact_name="${name}" />`;

    await importBackup(call(1, 'Alex Rivera'), call(2, 'Sam Doe'));

    expect((await stored()).map(({ participants }) => participants)).toEqual([
      { from: 'Alex Rivera' },
      { from: 'Me', to: ['Sam Doe'] },
    ]);
  });
});
