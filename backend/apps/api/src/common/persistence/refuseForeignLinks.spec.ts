import { BadRequestException } from '@nestjs/common';

import { OWNED_TABLES, refuseForeignLinks } from './refuseForeignLinks';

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
