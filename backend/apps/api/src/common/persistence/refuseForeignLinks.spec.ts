import { BadRequestException } from '@nestjs/common';

import {
  type OwnedLink,
  OWNED_TABLES,
  RefusedLinksException,
  refuseForeignLinks,
  refuseForeignLinksByRow,
} from './refuseForeignLinks';

const OWNER = '00000000-0000-0000-0000-0000000000aa';
const PLACE = '00000000-0000-0000-0000-0000000000b1';
const SCAN = '00000000-0000-0000-0000-0000000000c1';

function managerReturning(rows: unknown) {
  const query = jest.fn(async (_sql: string, _params: unknown[]) => rows);

  return { manager: { query } as never, query };
}

describe('refuseForeignLinks', () => {
  it('asks nothing when no link names a row', async () => {
    const { manager, query } = managerReturning([]);

    await refuseForeignLinks(
      manager,
      OWNER,
      [{ field: 'place_entity_id', ...OWNED_TABLES.entities, ids: [null, undefined] }],
      'receipt',
    );

    expect(query).not.toHaveBeenCalled();
  });

  it('checks every link that names a row in one statement, each id once', async () => {
    const { manager, query } = managerReturning([]);

    await refuseForeignLinks(
      manager,
      OWNER,
      [
        { field: 'place_entity_id', ...OWNED_TABLES.entities, ids: [PLACE, null, PLACE] },
        { field: 'event_id', ...OWNED_TABLES.events, ids: [null] },
        { field: 'document_content_id', ...OWNED_TABLES.content, ids: [SCAN] },
      ],
      'receipt',
    );

    expect(query).toHaveBeenCalledTimes(1);

    const [sql, params] = query.mock.calls[0];

    expect(params).toEqual([OWNER, [PLACE], [SCAN]]);
    expect(sql).toContain('FROM ci.entities');
    expect(sql).toContain('FROM ci.content');
    expect(sql).not.toContain('FROM ci.events');
    // Each named id has to be one of the owner's rows, so one that names no row is refused as well.
    expect(sql).toContain('unnest($2::uuid[])');
    expect(sql).toContain('unnest($3::uuid[])');
    expect(sql).toContain(
      'NOT EXISTS (SELECT 1 FROM ci.entities WHERE entity_id = named.id AND owner_user_id = $1::uuid)',
    );
    expect(sql).not.toContain('IS DISTINCT FROM');
  });

  it("asks only after another account's rows for a link whose unknown ids pass", async () => {
    const { manager, query } = managerReturning([]);

    await refuseForeignLinks(
      manager,
      OWNER,
      [
        { field: 'place_entity_id', ...OWNED_TABLES.entities, ids: [PLACE] },
        { field: 'external_id', ...OWNED_TABLES.files, ids: [SCAN], unknownIdsPass: true },
      ],
      'content',
    );

    const [sql] = query.mock.calls[0];

    expect(sql).toContain('unnest($2::uuid[])');
    expect(sql).toContain('WHERE id = ANY($3::uuid[]) AND user_id IS DISTINCT FROM $1::uuid');
    expect(sql).not.toContain('unnest($3::uuid[])');
  });

  it('names the link whose id is a row of another account', async () => {
    const { manager } = managerReturning([{ link: 1, id: SCAN }]);

    const refused = refuseForeignLinks(
      manager,
      OWNER,
      [
        { field: 'place_entity_id', ...OWNED_TABLES.entities, ids: [PLACE] },
        { field: 'document_content_id', ...OWNED_TABLES.content, ids: [SCAN] },
      ],
      'receipt',
    );

    await expect(refused).rejects.toBeInstanceOf(BadRequestException);
    await expect(refused).rejects.toThrow(
      `document_content_id ${SCAN} is not a row of ci.content in this account, so the receipt was refused.`,
    );
  });

  it.each([
    ['a GraphQL global id', 'cGVyc29uOjAxYTFkNDg4LTEzZDYtNzA5Mi04ZTllLWI5NTEyNjYyNzg1Mg=='],
    ['a word', 'not-an-id'],
    ['an empty id', ''],
  ])("refuses %s as the caller's mistake before asking anything", async (_label, id) => {
    const { manager, query } = managerReturning([]);

    const refused = refuseForeignLinks(
      manager,
      OWNER,
      [
        { field: 'place_entity_id', ...OWNED_TABLES.entities, ids: [PLACE] },
        { field: 'participant_entity_ids', ...OWNED_TABLES.entities, ids: [PLACE, id] },
      ],
      'event',
    );

    await expect(refused).rejects.toBeInstanceOf(BadRequestException);
    await expect(refused).rejects.toThrow(
      `participant_entity_ids ${JSON.stringify(id)} is not a uuid, so the event was refused.`,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('quotes a long id only in part', async () => {
    const { manager } = managerReturning([]);
    const id = 'x'.repeat(500);

    await expect(
      refuseForeignLinks(
        manager,
        OWNER,
        [{ field: 'event_id', ...OWNED_TABLES.events, ids: [id] }],
        'sighting',
      ),
    ).rejects.toThrow(`event_id "${'x'.repeat(64)}..." is not a uuid, so the sighting was refused.`);
  });

  it('passes every spelling Postgres reads as a uuid on to the lookup', async () => {
    const { manager, query } = managerReturning([]);
    const spellings = [
      PLACE.toUpperCase(),
      `{${PLACE}}`,
      PLACE.replaceAll('-', ''),
      '0000-0000-0000-0000-0000-0000-0000-00b1',
    ];

    await refuseForeignLinks(
      manager,
      OWNER,
      [{ field: 'place_entity_id', ...OWNED_TABLES.entities, ids: spellings }],
      'receipt',
    );

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([OWNER, spellings]);
  });
});

describe('refuseForeignLinksByRow', () => {
  const ME = '00000000-0000-0000-0000-0000000000d1';
  const GONE = '00000000-0000-0000-0000-0000000000d2';
  const THEIRS = '00000000-0000-0000-0000-0000000000d3';

  interface Row {
    from?: string;
    to?: string[];
    file?: string;
  }

  const linksOf = (rows: readonly Row[]): OwnedLink[] => [
    { field: 'from_entity_id', ...OWNED_TABLES.entities, ids: rows.map((row) => row.from) },
    { field: 'to_entity_ids', ...OWNED_TABLES.entities, ids: rows.flatMap((row) => row.to ?? []) },
    { field: 'external_id', ...OWNED_TABLES.files, ids: rows.map((row) => row.file), unknownIdsPass: true },
  ];

  /** The batch statement answers `batch`; the per-row statement, when asked, answers `byRow`. */
  function manager(batch: unknown[], byRow: unknown[] = []) {
    const query = jest.fn(async (sql: string, _params: unknown[]) =>
      sql.includes('AS sent') ? byRow : batch,
    );

    return { manager: { query } as never, query };
  }

  it('takes a batch refuseForeignLinks takes, in the one statement it asks', async () => {
    const { manager: m, query } = manager([]);

    await refuseForeignLinksByRow(m, OWNER, [{ from: ME }, { to: [ME] }], linksOf, 'message');

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([OWNER, [ME], [ME]]);
  });

  it("names every refused row with the reason it would get alone, under the batch's own message", async () => {
    const { manager: m, query } = manager(
      [{ link: 0, id: GONE }],
      [
        { target: 0, sent: GONE, id: GONE },
        { target: 0, sent: THEIRS.toUpperCase(), id: THEIRS },
        { target: 1, sent: SCAN, id: SCAN },
      ],
    );

    const refused = refuseForeignLinksByRow(
      m,
      OWNER,
      [{ from: ME }, { from: GONE }, { to: [ME, THEIRS.toUpperCase()] }, { file: SCAN }, { file: PLACE }],
      linksOf,
      'message',
    );

    await expect(refused).rejects.toBeInstanceOf(RefusedLinksException);
    await expect(refused).rejects.toBeInstanceOf(BadRequestException);
    await expect(refused).rejects.toThrow(
      `from_entity_id ${GONE} is not a row of ci.entities in this account, so the message was refused.`,
    );

    const { refusedRows } = (await refused.catch((err: unknown) => err)) as RefusedLinksException;

    expect([...refusedRows]).toEqual([
      [1, `from_entity_id ${GONE} is not a row of ci.entities in this account, so the message was refused.`],
      [2, `to_entity_ids ${THEIRS} is not a row of ci.entities in this account, so the message was refused.`],
      [3, `external_id ${SCAN} is not a row of ci.files in this account, so the message was refused.`],
    ]);

    // One lookup per table a link has to find its rows in: the sender and the recipients share one.
    const [sql, params] = query.mock.calls[1];

    expect(params).toEqual([OWNER, [ME, GONE, THEIRS.toUpperCase()], [SCAN, PLACE]]);
    expect(sql).toContain('unnest($2::text[])');
    expect(sql).toContain(
      'NOT EXISTS (SELECT 1 FROM ci.entities WHERE entity_id = named.id::uuid AND owner_user_id = $1::uuid)',
    );
    expect(sql).toContain(
      'EXISTS (SELECT 1 FROM ci.files WHERE id = named.id::uuid AND user_id IS DISTINCT FROM $1::uuid)',
    );
  });

  it('refuses a row whose id is not a uuid in the words refuseForeignLinks uses and asks nothing for it', async () => {
    const { manager: m, query } = manager([], []);

    const refused = refuseForeignLinksByRow(
      m,
      OWNER,
      [{ from: ME }, { to: ['not-an-id'] }],
      linksOf,
      'message',
    );

    await expect(refused).rejects.toThrow(
      'to_entity_ids "not-an-id" is not a uuid, so the message was refused.',
    );

    const { refusedRows } = (await refused.catch((err: unknown) => err)) as RefusedLinksException;

    expect([...refusedRows]).toEqual([
      [1, 'to_entity_ids "not-an-id" is not a uuid, so the message was refused.'],
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([OWNER, [ME]]);
  });

  it('passes a database error through as it came', async () => {
    const down = new Error('connection terminated');
    const query = jest.fn(async () => {
      throw down;
    });

    await expect(
      refuseForeignLinksByRow({ query } as never, OWNER, [{ from: ME }], linksOf, 'message'),
    ).rejects.toBe(down);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('names a batch of one by the reason it was refused for, with no second statement', async () => {
    const { manager: m, query } = manager([{ link: 0, id: GONE }]);

    const refused = refuseForeignLinksByRow(m, OWNER, [{ from: GONE }], linksOf, 'message');
    const reason = `from_entity_id ${GONE} is not a row of ci.entities in this account, so the message was refused.`;

    await expect(refused).rejects.toThrow(reason);

    const { refusedRows } = (await refused.catch((err: unknown) => err)) as RefusedLinksException;

    expect([...refusedRows]).toEqual([[0, reason]]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('keeps the refusal when the statement that names the rows fails', async () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('AS sent')) {
        throw new Error('canceling statement due to statement timeout');
      }

      return [{ link: 0, id: GONE }];
    });

    const refused = refuseForeignLinksByRow(
      { query } as never,
      OWNER,
      [{ from: ME }, { from: GONE }],
      linksOf,
      'message',
    );

    await expect(refused).rejects.toBeInstanceOf(BadRequestException);
    await expect(refused).rejects.not.toBeInstanceOf(RefusedLinksException);
    await expect(refused).rejects.toThrow(
      `from_entity_id ${GONE} is not a row of ci.entities in this account, so the message was refused.`,
    );
  });
});
