import type { CreatePositionDto } from '../../types';
import { matchFixes, type StoredFix } from '../positionIdentity';

const AT = '2026-01-01T00:00:00.000Z';

const fix = (x: number, over: Partial<CreatePositionDto> = {}): CreatePositionDto => ({
  time: AT,
  source: 'gps',
  location: { x, y: 50 },
  ...over,
});
const from = (id: string) => ({ source_type: 't', source_system: 's', source_id: id });

const stored = (id: string, x: number, over: Partial<StoredFix> = {}): StoredFix => ({
  id,
  time: new Date(AT),
  source_type: null,
  source_system: null,
  source_id: null,
  x,
  y: 50,
  reference_entity_id: null,
  relative_coordinates: {},
  ...over,
});

describe('matchFixes', () => {
  it('keeps two places at one instant, whether or not they name a source', () => {
    const bare = [fix(1), fix(2)];
    const named = [fix(1, from('a')), fix(2, from('b'))];

    expect(matchFixes(bare, []).fresh).toEqual(bare);
    expect(matchFixes(named, []).fresh).toEqual(named);
    expect(matchFixes([fix(2)], [stored('one', 1)])).toEqual({ fresh: [fix(2)], matchedIds: [] });
  });

  it('keeps two records of one source at the same place, such as two shops in a building', () => {
    expect(matchFixes([fix(1, from('a')), fix(1, from('b'))], []).fresh).toHaveLength(2);
  });

  it('finds a record by its source even after its place was corrected', () => {
    expect(matchFixes([fix(9, from('a'))], [stored('one', 1, from('a'))])).toEqual({
      fresh: [],
      matchedIds: ['one'],
    });
  });

  it('matches on the place when either side has no source', () => {
    expect(matchFixes([fix(1, from('a'))], [stored('one', 1)]).matchedIds).toEqual(['one']);
    expect(matchFixes([fix(1)], [stored('one', 1, from('a'))]).matchedIds).toEqual(['one']);
    expect(matchFixes([fix(1), fix(1, from('a')), fix(1)], []).fresh).toEqual([fix(1, from('a'))]);
  });

  it('keeps the last of a repeat within the batch', () => {
    expect(matchFixes([fix(1, { name: 'old' }), fix(1, { name: 'new' })], []).fresh).toEqual([
      fix(1, { name: 'new' }),
    ]);
  });

  it('tells fixes placed relative to an entity apart by the entity and the offset', () => {
    const near = (entity: string, x: number) =>
      fix(0, { location: undefined, reference_entity_id: entity, relative_coordinates: { x, y: 0 } });
    const there = stored('one', 0, {
      x: null,
      y: null,
      reference_entity_id: 'e1',
      relative_coordinates: { y: 0, x: 1 },
    });

    expect(matchFixes([near('e1', 1), near('e1', 2), near('e2', 1)], [there])).toEqual({
      fresh: [near('e1', 2), near('e2', 1)],
      matchedIds: ['one'],
    });
  });
});
