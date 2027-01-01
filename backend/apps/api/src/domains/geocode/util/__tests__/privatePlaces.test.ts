import {
  isPrivateSemanticType,
  placeIdSql,
  PRIVATE_SEMANTIC_TYPES,
  privateSemanticTypeSql,
  reverseBackfillSql,
  SEMANTIC_TYPE_METADATA_KEY,
  sharesPrivatePlaceSql,
  trimSql,
} from '../privatePlaces';

describe('isPrivateSemanticType', () => {
  it.each([
    'home',
    'work',
    'Home',
    'WORK',
    '  home ',
    'INFERRED_HOME',
    'inferred_work',
    'TYPE_HOME',
    'TYPE_WORK',
  ])('marks %p as private', (value) => {
    expect(isPrivateSemanticType(value)).toBe(true);
  });

  it.each([
    'unknown',
    'searched_address',
    'aliased_location',
    'TYPE_SEARCHED_ADDRESS',
    'homework',
    'home office',
    '',
    null,
    undefined,
    1,
    ['home'],
  ])('leaves %p alone', (value) => {
    expect(isPrivateSemanticType(value)).toBe(false);
  });
});

describe('privateSemanticTypeSql', () => {
  it('reads the metadata key it names and lists every private spelling', () => {
    const sql = privateSemanticTypeSql('event.metadata');

    expect(sql).toContain(`event.metadata->>'${SEMANTIC_TYPE_METADATA_KEY}'`);
    expect(sql).toMatch(/^lower\(btrim\(COALESCE\(/);

    for (const value of PRIVATE_SEMANTIC_TYPES) {
      expect(sql).toContain(`'${value}'`);
    }
  });

  it('is a NULL-safe predicate, so NOT (...) keeps events with no label', () => {
    // `NOT (NULL IN (...))` is NULL, which a WHERE drops. The COALESCE is what
    // keeps every unlabelled event a candidate.
    expect(privateSemanticTypeSql('m')).toContain("COALESCE(m->>'SemanticType', '')");
  });
});

describe('trimSql', () => {
  it('strips every character String.prototype.trim strips, not only spaces', () => {
    const sql = trimSql('x');
    const escapes = sql.match(/\\u[0-9a-f]{4}/g) ?? [];
    const stripped = escapes.map((escape) => String.fromCharCode(parseInt(escape.slice(2), 16)));

    expect(sql).toMatch(/^btrim\(x, E'(\\u[0-9a-f]{4})+'\)$/);
    // Tab, newline, no-break space and the byte-order mark, which `btrim(x)` keeps.
    expect(stripped).toEqual(expect.arrayContaining(['\t', '\n', '\u00a0', '\ufeff']));
    expect(stripped.every((char) => char.trim() === '')).toBe(true);
  });
});

describe('placeIdSql and sharesPrivatePlaceSql', () => {
  it('treats a blank PlaceId as none, so blank ids never join', () => {
    expect(placeIdSql('m')).toBe(`NULLIF(${trimSql("m->>'PlaceId'")}, '')`);
  });

  it("asks only the same person's events, by PlaceId, for a private label", () => {
    const sql = sharesPrivatePlaceSql('event');

    expect(sql).toContain('private_visit.user_id = event.user_id');
    expect(sql).toContain(`${placeIdSql('private_visit.metadata')} = ${placeIdSql('event.metadata')}`);
    expect(sql).toContain(privateSemanticTypeSql('private_visit.metadata'));
  });
});

describe('reverseBackfillSql', () => {
  it('refuses estimates, home and work and their shared places in both modes', () => {
    const { always } = reverseBackfillSql('event');

    expect(always).toEqual([
      'event.location_coordinates IS NOT NULL',
      "COALESCE(event.metadata->>'location_source', '') <> 'estimated'",
      `NOT (${privateSemanticTypeSql('event.metadata')})`,
      `NOT ${sharesPrivatePlaceSql('event')}`,
    ]);
  });

  it('leaves events with a PlaceId out of the auto-selection, for enrich.event_reverse', () => {
    expect(reverseBackfillSql('event').autoSelection).toEqual([
      "(event.location_name IS NULL OR btrim(event.location_name) = '')",
      `${placeIdSql('event.metadata')} IS NULL`,
    ]);
  });
});
