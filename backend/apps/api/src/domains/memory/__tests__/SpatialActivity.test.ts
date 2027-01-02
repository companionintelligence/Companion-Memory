import {
  activityAction,
  activityOrigin,
  activityVisit,
  nextDueAt,
  selectedObservation,
} from '../spatialActivity';

const source = { visitId: 'a'.repeat(32), objectId: 'b'.repeat(32), revision: 2 };
const { objectId, ...metadata } = source;
const item = {
  objectId,
  label: 'Book',
  confirmed: true,
  accuracyM: null,
  positionM: null,
  earth: null,
  evidenceId: null,
};
const visit = {
  ...metadata,
  placeId: 'c'.repeat(32),
  roomId: 'd'.repeat(32),
  roomName: 'Study',
  placeName: 'Home',
  observedAt: '2026-12-01T12:00:00.000Z',
  aligned: false,
  frameId: null,
  objects: [item],
};

describe('private activity projections', () => {
  it('allows only configured exact HTTPS or loopback origins', () => {
    expect(activityOrigin('https://avatar.example/')).toBe('https://avatar.example');
    expect(activityOrigin('http://127.0.0.1:4123')).toBe('http://127.0.0.1:4123');
    for (const url of [
      'http://avatar.example',
      'https://user@avatar.example',
      'https://avatar.example/demo',
      'https://avatar.example?id=1',
      'https://avatar.example#x',
      'https://avatar.example/../',
      'not a URL',
      undefined,
    ]) {
      expect(activityOrigin(url)).toBeUndefined();
    }
  });
  it('distinguishes unknown provenance from a verified personal or simulated source', () => {
    for (const simulated of [false, true, null]) {
      expect(activityVisit.parse({ ...visit, simulated })).toMatchObject({ simulated });
    }

    expect(activityVisit.safeParse(visit).success).toBe(false);
    for (const patch of [
      { confirmed: false },
      { earth: { lat: 40, lng: 30, accuracyM: 1, approximate: true } },
      { evidenceId: 'e'.repeat(32) },
      { positionM: [1, 2, 3] },
      { rawUrl: 'https://private.example' },
    ]) {
      expect(
        activityVisit.safeParse({ ...visit, simulated: false, objects: [{ ...item, ...patch }] }).success,
      ).toBe(false);
    }
  });
  it('excludes other observations and raw source information and preserves time basis', () => {
    const raw = {
      ...visit,
      roomName: 'Study · upload times',
      objects: [
        { ...item, evidenceId: '1'.repeat(32), earth: { lat: 20, lng: 5, approximate: true, accuracyM: 12 } },
        { ...item, objectId: 'f'.repeat(32), label: 'Kid' },
      ],
    };
    expect(selectedObservation(source, raw, null)).toEqual({
      label: 'Book',
      roomName: raw.roomName,
      observedAt: visit.observedAt,
      revision: 2,
      basis: 'upload',
      positionM: null,
      accuracyM: null,
      aligned: false,
      simulated: null,
    });
    expect(selectedObservation({ ...source, revision: 3 }, raw, null)).toBeNull();
    expect(
      selectedObservation(source, { ...visit, objects: [{ ...item, confirmed: false }] }, false),
    ).toBeNull();
  });
  it('rejects any undeclared fields on actions and skips an overdue recurrence backlog', () => {
    expect(activityAction.safeParse({ action: 'packed', version: 1, recipientId: 'injected' }).success).toBe(
      false,
    );
    expect(activityAction.safeParse({ action: 'snooze', version: 2 }).success).toBe(false);
    expect(nextDueAt(new Date('2026-12-01T12:00:00Z'), 7, Date.parse('2026-12-29T12:00:01Z'))).toBe(
      '2027-01-05T12:00:00.000Z',
    );
  });
});
