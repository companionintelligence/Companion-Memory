import { createHash } from 'node:crypto';

import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { ModuleRef } from '@nestjs/core';
import type { DataSource } from 'typeorm';

import { JwtAuthGuard } from '@ci/common/guards';
import { RoomQuestionModel } from '@ci/common/RoomQuestionModel';

import { RoomVisitsController } from '../RoomVisitsController';

const owner = { userId: '12345678-2332-4b30-8189-dc47fa3a023c' };
const pair = {
  earlier: 'fe85f240-cc86-4d00-ae66-bd647d234a42',
  later: '045fbaa3-258d-4b30-bad7-dc7191ac51bb',
};
function capture(which: 'earlier' | 'later') {
  const time = new Date(which === 'earlier' ? '2026-12-01T12:00:00Z' : '2026-12-15T12:00:00Z');
  const scan = 'scan-' + which;
  const session = 'walk-' + which;
  const snapshot = {
    schema: 'companion.room-visit/1',
    worldId: 'world',
    areaId: 'kitchen',
    room: 'Kitchen',
    axes: 'east-up-south',
    frame: 'frame-v1',
    simulated: true,
    revision: which,
    capturedAt: time.toISOString(),
    sessionId: session,
    scanId: scan,
    objects: [{ thingId: 'cup', observationId: 'obs-' + which, label: 'Mug', position: [1, 2, 3] }],
  };

  return {
    eventId: pair[which],
    source: 'companion-scan',
    sourceId: scan + '#visit-' + which,
    pairId: createHash('sha256')
      .update(JSON.stringify(['earlier', 'later']))
      .digest('hex'),
    scan,
    session,
    area: 'kitchen',
    room: 'Kitchen',
    time,
    snapshot,
  };
}

function api(rows: unknown[]) {
  const query = jest.fn().mockResolvedValue(rows);
  const controller = new RoomVisitsController({ query } as unknown as DataSource);

  return { controller, query };
}

it('requires a signed-in owner and does not widen the history or capture grants', async () => {
  expect(Reflect.getMetadata(GUARDS_METADATA, RoomVisitsController)).toEqual([JwtAuthGuard]);
  const { controller, query } = api([]);
  await expect(controller.list({})).rejects.toThrow(UnauthorizedException);
  expect(query).not.toHaveBeenCalled();
  await expect(controller.compare(owner, pair)).rejects.toThrow(NotFoundException);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('event.user_id = $1::uuid'), [
    owner.userId,
    [pair.earlier, pair.later],
  ]);
});

it('lists only current summaries, then returns the two projections in requested order', async () => {
  const earlier = capture('earlier');
  const later = capture('later');
  const { controller } = api([later, earlier]);
  const { visits } = await controller.list(owner);
  expect(visits).toHaveLength(2);
  expect(visits[0]).toEqual({
    eventId: pair.later,
    relatedEventId: pair.earlier,
    hasOrigin: false,
    scanId: later.scan,
    sessionId: later.session,
    worldId: 'world',
    frame: 'frame-v1',
    areaId: 'kitchen',
    room: 'Kitchen',
    capturedAt: later.time.toISOString(),
    simulated: true,
  });
  expect(await controller.compare(owner, pair)).toEqual({
    schema: 'companion.room-replay/1',
    earlier: earlier.snapshot,
    later: later.snapshot,
  });
  await expect(controller.compare(owner, { earlier: pair.later, later: pair.earlier })).rejects.toThrow(
    NotFoundException,
  );
});

it.each([
  { axes: 'east-north-up' },
  { sessionId: 'not-this-walk' },
  { scanId: 'not-this-scan' },
  { areaId: 'wrong-room' },
  { capturedAt: '2026-02-31T12:00:00Z' },
  { signedUrl: 'sensitive' },
  { origin: { lat: 99, lon: 20 } },
  { objects: Array(501).fill({}) },
  { objects: [{ ...capture('later').snapshot.objects[0], position: [Infinity, 1, 2] }] },
  { objects: [...capture('later').snapshot.objects, ...capture('later').snapshot.objects] },
])('omits malformed and inconsistent snapshots %#', async (patch) => {
  const bad = capture('later');
  const { controller } = api([{ ...bad, snapshot: { ...bad.snapshot, ...patch } }, capture('earlier')]);
  expect(await controller.list(owner)).toEqual({ visits: [] });
});

it.each([
  { worldId: 'another' },
  { frame: 'alignment-v2' },
  { origin: { lat: 10, lon: 0 } },
  { simulated: false },
  { objects: capture('earlier').snapshot.objects },
])('rejects inconsistent frames and reused observation identifiers %#', async (patch) => {
  const later = capture('later');
  const { controller } = api([capture('earlier'), { ...later, snapshot: { ...later.snapshot, ...patch } }]);
  await expect(controller.compare(owner, pair)).rejects.toThrow(NotFoundException);
});

it('never pairs autosaves, disconnected scan sources or two empty scans', async () => {
  const a = capture('earlier'),
    b = capture('later');
  const sameWalk = { ...b, session: a.session, snapshot: { ...b.snapshot, sessionId: a.session } };
  for (const rows of [
    [a, sameWalk],
    [a, { ...b, source: 'other' }],
    [a, b].map((row) => ({ ...row, snapshot: { ...row.snapshot, objects: [] } })),
  ]) {
    await expect(api(rows).controller.compare(owner, pair)).rejects.toThrow(NotFoundException);
  }
});

it('refuses a half-delivered pair or a scan from a different approval', async () => {
  const a = capture('earlier'),
    b = capture('later');
  for (const rows of [[a], [{ ...b, pairId: 'other' }, a], [{ ...b, sourceId: 'unapproved' }, a]]) {
    const { controller } = api(rows);
    expect(await controller.list(owner)).toEqual({ visits: [] });
    await expect(controller.compare(owner, pair)).rejects.toThrow(NotFoundException);
  }
});

describe('Questions about one approval', () => {
  const input = {
    ...pair,
    earlierRevision: 'earlier',
    laterRevision: 'later',
    question: 'What changed?',
    thingId: 'cup',
  };
  function setup(endpoint = 'http://ci-hub:5002/v1') {
    const first = capture('earlier'),
      last = capture('later');
    last.snapshot.objects[0]!.position[2] = 3.4;
    const rows = [first, last].map((c) => ({
      ...c,
      snapshot: { ...c.snapshot, origin: { lat: 33.1, lon: -127.12 } },
    }));
    const query = jest.fn().mockResolvedValue(rows);
    const chat = jest.fn().mockResolvedValue({
      message: { content: JSON.stringify({ text: 'The mug moved 40 cm.', citations: [1] }) },
    });
    const modules = {
      get: (token: unknown) => {
        if (token !== RoomQuestionModel) {
          throw new Error('Unexpected service dependency');
        }

        return { getView: () => ({ endpoint }), chat };
      },
    } as unknown as ModuleRef;
    const controller = new RoomVisitsController({ query } as unknown as DataSource, modules);

    return { controller, chat, query, rows };
  }

  it('sends the bounded projection without world references, owner information, GPS or tools', async () => {
    const { controller, chat, query } = setup();
    await expect(controller.ask(owner, input)).resolves.toEqual({
      text: 'The mug moved 40 cm.',
      thingIds: ['cup'],
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(chat).toHaveBeenCalledWith(
      { userId: owner.userId, capability: 'read' },
      expect.anything(),
      expect.objectContaining({ enableTools: false, enableThinking: false }),
    );
    const payload = JSON.parse(chat.mock.calls[0]![1][1].content);
    expect(payload.rows).toEqual([
      {
        row: 1,
        label: 'Mug',
        status: 'moved',
        distanceM: 0.4,
        selected: true,
        earlier: [1, 2, 3],
        later: [1, 2, 3.4],
      },
    ]);
    expect(JSON.stringify(payload)).not.toMatch(/Kitchen|scan-|obs-|33\.1|127\.12|cup/);
  });
  it('refuses missing ownership, changed revisions, foreign focus and deletion during inference', async () => {
    const { controller, chat, query, rows } = setup();
    await expect(controller.ask({}, input)).rejects.toThrow(UnauthorizedException);
    await expect(controller.ask(owner, { ...input, laterRevision: 'new' })).rejects.toThrow(
      NotFoundException,
    );
    await expect(controller.ask(owner, { ...input, thingId: 'external' })).rejects.toThrow(
      BadRequestException,
    );
    expect(chat).not.toHaveBeenCalled();
    query.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    await expect(controller.ask(owner, input)).rejects.toThrow(NotFoundException);
    expect(chat).toHaveBeenCalledTimes(1);
  });
  it('declines remote inference and unknown sources', async () => {
    const remote = setup('https://ai.example.test');
    await expect(remote.controller.ask(owner, input)).rejects.toThrow(ServiceUnavailableException);
    expect(remote.chat).not.toHaveBeenCalled();
    const { controller, chat } = setup();
    chat.mockResolvedValueOnce({ message: { content: JSON.stringify({ text: 'Guess', citations: [7] }) } });
    await expect(controller.ask(owner, input)).rejects.toThrow(ServiceUnavailableException);
  });
});
