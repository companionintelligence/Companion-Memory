import { BadRequestException } from '@nestjs/common';

import { visitTiming, compareSpatialVisits, type SpatialVisit, spatialVisitSchema } from '../spatialVisit';

const observation: SpatialVisit['objects'][number] = {
  objectId: 'a'.repeat(32),
  label: 'Lamp',
  confirmed: true,
  positionM: [0, 0, 0],
  accuracyM: 0.1,
  earth: { lat: 1, lng: 2, accuracyM: 3, approximate: false },
  evidenceId: 'b'.repeat(32),
};
const before: SpatialVisit = {
  visitId: '1'.repeat(32),
  placeId: '2'.repeat(32),
  roomId: '3'.repeat(32),
  placeName: 'Lab',
  roomName: 'Studio',
  observedAt: '2026-01-01T00:00:00.000Z',
  revision: 1,
  frameId: '4'.repeat(32),
  aligned: true,
  objects: [observation],
};
const after: SpatialVisit = { ...before, visitId: '5'.repeat(32), observedAt: '2026-01-03T00:00:00.000Z' };

describe('approved visit metadata', () => {
  it('retains explicit unpositioned sightings', () => {
    const record = {
      ...before,
      aligned: false,
      frameId: null,
      objects: [{ ...observation, positionM: null, earth: null, accuracyM: null, evidenceId: null }],
    };
    expect(spatialVisitSchema.parse(record)).toEqual(record);
  });
  it.each([
    { revision: 0 },
    { revision: 1.1 },
    { revision: 2147483648 },
    { roomId: 'wrong' },
    { observedAt: 'yesterday' },
    { observedAt: '2026-02-30T00:00:00Z' },
    { observedAt: '2026-02-01T00:00:00' },
    { frameId: null },
    { userId: 'some account' },
    { placeName: ' ' },
    { roomName: 'new\nline' },
    { objects: [observation, observation] },
    {
      objects: Array.from({ length: 201 }, (_, i) => ({
        ...observation,
        objectId: String(i).padStart(32, '0'),
      })),
    },
  ])('rejects invalid visit #%#', (patch) => {
    expect(spatialVisitSchema.safeParse({ ...before, ...patch }).success).toBe(false);
  });
  it.each([
    { labels: ['invented'] },
    { photo: 'raw bytes' },
    { evidenceId: 'https://example.test/' },
    { positionM: [0, 0] },
    { positionM: [0, Infinity, 1] },
    { accuracyM: -1 },
    { confirmed: 1 },
    { earth: { ...observation.earth, lat: -200 } },
    { earth: { ...observation.earth, accuracyM: null } },
    { earth: { ...observation.earth, apiKey: 'hidden' } },
  ])('rejects invalid object #%#', (patch) => {
    expect(spatialVisitSchema.safeParse({ ...before, objects: [{ ...observation, ...patch }] }).success).toBe(
      false,
    );
  });
});

describe('evidence-based visit comparison', () => {
  it.each([
    { roomId: 'c'.repeat(32) },
    { placeId: 'c'.repeat(32) },
    { visitId: before.visitId },
    { observedAt: before.observedAt },
    { observedAt: '2025-01-01T00:00:00.000Z' },
  ])('refuses unrelated or unordered visits #%#', (patch) => {
    expect(() => compareSpatialVisits(before, { ...after, ...patch })).toThrow(BadRequestException);
  });
  it.each([
    { frameId: 'c'.repeat(32) },
    { aligned: false },
    { objects: [{ ...observation, accuracyM: null }] },
    { objects: [{ ...observation, confirmed: false }] },
    { objects: [{ ...observation, positionM: null }] },
  ])('withholds a distance for unsupported measurements #%#', (patch) => {
    expect(compareSpatialVisits(before, { ...after, ...patch }).changes[0]).toMatchObject({
      status: 'unverified',
      distanceM: null,
    });
  });
  it('does not identify two equally named objects as one or claim removal', () => {
    expect(
      compareSpatialVisits(before, { ...after, objects: [{ ...observation, objectId: 'c'.repeat(32) }] })
        .changes,
    ).toEqual([
      { objectId: observation.objectId, label: 'Lamp', status: 'only_before', distanceM: null },
      { objectId: 'c'.repeat(32), label: 'Lamp', status: 'only_after', distanceM: null },
    ]);
  });
  it.each([
    [0.149, 0.01, 'within_error'],
    [0.15, 0.01, 'moved'],
    [0.2, 0.1, 'within_error'],
    [0.201, 0.1, 'moved'],
  ] as const)(
    'compares a %sm separation with %sm uncertainty in the later visit',
    (delta, accuracyM, status) => {
      const right: SpatialVisit = {
        ...after,
        objects: [{ ...observation, accuracyM, positionM: [0, delta, 0] }],
      };
      expect(compareSpatialVisits(before, right).changes[0]).toMatchObject({ status, distanceM: delta });
    },
  );
});

it('keeps source time distinct from receipt by Memory, even after late offline uploads', () => {
  const received = new Date('2026-04-05T00:00:00Z');
  expect(visitTiming(before, received)).toEqual({
    basis: 'capture',
    capturedAt: before.observedAt,
    uploadedAt: null,
    receivedAt: received.toISOString(),
  });
  expect(visitTiming({ ...before, roomName: 'Studio · upload times' }, received)).toEqual({
    basis: 'upload',
    capturedAt: null,
    uploadedAt: before.observedAt,
    receivedAt: received.toISOString(),
  });
});
