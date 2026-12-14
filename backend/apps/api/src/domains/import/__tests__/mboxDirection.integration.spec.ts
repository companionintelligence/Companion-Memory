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
import { GraphDeltaWriter } from '@ci/domains/memory';

import { EmailFileImporter } from '../datasources/email';
import type { ImportParams } from '../datasources/timeline';
import { PushStage } from '../stages/PushStage';
import type { StageRunContext } from '../types';

import { createStagingHarness, importDatabase, type StagingHarness } from './support/stagingHarness';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * WHICH WAY AN MBOX MESSAGE WENT, END TO END.
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * A message between two other people (Quinn to Jordan, with an ordinary
 * `Received` line and no delivery stamp) was stored as `outbound`, as if the
 * owner had written it. The parser reads any mail with no delivery stamp as a
 * sent copy. The push only took that back when the owner was on To or Cc.
 *
 * This runs one mbox through the real parser, the real StagedWriter, the real
 * graph ingest and the real push against Postgres, so the sender of each
 * message resolves through the owner's account address and the second address
 * on their own Person the way an import reads them. The destination services
 * the push writes to are doubles. What the communications double is handed is
 * what Memory stores.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/mboxDirection.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(60_000);

const RECEIVED =
  'Received: from mx.example.org by mail.example.net with SMTP; Mon, 30 Nov 2026 09:00:01 +0000';
/** A sender's provider taking the message from a mail client that logged in. */
const HANDED_IN =
  'Received: from [192.168.1.20] (cpe-198-51-100-7.isp.example [198.51.100.7]) by smtp.example.org with ESMTPSA id 77B1; Mon, 30 Nov 2026 09:00:01 +0000';
/** Google's own stamp, on mail it sends and mail it receives alike. */
const GOOGLE_STAMP =
  'X-Received: by 2002:a05:6512:1234:b0:52c with SMTP id x12-20020a05; Mon, 30 Nov 2026 09:00:01 +0000';
const OWNER_ADDRESS = 'owner@example.org';
const SECOND_ADDRESS = 'owner.second@example.org';

let messageNumber = 0;

/** One mbox record: the separator line, the headers given, then subject, date and id. */
function message(subject: string, headers: string[]): string {
  messageNumber += 1;

  return [
    `From sender@example.org Mon Nov 30 09:00:00 2026`,
    ...headers,
    `Subject: ${subject}`,
    `Date: Mon, 30 Nov 2026 09:${String(messageNumber).padStart(2, '0')}:00 +0000`,
    `Message-ID: <mbox-direction-${messageNumber}@example.org>`,
    '',
    `body ${messageNumber}`,
    '',
  ].join('\n');
}

describeWithDatabase(`the direction of mbox mail (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;
  let dir: string;
  const sent: Array<Record<string, unknown>> = [];
  let selfId: string;

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());
    // Right after the harness, so a failure in the setup below still leaves
    // afterAll a folder to remove and lets it reach teardown().
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbox-direction-'));

    const logger = {
      setContext: jest.fn(),
      log: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    };
    const graph = new GraphIngestService(
      harness.dataSource.getRepository(NodeEntity),
      harness.dataSource.getRepository(RelationshipEntity),
      new EntityIdentifierService(harness.dataSource.getRepository(EntityIdentifierEntity), logger as never),
      logger as never,
      new GraphDeltaWriter(harness.dataSource, logger as never),
    );

    // The owner's Person holds two addresses besides the account's, the way
    // Edit Person adds them. The harness account's own address is on a
    // reserved domain that staging keeps no contact method for, so the mail
    // below writes as the owner from these two.
    const self = await graph.ensureSelfEntityForOwner({ userId: harness.userId });
    selfId = self!.id;
    const [{ email: account }] = await harness.dataSource.query<Array<{ email: string }>>(
      `SELECT email FROM ci.users WHERE id = $1::uuid`,
      [harness.userId],
    );
    await harness.dataSource.query(
      `UPDATE ci.entities SET properties = jsonb_set(properties, '{emails}', $2::jsonb) WHERE entity_id = $1::uuid`,
      [selfId, JSON.stringify([account, OWNER_ADDRESS, SECOND_ADDRESS])],
    );

    const owner = `Owner <${OWNER_ADDRESS}>`;
    const mbox = [
      message('between, relayed', [
        RECEIVED,
        'From: Quinn <quinn@example.org>',
        'To: Jordan <jordan@example.org>',
        'Cc: Morgan <morgan@example.org>',
      ]),
      // The same, as it arrives: Quinn's provider hands it to Jordan's.
      message('between, the whole path', [
        'Received: from mail.example.org (mail.example.org [203.0.113.10]) by mx.example.net (Postfix) with ESMTPS id 4F2A1; Mon, 30 Nov 2026 09:00:02 +0000',
        HANDED_IN,
        'From: Quinn <quinn@example.org>',
        'To: Jordan <jordan@example.net>',
      ]),
      message('between, filed by a client', [
        'From: Quinn <quinn@example.org>',
        'To: Jordan <jordan@example.org>',
      ]),
      message('to the owner', [RECEIVED, 'From: Quinn <quinn@example.org>', `To: ${owner}`]),
      message('owner on Cc, no Received', [
        'From: Quinn <quinn@example.org>',
        'To: Jordan <jordan@example.org>',
        `Cc: ${owner}`,
      ]),
      message('from the owner', [RECEIVED, `From: ${owner}`, 'To: Jordan <jordan@example.org>']),
      message('from the second address', [
        RECEIVED,
        `From: Owner <${SECOND_ADDRESS}>`,
        'To: Jordan <jordan@example.org>',
      ]),
      // The owner's own Sent copy, filed by their provider when their client
      // handed it in, from an address that is not on their Person.
      message('sent copy from an address Memory does not know', [
        HANDED_IN,
        GOOGLE_STAMP,
        'From: Owner <owner.elsewhere@example.org>',
        'To: Jordan <jordan@example.org>',
      ]),
      // The owner sending in somebody else's name: their own Sent copy again.
      message('sent for somebody else', [
        HANDED_IN,
        'From: Boss <boss@example.org>',
        `Sender: ${owner}`,
        'To: Jordan <jordan@example.org>',
      ]),
      message('no From', [RECEIVED, 'To: Jordan <jordan@example.org>']),
      message('delivered', [
        'Return-Path: <quinn@example.org>',
        RECEIVED,
        'From: Quinn <quinn@example.org>',
        'To: Jordan <jordan@example.org>',
      ]),
      // Takeout's own label, above every transport header: Gmail filed it as Sent.
      message('Gmail Sent', [
        'X-GM-THRID: 1',
        'X-Gmail-Labels: Sent',
        RECEIVED,
        'From: Riley <riley@example.org>',
        'To: Jordan <jordan@example.org>',
      ]),
    ].join('');

    const file = path.join(dir, 'mail.mbox');
    fs.writeFileSync(file, mbox, 'utf8');

    const { writer, runId } = await harness.writerFor('email');
    await new EmailFileImporter().fileImport({}, { filename: path.basename(file), fullPath: file }, {
      pipeline: writer,
      timeframe: {},
      log: () => {},
    } as unknown as ImportParams);
    await writer.settled();

    const record = (destination: string) =>
      jest.fn(async (_ctx: unknown, inputs: Array<Record<string, unknown>>) => {
        if (destination === 'communications') {
          sent.push(...inputs);
        }

        return inputs.map(() => ({ entity: { id: `${destination}-row` }, inserted: true }));
      });
    const stage = new PushStage(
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
      graph as never,
      { send: jest.fn(async () => ['job-1']) } as never,
      logger as never,
    );
    const context: StageRunContext = {
      userId: harness.userId,
      runId,
      stageId: '44444444-4444-4444-8444-444444444444',
      scratchDir: dir,
      progress: async () => undefined,
    };

    await stage.run(context);
  });

  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await teardown();
  });

  function pushed(subject: string): Record<string, unknown> {
    const input = sent.find((row) => row.subject === subject);

    if (!input) {
      throw new Error(`no communication was pushed for "${subject}"`);
    }

    return input;
  }

  it('pushes every message once', () => {
    expect(sent).toHaveLength(12);
  });

  it('stores mail between two other people that came from another mail system as received', () => {
    const input = pushed('between, relayed');

    expect(input.direction).toBe('inbound');
    expect(input.from_entity_id).toBeDefined();
    expect(input.from_entity_id).not.toBe(selfId);
    expect(input.to_entity_ids).toHaveLength(2);
    expect(pushed('between, the whole path').direction).toBe('inbound');
  });

  it('keeps a copy no server handled, from an address Memory does not know, as sent', () => {
    expect(pushed('between, filed by a client').direction).toBe('outbound');
  });

  it('keeps a copy the owner’s provider filed, from an address Memory does not know, as sent', () => {
    const input = pushed('sent copy from an address Memory does not know');

    expect(input.direction).toBe('outbound');
    // Not the owner: nothing ties the address to them.
    expect(input.from_entity_id).not.toBe(selfId);
  });

  it('keeps a copy of mail the owner sent in somebody else’s name as sent', () => {
    expect(pushed('sent for somebody else').direction).toBe('outbound');
  });

  it('stores mail to the owner as received, on To or on Cc', () => {
    expect(pushed('to the owner').direction).toBe('inbound');
    expect(pushed('owner on Cc, no Received').direction).toBe('inbound');
  });

  it('keeps mail from either of the owner’s addresses as sent, with the owner as sender', () => {
    for (const subject of ['from the owner', 'from the second address']) {
      expect(pushed(subject)).toMatchObject({ direction: 'outbound', from_entity_id: selfId });
    }
  });

  it('leaves a message with no From as the parser read it', () => {
    const input = pushed('no From');

    expect(input.direction).toBe('outbound');
  });

  it('keeps the delivery stamp and the Gmail Sent label as the parser read them', () => {
    expect(pushed('delivered').direction).toBe('inbound');
    expect(pushed('Gmail Sent').direction).toBe('outbound');
  });
});
