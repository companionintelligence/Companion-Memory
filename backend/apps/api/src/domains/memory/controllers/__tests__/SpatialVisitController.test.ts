import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';

import type { SpatialVisitService } from '../../services/SpatialVisitService';
import { SpatialVisitController } from '../SpatialVisitController';

const context = { userId: '12345678-2332-4b30-8189-dc47fa3a023c' };
const input = {
  before: '1'.repeat(32),
  after: '2'.repeat(32),
  beforeRevision: 1,
  afterRevision: 1,
  question: 'What moved?',
};
const marked = 'Studio · upload times';
const plain = 'Studio';

function setup(first: string, second: string) {
  const pair = {
    before: { roomName: first, placeName: marked, revision: 1 },
    after: { roomName: second, placeName: marked, revision: 1 },
    changes: [{ objectId: '3'.repeat(32), label: 'Box', status: 'moved', distanceM: 2 }],
  };
  const compare = jest.fn().mockResolvedValue(pair);
  const chat = jest.fn().mockResolvedValue({
    message: { content: JSON.stringify({ text: 'The box moved.', citations: [1] }) },
  });
  const get = jest.fn(() => ({ getView: () => ({ endpoint: 'http://localhost:1234' }), chat }));
  const api = new SpatialVisitController(
    { compare } as unknown as SpatialVisitService,
    { get } as unknown as ModuleRef,
  );

  return { api, compare, get, chat };
}

it.each([
  [marked, plain],
  [plain, marked],
  [marked, marked],
])(
  'refuses a question before resolving a model when either stored room marks upload times %#',
  async (first, second) => {
    const { api, compare, get, chat } = setup(first, second);
    await expect(api.ask(context, { ...input, afterRevision: 2 })).rejects.toThrow(NotFoundException);
    await expect(api.ask(context, input)).rejects.toThrow(BadRequestException);
    expect(compare).toHaveBeenCalledTimes(2);
    expect(get).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  },
);

it.each([plain, 'Studio · Upload times', 'Studio · upload time', 'Studio · upload times annex'])(
  'preserves ordinary questions for unmarked rooms even when a place has the suffix %#',
  async (name) => {
    const { api, compare, chat } = setup(plain, name);
    await expect(api.ask(context, input)).resolves.toEqual({
      text: 'The box moved.',
      thingIds: ['3'.repeat(32)],
    });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledTimes(2);
  },
);
