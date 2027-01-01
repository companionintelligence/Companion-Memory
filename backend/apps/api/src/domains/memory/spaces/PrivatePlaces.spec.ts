import { answer } from './SpaceStore';

type Version = Parameters<typeof answer>[0];
type Reviewed = Version['snapshot']['objects'][number];

const rooms = ['Study', 'Hall', 'Kitchen', 'Studio'];
const names = ['Chair', 'Lamp', 'Mug', 'Plant', 'Book', 'Vase', 'Cable', 'Remote', 'Shelf', 'Case'];
const colors = ['Blue', 'Green', 'White', 'Red'];
const alias = (i: number) => colors[i % colors.length] + ' ' + names[Math.floor(i / 4)];
const seen = (i: number, visit: number, room: string) => ({
  scanId: 'capture-' + visit + '-' + i,
  objectId: 'source-' + i,
  source: 'review',
  confidence: 0.8,
  observedLabel: alias(i),
  room,
  capturedAt: '2026-12-' + (20 + visit) + 'T14:00:00Z',
});

function visit(sequence: number): Version['snapshot'] {
  const objects: Reviewed[] = [];
  for (let i = 0; i < 40; i++) {
    if (sequence === 2 && i >= 35) {
      continue;
    }

    const original = seen(i, 1, rooms[i % 4]!);
    const latest = seen(i, 2, rooms[(i + (i < 10 ? 1 : 0)) % 4]!);
    objects.push({
      id: 'review-' + i,
      label: i < 20 ? names[Math.floor(i / 2)]! : 'Reviewed ' + alias(i),
      position: null,
      geo: null,
      // Sources arrive out of order. A review can retain earlier evidence.
      observations: sequence === 1 ? [original] : i % 2 ? [latest, original] : [original, latest],
    });
  }

  return {
    objects,
    name: 'Fixture',
    frame: 'fixture',
    version: 'visit-' + sequence,
    simulated: true,
    sightings: [],
  };
}

const after: Version = {
  id: 'fixture',
  revision: 2,
  published_at: new Date(0),
  snapshot: visit(2),
  previous: visit(1),
  scope: 'spatial',
};

describe('Private places, two synthetic visits across four rooms', () => {
  it('retrieves all 35 observable identities by alias and abstains on the five missing ones', () => {
    const expectedRooms = [
      'Hall',
      'Kitchen',
      'Studio',
      'Study',
      'Hall',
      'Kitchen',
      'Studio',
      'Study',
      'Hall',
      'Kitchen',
    ];
    for (let i = 0; i < 40; i++) {
      const result = answer(after, {
        mode: 'find',
        label: '  ' + alias(i).toUpperCase().replace(' ', '   ') + ' ',
      });
      if (i >= 35) {
        expect(result).toMatchObject({ matched: 0, rows: [] });
        continue;
      }

      expect(result).toMatchObject({
        matched: 1,
        ambiguous: false,
        rows: [
          {
            id: 'review-' + i,
            aliases: [alias(i)],
            lastSeenRoom: { room: expectedRooms[i] ?? rooms[i % 4], scanId: 'capture-2-' + i },
          },
        ],
      });
    }

    const changes = answer(after, { mode: 'changes' });
    expect(changes).toMatchObject({ matched: 5 });
    expect(JSON.stringify(changes.rows)).not.toMatch(/moved|missing|removed/i);
  });

  it('never resolves a lookalike label to the first page or merges two identities', () => {
    for (const label of names) {
      expect(answer(after, { mode: 'find', label, limit: 1 })).toMatchObject({
        ambiguous: true,
        matched: 2,
        nextOffset: 1,
      });
      expect(answer(after, { mode: 'count', label })).toMatchObject({ reviewedObjects: 2 });
    }

    expect(answer(after, { mode: 'find', label: 'chai' })).toMatchObject({ matched: 0 });
    expect(answer(after, { mode: 'find', label: 'chair', id: 'review-1' })).toMatchObject({
      ambiguous: false,
      matched: 1,
    });
  });

  it('withholds rooms from facts readers, and abstains on conflicting or undated evidence', () => {
    const facts = answer({ ...after, scope: 'facts' }, { mode: 'find', label: 'Blue Chair' });
    expect(facts.matched).toBe(1);
    expect(JSON.stringify(facts)).not.toMatch(/room|Study|Hall|positionM|capture-2-1/i);
    const unclear = visit(2);
    const object = unclear.objects[0]!;
    for (const capturedAt of [null, '2026-12-22T14:00:00Z']) {
      object.observations = [seen(0, 2, 'Study'), { ...seen(0, 2, 'Hall'), capturedAt }];
      const result = answer({ ...after, snapshot: unclear }, { mode: 'find', label: 'Blue Chair' });
      expect(result.rows[0]).not.toHaveProperty('lastSeenRoom');
    }
  });
});
