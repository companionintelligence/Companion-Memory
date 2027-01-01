import { describe, expect, it, vi } from 'vitest';

import {
  capabilities,
  compatibleViewer,
  incoming,
  project,
  reference,
  single,
  trustedOrigin,
} from './activity';

const object = {
  objectId: 'a'.repeat(32),
  label: 'Book',
  confirmed: true,
  earth: null,
  evidenceId: null,
  positionM: null,
  accuracyM: null,
};
const visit = {
  visitId: 'b'.repeat(32),
  roomId: 'c'.repeat(32),
  placeId: 'd'.repeat(32),
  revision: 2,
  observedAt: '2026-12-03T10:20:30Z',
  simulated: false,
  placeName: 'Home',
  roomName: 'Kitchen',
  aligned: false,
  frameId: null,
  objects: [object],
};
const packet = { schema: 'companion.activity.v1', visit };
describe('owner-only private activity contract', () => {
  it('requires explicit session support and trusted origins', () => {
    const v1 = { version: 1, canRead: true, canWrite: true, accountId: 'owner' };
    expect(capabilities.safeParse(v1).success).toBe(false);
    expect(
      capabilities.parse({ ...v1, canActivities: true, scanOrigin: 'https://scan.test/path' }).scanOrigin,
    ).toBeNull();
    for (const origin of [
      'http://example.org',
      'https://viewer.test?token=abc',
      'https://name@viewer.test',
      'null',
      'file:///',
      'https://viewer.test#abc',
      'http://127.0.0.1:4445/path',
    ]) {
      expect(trustedOrigin(origin)).toBeNull();
    }

    expect(trustedOrigin('https://viewer.test')).toBe('https://viewer.test');
  });
  it('rejects wider shares and unverified coordinates', () => {
    for (const objects of [
      [object, { ...object, objectId: '7'.repeat(32) }],
      [{ ...object, confirmed: false }],
      [{ ...object, earth: { lat: 0, lng: 0, accuracyM: 1, approximate: true } }],
      [{ ...object, positionM: [1, 2, 3] }],
      [{ ...object, evidenceId: 'a'.repeat(32) }],
    ]) {
      expect(single.safeParse({ ...packet, visit: { ...visit, objects } }).success).toBe(false);
    }

    expect(single.safeParse({ ...packet, dialogue: 'no' }).success).toBe(false);
  });
  it('excludes the project, account, IDs, other objects, grants and dialogue from every projection', () => {
    const fact = incoming(single.parse(packet).visit);
    const task = {
      title: 'Return book',
      project: 'Reading',
      id: 'sensitive',
      accountId: 'user',
      sharedWith: ['secret'],
      status: 'open' as const,
      dueAt: null,
      observation: { ...fact, placeName: 'private', dialogue: 'private', other: object },
    };
    expect(project(task)).toEqual({
      type: 'companion.activity.open.v1',
      activity: { title: 'Return book', status: 'open', dueAt: null, observation: fact },
    });
    expect(reference({ ...visit, ...object })).toEqual({
      visitId: visit.visitId,
      revision: 2,
      objectId: object.objectId,
    });
    expect(project({ ...task, status: 'preview' }).activity.status).toBe('preview');
  });
  it('does not grant capture certainty to upload timestamps or invent simulation provenance', () => {
    const v = single.parse({
      ...packet,
      visit: { ...visit, simulated: null, roomName: 'Kitchen · upload times' },
    });
    expect(incoming(v.visit)).toMatchObject({ basis: 'upload', simulated: null });
  });
  it('verifies the expected app without browser credentials or a redirect', async () => {
    const fetch = vi.fn(async () => Response.json({ app: 'ci-compass', version: 1 }));
    vi.stubGlobal('fetch', fetch);
    try {
      const signal = new AbortController().signal;
      expect(await compatibleViewer('https://compass.test', 'Avatar', signal)).toBe(false);
      expect(await compatibleViewer('https://compass.test', 'Compass', signal)).toBe(true);
      expect(fetch).toHaveBeenCalledWith(
        'https://compass.test/companion-activities.json',
        expect.objectContaining({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
