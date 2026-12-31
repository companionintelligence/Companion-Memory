import { randomBytes } from 'node:crypto';

import type { Graph } from '../datasources/timeline';
import { StagedWriter } from '../staging/StagedWriter';

import { createStagingHarness, importDatabase, type StagingHarness } from './support/stagingHarness';

/**
 * One record Postgres cannot store must not take the rest of its source with it.
 *
 * Half an emoji and a latitude past a pole both come out of real exports, and
 * both used to fail their batch and every batch after it. The first two cases
 * below are repaired or skipped before the write; the third is the net under
 * them, for whatever the next export brings that nobody checked for.
 *
 * Against real Postgres because each refusal is Postgres's own: a mocked
 * manager accepts any string and any number.
 */

const describeWithDatabase = importDatabase.available ? describe : describe.skip;

if (!importDatabase.available) {
  console.warn(`[import/refusedRecordStaging.integration] SKIPPED — ${importDatabase.reason}`);
}

jest.setTimeout(60_000);

describeWithDatabase(`records Postgres refuses (${importDatabase.target})`, () => {
  let harness: StagingHarness;
  let teardown: () => Promise<void>;

  beforeAll(async () => {
    ({ harness, teardown } = await createStagingHarness());
  });

  afterAll(async () => {
    await teardown();
  });

  /** A writer that flushes every two records, so "every later batch" is more than one. */
  async function smallBatches(dataSource: string): Promise<{ writer: StagedWriter; runId: string }> {
    const runId = await harness.startRun();
    const { userId } = harness;

    return { runId, writer: new StagedWriter(harness.dataSource.manager, { userId, runId, dataSource }, 2) };
  }

  const stagedItems = (runId: string) =>
    harness.dataSource.query<Array<{ content_hash: string; latitude: number | null; text: string | null }>>(
      `SELECT content_hash, latitude, metadata->>'Text' AS text
         FROM ci_import.staged_items WHERE run_id = $1::uuid ORDER BY id`,
      [runId],
    );

  const post = (
    id: string,
    text: string,
    { timestamp = new Date('2024-05-01T10:00:00Z'), relation = 'from' } = {},
  ): Graph => ({
    item: { id, classification: 'message', timestamp, metadata: { Text: text } },
    edges: [{ relation, to: { entity: { type: 'person', name: 'Ada Lovelace', attributes: [] } } }],
  });

  it('stages a post cut through an emoji, and every post after it', async () => {
    const { writer, runId } = await smallBatches('twitter');

    writer.push(post('1', 'first'));
    writer.push(post('2', 'cut here \uD83D'));
    writer.push(post('3', 'third'));
    writer.push(post('4', 'fourth \u{1F600}'));
    writer.push(post('5', 'fifth'));
    await writer.settled();

    expect((await stagedItems(runId)).map((row) => row.text)).toEqual([
      'first',
      'cut here \uFFFD',
      'third',
      'fourth \u{1F600}',
      'fifth',
    ]);
    expect(writer.totals.drops).toEqual({});
  });

  it('skips the one fix whose latitude cannot exist, and keeps the track', async () => {
    const { writer, runId } = await smallBatches('gpx');
    const fix = (id: string, latitude: number): Graph => ({
      item: { id, classification: 'location', location: { latitude, longitude: 13.4 }, metadata: {} },
    });

    writer.push(fix('1', 52.5));
    writer.push(fix('2', 525));
    writer.push(fix('3', 52.6));
    writer.push(fix('4', 52.7));
    await writer.settled();

    expect((await stagedItems(runId)).map((row) => row.latitude)).toEqual([52.5, 52.6, 52.7]);
    expect(writer.totals).toMatchObject({ items: 3, drops: { position_without_fix: 1 } });
  });

  it('drops only the record Postgres will not take, whatever it objects to', async () => {
    const { writer, runId } = await smallBatches('twitter');

    writer.push(post('1', 'first'));
    // Longer than an index entry may be, and only found out once the message and
    // its sender are written.
    writer.push(post('2', 'long relation', { relation: randomBytes(4000).toString('hex') }));
    writer.push(post('3', 'third'));
    // A valid JavaScript date, in a year Postgres cannot read.
    writer.push(post('4', 'far away', { timestamp: new Date(8.64e15) }));
    writer.push(post('5', 'fifth'));
    await writer.settled();

    expect((await stagedItems(runId)).map((row) => row.content_hash)).toEqual(['1', '3', '5']);
    expect(writer.totals).toMatchObject({
      items: 3,
      entities: 1,
      relationships: 3,
      drops: { row_stage_failed: 2 },
    });

    // The batch that the long relation rolled back had written the sender by then.
    // Every message that landed has to point at the row that exists now.
    const senders = await harness.dataSource.query<Array<{ content_hash: string; name: string }>>(
      `SELECT si.content_hash, se.name
         FROM ci_import.staged_relationships sr
         JOIN ci_import.staged_items si ON si.id = sr.item_id
         JOIN ci_import.staged_entities se ON se.id = sr.entity_id
        WHERE sr.run_id = $1::uuid ORDER BY si.id`,
      [runId],
    );

    expect(senders).toEqual(['1', '3', '5'].map((content_hash) => ({ content_hash, name: 'Ada Lovelace' })));
  });

  it('still fails the source when the import itself was deleted meanwhile', async () => {
    const { writer, runId } = await smallBatches('twitter');

    writer.push(post('1', 'first'));
    await writer.flush();
    await harness.dataSource.query(`DELETE FROM ci_import.import_runs WHERE id = $1::uuid`, [runId]);

    // Record by record, every one would be refused: that is not five bad records.
    writer.push(post('2', 'second'));
    writer.push(post('3', 'third'));

    await expect(writer.settled()).rejects.toThrow(/foreign key/);
    expect(writer.totals.drops).toEqual({});
  });
});
