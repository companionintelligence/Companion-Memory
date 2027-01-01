import {
  isPrivateSemanticType,
  PRIVATE_SEMANTIC_TYPES,
  privateSemanticTypeSql,
  SEMANTIC_TYPE_METADATA_KEY,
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
