import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EntityIdentifierEntity,
  EntityIdentifierService,
  GraphIngestService,
  NodeEntity,
  RelationshipEntity,
} from '@ci/domains/graph';
import { GraphDeltaWriter, PersonService } from '@ci/domains/memory';

import { mapBlueBubblesMessageToGraph } from '../datasources/bluebubbles';
import { EmailFileImporter } from '../datasources/email';
import type { FileImporter } from '../datasources/registry';
import type { ImportParams } from '../datasources/timeline';
import { VCardFileImporter } from '../datasources/vcard';
import type { ImportRunSource } from '../entities/ImportRunEntity';
import { PushStage } from '../stages/PushStage';
import type { StagedWriter } from '../staging/StagedWriter';
import type { StageRunContext } from '../types';

import { createStagingHarness, importDatabase, type StagingHarness } from './support/stagingHarness';

/**
 * A person the owner asked `memory.forget` to erase, and the next import that names them, in Postgres.
 *
 * The push makes a Person of everybody a file names and Memory has no row for. Forgetting somebody deletes
 * their row, so the next mailbox or the next text over the iMessage bridge used to bring them back.
 *
 * Each case imports the person, runs the real purge, and imports again. The parsers, staging, the graph
 * ingest and the push are the real ones. The services the push writes messages to are doubles: what the
 * communications double is handed is what Memory stores.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/forgottenPerson.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(60_000);

const OWNER = 'owner@home.example';
const ALEX = 'alex@home.example';
const CAROL = 'carol@home.example';
const DANA = 'dana@home.example';
const ALEX_MOBILE = '+12025550142';
const CAROL_MOBILE = '+12025550143';

interface Mail {
  Subject: string;
  From: string;
  To: string;
  Cc?: string;
}

interface Card {
  name: string;
  email?: string;
  phones?: string[];
}

/** An mbox of messages that came through a mail server. None has a delivery stamp, so the parser cannot tell who sent it. */
const mailbox = (messages: Mail[]) =>
  messages
    .map((headers) =>
      [
        'From sender@relay.example Mon Nov 30 09:00:00 2026',
        'Received: from mx.relay.example by mail.relay.example with SMTP; Mon, 30 Nov 2026 09:00:01 +0000',
        ...Object.entries(headers).map(([header, value]) => `${header}: ${value}`),
        'Date: Mon, 30 Nov 2026 09:00:00 +0000',
        `Message-ID: <${randomUUID()}@relay.example>`,
        '',
        'Hello',
        '',
      ].join('\n'),
    )
    .join('');

const addressBook = (cards: Card[]) =>
  cards
    .flatMap(({ name, email, phones = [] }) => [
      'BEGIN:VCARD',
      'VERSION:3.0',
      `FN:${name}`,
      ...(email ? [`EMAIL;TYPE=HOME:${email}`] : []),
      ...phones.map((phone) => `TEL;TYPE=CELL:${phone}`),
      'END:VCARD',
      '',
    ])
    .join('\r\n');

describeWithDatabase(`a forgotten person and the next import (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;
  let dir: string;
  let selfId: string;
  let graph: GraphIngestService;
  let identifiers: EntityIdentifierService;
  let people: PersonService;
  let stage: PushStage;
  const stored: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgotten-person-'));

    const logger = {
      setContext: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    } as never;
    const signals = { send: jest.fn(async () => ['job-1']) } as never;

    identifiers = new EntityIdentifierService(
      harness.dataSource.getRepository(EntityIdentifierEntity),
      logger,
    );
    graph = new GraphIngestService(
      harness.dataSource.getRepository(NodeEntity),
      harness.dataSource.getRepository(RelationshipEntity),
      identifiers,
      logger,
      new GraphDeltaWriter(harness.dataSource, logger),
    );
    // The purge runs on the entity manager alone.
    people = new PersonService({ manager: harness.dataSource.manager } as never, logger, signals);

    const record = (destination: string) =>
      jest.fn(async (_ctx: unknown, inputs: Array<Record<string, unknown>>) => {
        if (destination === 'communications') {
          stored.push(...inputs);
        }

        return inputs.map(() => ({ entity: { id: `${destination}-row` }, inserted: true }));
      });

    stage = new PushStage(
      harness.dataSource,
      { createManyDetailed: record('communications') } as never,
      { createManyDetailed: record('content') } as never,
      { createDetailed: record('events') } as never,
      { createManyDetailed: record('things') } as never,
      { upsertFromExtraction: jest.fn() } as never,
      { createManyDetailed: record('product_models') } as never,
      { createMany: jest.fn() } as never,
      { upsertForSubjects: jest.fn(async () => 0) } as never,
      { create: record('position') } as never,
      { createManyDetailed: record('browser_activity') } as never,
      graph,
      signals,
      logger,
    );

    selfId = (await graph.ensureSelfEntityForOwner({ userId: harness.userId }))!.id;
    await harness.dataSource.query(
      `UPDATE ci.entities SET properties = jsonb_set(properties, '{emails}', $2::jsonb) WHERE entity_id = $1::uuid`,
      [selfId, JSON.stringify([OWNER])],
    );
  });

  beforeEach(async () => {
    stored.length = 0;
    await harness.dataSource.query(`DELETE FROM ci.forgotten_identifiers WHERE owner_user_id = $1::uuid`, [
      harness.userId,
    ]);

    for (const table of ['entity_identifiers', 'entities']) {
      await harness.dataSource.query(
        `DELETE FROM ci.${table} WHERE owner_user_id = $1::uuid AND entity_id <> $2::uuid`,
        [harness.userId, selfId],
      );
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await teardown();
  });

  // ── Importing ─────────────────────────────────────────────────────────────

  const push = (runId: string) =>
    stage.run({
      userId: harness.userId,
      runId,
      stageId: randomUUID(),
      scratchDir: dir,
      progress: async () => undefined,
    } as StageRunContext);

  /** One run, from what `fill` stages to `ci.*`. Answers what the push reports. */
  async function importRun(
    dataSource: string,
    startedFrom: ImportRunSource,
    fill: (writer: StagedWriter) => Promise<void> | void,
  ) {
    const { writer, runId } = await harness.writerFor(dataSource);

    await harness.dataSource.query(`UPDATE ci_import.import_runs SET source = $2 WHERE id = $1::uuid`, [
      runId,
      startedFrom,
    ]);
    await fill(writer);
    await writer.settled();

    return { runId, ...(await push(runId)) };
  }

  const importFile = (
    importer: FileImporter,
    dataSource: string,
    filename: string,
    content: string,
    startedFrom: ImportRunSource,
  ) =>
    importRun(dataSource, startedFrom, async (pipeline) => {
      const fullPath = path.join(dir, filename);

      fs.writeFileSync(fullPath, content, 'utf8');
      await importer.fileImport({}, { filename, fullPath }, {
        pipeline,
        timeframe: {},
        log: () => {},
      } as unknown as ImportParams);
    });

  const importMail = (messages: Mail[]) =>
    importFile(new EmailFileImporter(), 'email', 'mail.mbox', mailbox(messages), 'wizard');

  const importAddressBook = (cards: Card[], startedFrom: ImportRunSource = 'wizard') =>
    importFile(new VCardFileImporter(), 'vcard', 'contacts.vcf', addressBook(cards), startedFrom);

  /** One text each, as the iMessage bridge delivers them. */
  const receiveTexts = (texts: Array<{ text: string; from: string }>) =>
    importRun('bluebubbles', 'connections', async (writer) => {
      for (const { text, from } of texts) {
        await writer.push(
          mapBlueBubblesMessageToGraph(
            {
              guid: randomUUID(),
              text,
              isFromMe: false,
              dateCreated: Date.parse('2026-11-30T09:00:00Z'),
              handle: { address: from },
            },
            undefined,
          ),
        );
      }
    });

  // ── What is there ─────────────────────────────────────────────────────────

  async function everybody(): Promise<Array<{ id: string; name: string }>> {
    return harness.dataSource.query(
      `SELECT entity_id::text AS id, name FROM ci.entities
        WHERE owner_user_id = $1::uuid AND entity_type = 'Person' AND entity_id <> $2::uuid
        ORDER BY name`,
      [harness.userId, selfId],
    );
  }

  const names = async () => (await everybody()).map(({ name }) => name);

  async function idOf(name: string): Promise<string> {
    const found = (await everybody()).filter((person) => person.name === name);

    expect(found).toHaveLength(1);

    return found[0].id;
  }

  const forget = async (name: string) => people.purge({ userId: harness.userId }, [await idOf(name)]);

  const message = (subject: string) => stored.find((row) => row.subject === subject);

  // ── Cases ─────────────────────────────────────────────────────────────────

  it('leaves a forgotten person off imported mail, and keeps the mail and everybody else on it', async () => {
    const before = await importMail([
      { Subject: 'Before', From: `Alex Doe <${ALEX}>`, To: OWNER, Cc: `Carol Poe <${CAROL}>` },
    ]);
    await forget('Alex Doe');

    const carol = await idOf('Carol Poe');
    const { runId, partial, detail } = await importMail([
      {
        Subject: 'From them',
        From: '"A. Doe" <Alex@Home.Example>',
        To: OWNER,
        Cc: `Carol Poe <${CAROL}>, Dana Roe <${DANA}>`,
      },
      { Subject: 'To them', From: OWNER, To: `Alex Doe <${ALEX}>`, Cc: `Carol Poe <${CAROL}>` },
    ]);

    expect(await names()).toEqual(['Carol Poe', 'Dana Roe']);
    expect(await idOf('Carol Poe')).toBe(carol);

    // Somebody wrote it to the owner. It must not read as sent by the owner because the sender is unknown.
    const received = message('From them')!;

    expect(received.direction).toBe('inbound');
    expect(received.from_entity_id).toBeUndefined();
    expect([...(received.to_entity_ids as string[])].sort()).toEqual([carol, await idOf('Dana Roe')].sort());
    expect(message('To them')).toMatchObject({
      direction: 'outbound',
      from_entity_id: selfId,
      to_entity_ids: [carol],
    });

    // Left out on purpose, so the import does not read as one that lost somebody.
    expect(partial).toBe(false);

    const entities = { resolved: 3, skipped: 1, unresolved: 0, failed: 0, forgotten: 1 };

    expect(detail).toMatchObject({ entities });
    // The same after the push is started over, and nothing about it in an import that left nobody out.
    expect((await push(runId)).detail).toMatchObject({ entities });
    expect(before.detail!.entities).not.toHaveProperty('forgotten');
  });

  it('leaves a forgotten person out of the texts the iMessage bridge brings, however the number is written', async () => {
    await receiveTexts([{ text: 'Before', from: ALEX_MOBILE }]);
    await forget(ALEX_MOBILE);
    await receiveTexts([{ text: 'After', from: '(202) 555-0142' }]);

    expect(await names()).toEqual([]);
    expect(stored).toHaveLength(2);
    expect(stored[1].from_entity_id).toBeUndefined();
    expect(stored[1].direction).toBe('inbound');

    await receiveTexts([{ text: 'Somebody else', from: CAROL_MOBILE }]);

    expect(await names()).toEqual([CAROL_MOBILE]);
  });

  it('creates the person again once the owner has added them back by hand', async () => {
    await importMail([{ Subject: 'Before', From: `Alex Doe <${ALEX}>`, To: OWNER }]);
    await forget('Alex Doe');
    // Their entry holds the address again, which is what adding somebody with an address does.
    await graph.ingest(
      { userId: harness.userId },
      {
        entities: [
          {
            key: 'added-by-hand',
            entityType: 'Person',
            name: 'Alex',
            sourceSystem: 'test',
            properties: { emails: [ALEX] },
          },
        ],
        relationships: [],
      },
    );
    await importMail([{ Subject: 'After', From: `Alex Doe <${ALEX}>`, To: OWNER }]);

    expect(message('After')!.from_entity_id).toBe(await idOf('Alex Doe'));
  });

  it('keeps a person who is still there and only shares a number with the forgotten one', async () => {
    const landline = '+12025550100';

    // The landline is on Alex's card. Whoever texts from it is known by the number alone.
    await importAddressBook([{ name: 'Alex Doe', email: ALEX, phones: [landline] }]);
    await receiveTexts([{ text: 'Before', from: landline }]);

    const housemate = await idOf(landline);

    await forget('Alex Doe');
    await receiveTexts([{ text: 'After', from: landline }]);

    expect(await everybody()).toEqual([{ id: housemate, name: landline }]);
    expect(stored).toHaveLength(2);
    expect(stored[1].from_entity_id).toBe(housemate);
  });

  it('brings a person back from an address book the owner imports', async () => {
    const alex: Card = { name: 'Alex Doe', email: ALEX, phones: [ALEX_MOBILE] };

    await importAddressBook([alex]);
    await forget('Alex Doe');
    await importAddressBook([alex]);

    expect(await names()).toEqual(['Alex Doe']);
  });

  it('leaves a forgotten person out of an address book a connected account sends by itself', async () => {
    const landline = '+12025550100';
    const alex: Card = { name: 'Alex Doe', email: ALEX, phones: [ALEX_MOBILE, landline] };

    await importAddressBook([alex], 'connections');
    await forget('Alex Doe');
    await importAddressBook(
      [
        alex,
        { name: 'Alex', phones: [ALEX_MOBILE] },
        // They live with Alex.
        { name: 'Carol Poe', email: CAROL, phones: [landline] },
        { name: 'Dana Roe', phones: ['+12025550144', landline] },
      ],
      'connections',
    );

    expect(await names()).toEqual(['Carol Poe', 'Dana Roe']);
  });

  it('asks for the forgotten people once for a whole import', async () => {
    const asked = jest.spyOn(identifiers, 'findForgottenIdentifiers');
    const crowd = Array.from({ length: 60 }, (_, i) => `person${i}@home.example`);

    await importMail(crowd.map((address, i) => ({ Subject: `Mail ${i}`, From: address, To: OWNER })));

    expect(await everybody()).toHaveLength(crowd.length);
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
