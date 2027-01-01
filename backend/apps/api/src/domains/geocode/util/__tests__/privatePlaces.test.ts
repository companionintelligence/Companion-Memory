import {
  hasPrivateLabel,
  isPrivateSemanticType,
  metersBetween,
  nearPrivatePoint,
  placeIdSql,
  PRIVATE_PLACE_METADATA_KEY,
  PRIVATE_PLACE_RADIUS_METERS,
  PRIVATE_POINTS_SQL,
  PRIVATE_SEMANTIC_TYPES,
  privateLabelSql,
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

describe('hasPrivateLabel', () => {
  it.each([
    ['home', undefined],
    [' Work ', null],
    ['unknown', 'home'],
    [undefined, ' work\t'],
    ['unknown', 'INFERRED_HOME'],
  ])('marks SemanticType %p with PrivatePlace %p as private', (semanticType, privatePlace) => {
    expect(hasPrivateLabel(semanticType, privatePlace)).toBe(true);
  });

  it.each([
    ['unknown', undefined],
    ['unknown', 'unknown'],
    [undefined, ''],
    [null, ['home']],
    ['searched_address', 'homework'],
  ])('leaves SemanticType %p with PrivatePlace %p alone', (semanticType, privatePlace) => {
    expect(hasPrivateLabel(semanticType, privatePlace)).toBe(false);
  });
});

describe('privateLabelSql', () => {
  it('reads both keys by the same rule, NULL-safe', () => {
    const sql = privateLabelSql('m');

    expect(PRIVATE_PLACE_METADATA_KEY).toBe('PrivatePlace');
    expect(sql).toBe(
      `(${privateSemanticTypeSql('m')} OR ${privateSemanticTypeSql('m').replace("'SemanticType'", "'PrivatePlace'")})`,
    );
    expect(sql).toContain("COALESCE(m->>'PrivatePlace', '')");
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
    expect(sql).toContain(privateLabelSql('private_visit.metadata'));
  });
});

/** A made-up Lisbon front door. */
const HOME = { lat: 38.7223, lng: -9.1393 };

/** A point `meters` due north of `from`. */
function north(from: { lat: number; lng: number }, meters: number) {
  return { lat: from.lat + meters / 111_195, lng: from.lng };
}

describe('metersBetween', () => {
  it('measures a degree of latitude as about 111 km and a point as 0', () => {
    expect(metersBetween({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111_195, -1);
    expect(metersBetween(HOME, HOME)).toBe(0);
  });

  it('measures east-west distance shrunk by latitude', () => {
    const east = { lat: HOME.lat, lng: HOME.lng + 0.01 };

    expect(metersBetween(HOME, east)).toBeCloseTo(0.01 * 111_195 * Math.cos((HOME.lat * Math.PI) / 180), -1);
  });
});

describe('nearPrivatePoint', () => {
  it(`draws the line at ${PRIVATE_PLACE_RADIUS_METERS} m`, () => {
    expect(nearPrivatePoint(north(HOME, 50), [HOME])).toBe(true);
    expect(nearPrivatePoint(north(HOME, 199), [HOME])).toBe(true);
    expect(nearPrivatePoint(north(HOME, 201), [HOME])).toBe(false);
    expect(nearPrivatePoint(north(HOME, 500), [HOME])).toBe(false);
  });

  it('is near when any one of the points is near and never near nothing', () => {
    const work = { lat: 38.7369, lng: -9.1427 };

    expect(nearPrivatePoint(north(work, 30), [HOME, work])).toBe(true);
    expect(nearPrivatePoint(HOME, [])).toBe(false);
  });
});

describe('PRIVATE_POINTS_SQL', () => {
  it('reads labelled visits, visits sharing their PlaceId and known home and work, for one person', () => {
    expect(PRIVATE_POINTS_SQL).toContain(privateLabelSql('e.metadata'));
    expect(PRIVATE_POINTS_SQL).toContain(
      `${placeIdSql('e.metadata')} IN (SELECT place_id FROM private_visit)`,
    );
    expect(PRIVATE_POINTS_SQL).toContain("r.relationship_type IN ('LIVES_IN', 'WORKS_AT')");
    expect(PRIVATE_POINTS_SQL).toMatch(/e\.user_id = \$1::uuid[\s\S]*e\.user_id = \$1::uuid/);
    expect(PRIVATE_POINTS_SQL).toContain('u.id = $1::uuid');
  });
});

describe('reverseBackfillSql', () => {
  it('refuses estimates, home and work and their shared places in both modes', () => {
    const { always } = reverseBackfillSql('event');

    expect(always).toEqual([
      'event.location_coordinates IS NOT NULL',
      "COALESCE(event.metadata->>'location_source', '') <> 'estimated'",
      `NOT ${privateLabelSql('event.metadata')}`,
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
