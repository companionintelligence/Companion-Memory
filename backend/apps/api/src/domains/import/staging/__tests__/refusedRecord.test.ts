import type { Graph } from '../../datasources/timeline';
import { StagedWriter } from '../StagedWriter';

/**
 * One record the database refuses must cost that record, not its import source.
 *
 * Every batch used to share the fate of the worst record in it, and every batch
 * after a failed one was skipped: one post cut through an emoji lost a whole X
 * archive, and one latitude past a pole lost the rest of a GPS log.
 */

const SCOPE = {
  userId: '33333333-3333-4333-8333-333333333333',
  runId: '11111111-1111-4111-8111-111111111111',
  dataSource: 'gpx',
};

interface ItemRow {
  data_source: string;
  content_hash: string;
  metadata: { text?: string };
  latitude: number | null;
  longitude: number | null;
}

/**
 * Postgres reduced to what this file is about: a transaction whose rows vanish
 * when a statement in it throws, and a statement that throws `refusal` whenever
 * one of its rows says so: an item by its text, an edge by its relation. The edges
 * go last, so a poisoned one takes back an entity that was already inserted.
 */
function databaseRefusing(refusal: Error) {
  const stored: ItemRow[] = [];
  const entities: string[] = [];

  const transaction = jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
    const items: ItemRow[] = [];
    const keys: string[] = [];

    const query = async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO ci_import.staged_items')) {
        const rows = JSON.parse(params[0] as string) as ItemRow[];

        if (rows.some((row) => row.metadata.text === 'poison')) {
          throw refusal;
        }

        items.push(...rows);

        return rows.map((row) => ({ ...row, id: `item-${row.content_hash}` }));
      }

      if (sql.includes('INSERT INTO ci_import.staged_entities')) {
        const rows = JSON.parse(params[0] as string) as Array<{ dedupe_key: string }>;
        const fresh = rows.filter((row) => !entities.includes(row.dedupe_key));

        keys.push(...fresh.map((row) => row.dedupe_key));

        return fresh.map((row) => ({ id: `entity-${row.dedupe_key}`, dedupe_key: row.dedupe_key }));
      }

      if (sql.includes('FROM ci_import.staged_entities WHERE id')) {
        return (params[0] as string[])
          .filter((id) => entities.includes(id.replace('entity-', '')))
          .map((id) => ({ id, metadata: {}, accumulate: null }));
      }

      if (sql.includes('INSERT INTO ci_import.staged_relationships')) {
        const rows = JSON.parse(params[0] as string) as Array<{ relation: string }>;

        if (rows.some((row) => row.relation === 'poison')) {
          throw refusal;
        }

        return rows;
      }

      return [];
    };

    await work({ query });
    stored.push(...items);
    entities.push(...keys);
  });

  return { manager: { transaction } as never, transaction, stored, entities };
}

/** What a pg refusal looks like once TypeORM has wrapped it. */
function refusal(code: string): Error {
  return Object.assign(new Error(`refused (${code})`), { driverError: { code } });
}

function message(text: string): Graph {
  return { item: { id: text, classification: 'message', metadata: { text } } };
}

function fix(id: string, latitude: number, longitude: number): Graph {
  return { item: { id, classification: 'location', location: { latitude, longitude }, metadata: {} } };
}

describe('a record the database refuses', () => {
  it('is skipped and counted, and everything around and after it is staged', async () => {
    const db = databaseRefusing(refusal('22007'));
    const writer = new StagedWriter(db.manager, SCOPE, 3);

    for (const text of ['a', 'poison', 'b', 'c', 'd', 'e', 'f']) {
      writer.push(message(text));
    }

    await writer.settled();

    // In the order they were pushed: `ORDER BY id` means push order to the push stage.
    expect(db.stored.map((row) => row.content_hash)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(writer.totals.items).toBe(6);
    expect(writer.totals.drops).toEqual({ row_stage_failed: 1 });
  });

  it('counts what landed once, and keeps what the parser reported meanwhile', async () => {
    const db = databaseRefusing(refusal('23514'));
    const writer = new StagedWriter(db.manager, SCOPE, 2);
    const from = (text: string, relation = 'from'): Graph => ({
      ...message(text),
      edges: [{ relation, to: { entity: { type: 'person', name: 'Ada Lovelace', attributes: [] } } }],
    });

    // The refused batch had already inserted Ada when it was rolled back: the
    // retry has to insert her again rather than trust the cache of the first try.
    writer.push(from('a'));
    writer.push(from('b', 'poison'));
    writer.drop('draft');
    writer.push(from('c'));

    await writer.settled();

    expect(db.stored.map((row) => row.content_hash)).toEqual(['a', 'c']);
    expect(db.entities).toHaveLength(1);
    expect(writer.totals).toMatchObject({
      items: 2,
      itemsDeduped: 0,
      entities: 1,
      relationships: 2,
      drops: { draft: 1, row_stage_failed: 1 },
    });
  });

  it('tells the stage what the database said, once per record', async () => {
    const refused: string[] = [];
    const db = databaseRefusing(refusal('22P02'));
    const writer = new StagedWriter(db.manager, SCOPE, 3, (error) => refused.push(error.message));

    writer.push(message('a'));
    writer.push(message('poison'));
    writer.push(message('b'));
    await writer.settled();

    expect(refused).toEqual(['refused (22P02)']);
  });

  // A foreign key names the run, a full disk names the appliance and a missing
  // column names the build. Skipping records one by one over any of them would
  // report an import that lost everything as one that worked.
  it.each(['23503', '53100', '42703', '57P01'])(
    'still fails the source when the failure is not about a record (%s)',
    async (code) => {
      const db = databaseRefusing(refusal(code));
      const writer = new StagedWriter(db.manager, SCOPE, 2);

      writer.push(message('poison'));
      writer.push(message('a'));
      writer.push(message('b'));

      await expect(writer.settled()).rejects.toThrow(`refused (${code})`);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(writer.totals).toMatchObject({ items: 0, drops: {} });
    },
  );
});

describe('coordinates that cannot exist', () => {
  it('skip a record that is nothing but a fix, under the slug the parsers use', async () => {
    const db = databaseRefusing(refusal('23514'));
    const writer = new StagedWriter(db.manager, SCOPE);

    writer.push(fix('north', 90, 180));
    writer.push(fix('past-the-pole', 90.0001, 0));
    writer.push(fix('swapped', -122.4194, 37.7749));
    writer.push(fix('off-the-map', 0, -180.5));
    writer.push(fix('infinite', Number.POSITIVE_INFINITY, 0));
    writer.push(fix('south', -90, -180));
    await writer.settled();

    expect(db.stored.map((row) => row.content_hash)).toEqual(['north', 'south']);
    expect(writer.totals.drops).toEqual({ position_without_fix: 4 });
  });

  it('cost any other record its place on the map and nothing else', async () => {
    const db = databaseRefusing(refusal('23514'));
    const writer = new StagedWriter(db.manager, SCOPE);

    writer.push({
      item: {
        id: 'photo',
        classification: 'media',
        location: { latitude: 512, longitude: 13.4 },
        metadata: { text: 'Berlin' },
      },
    });
    writer.push({
      item: { id: 'place', classification: 'place', location: { latitude: 52.5, longitude: 13.4 } },
    });
    await writer.settled();

    expect(db.stored).toMatchObject([
      { content_hash: 'photo', latitude: null, longitude: null, metadata: { text: 'Berlin' } },
      { content_hash: 'place', latitude: 52.5, longitude: 13.4 },
    ]);
    expect(writer.totals.drops).toEqual({});
  });
});
