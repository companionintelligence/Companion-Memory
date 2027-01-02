import { HttpException, NotFoundException } from '@nestjs/common';

import { reviewSelection, SpatialReviews } from '../spatialReview';
import { compareSpatialVisits, type SpatialVisit } from '../spatialVisit';

const owner = { userId: 'owner' };
const before: SpatialVisit = {
  visitId: '1'.repeat(32),
  placeId: '3'.repeat(32),
  roomId: '4'.repeat(32),
  placeName: 'Example',
  roomName: 'Test',
  revision: 1,
  observedAt: '2026-01-01T00:00:00.000Z',
  frameId: '5'.repeat(32),
  aligned: true,
  objects: [],
};
const after = { ...before, visitId: '2'.repeat(32), observedAt: '2026-01-02T00:00:00.000Z' };
const selection = {
  before: before.visitId,
  after: after.visitId,
  beforeRevision: before.revision,
  afterRevision: after.revision,
  viewer: 'atlas',
} as const;
const pair = compareSpatialVisits(before, after);
const setup = async () => {
  const compare = jest.fn().mockResolvedValue(pair);
  const reviews = new SpatialReviews({ designScopes: jest.fn(), compare });
  const { grant } = await reviews.open(owner, selection);

  return { reviews, handle: { grant, viewer: selection.viewer }, compare };
};

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

it('does not slide expiry on renewal or reissue across process restarts', async () => {
  const { handle, reviews, compare } = await setup();
  await expect(new SpatialReviews({ designScopes: jest.fn(), compare }).check(owner, handle)).rejects.toThrow(
    NotFoundException,
  );
  jest.advanceTimersByTime(599999);
  await expect(reviews.check(owner, handle)).resolves.toEqual({ valid: true });
  jest.advanceTimersByTime(1);
  await expect(reviews.check(owner, handle)).rejects.toThrow(NotFoundException);
  expect(compare).toHaveBeenCalledTimes(2);
});

it.each(['close', 'expiry'])(
  'prevents an in-flight check from restoring a review after %s',
  async (cause) => {
    const { handle, reviews, compare } = await setup();
    let finishRead!: (value: typeof pair) => void;
    const pending = new Promise<typeof pair>((resolve) => {
      finishRead = resolve;
    });
    compare.mockReturnValueOnce(pending);
    const check = reviews.check(owner, handle);
    if (cause === 'close') {
      reviews.close(owner, handle);
    } else {
      jest.advanceTimersByTime(600000);
    }

    finishRead(pair);
    await expect(check).rejects.toThrow(NotFoundException);
  },
);

it.each([
  { frameId: '6'.repeat(32) },
  { roomName: 'A new name' },
  { visitId: '7'.repeat(32) },
  { aligned: false },
])('invalidates a review even on unexpected same-revision drift %#', async (change) => {
  const { handle, reviews, compare } = await setup();
  compare.mockResolvedValueOnce({ ...pair, before: { ...before, ...change } });
  await expect(reviews.check(owner, handle)).rejects.toThrow(NotFoundException);
  await expect(reviews.check(owner, handle)).rejects.toThrow(NotFoundException);
  expect(compare).toHaveBeenCalledTimes(2);
});

it.each(['close', 'expiry'])('revokes an in-flight dialogue operation on %s', async (cause) => {
  const reviews = new SpatialReviews({ designScopes: jest.fn(), compare: jest.fn().mockResolvedValue(pair) });
  const consent = { ...selection, viewer: 'oscar', dialogue: true } as const;
  const { grant } = await reviews.open(owner, consent);
  const access = reviews.dialogueAccess(owner, { ...consent, grant });
  access(pair);
  expect(() => access({ ...pair, before: { ...before, roomName: 'Changed' } })).toThrow(NotFoundException);
  if (cause === 'close') {
    reviews.close(owner, { grant, viewer: 'oscar' });
  } else {
    jest.advanceTimersByTime(600000);
  }

  expect(() => access()).toThrow(NotFoundException);
  expect(() => access(pair)).toThrow(NotFoundException);
});

it('bounds simultaneous reviews per owner without evicting another account', async () => {
  const { reviews, handle } = await setup();
  for (let i = 1; i < 24; i++) {
    await reviews.open(owner, selection);
  }

  await expect(reviews.open(owner, selection)).rejects.toThrow(HttpException);
  await expect(reviews.open({ userId: 'other' }, selection)).resolves.toHaveProperty('grant');
  await expect(reviews.check(owner, handle)).resolves.toEqual({ valid: true });
  reviews.close(owner, handle);
  await expect(reviews.open(owner, selection)).resolves.toHaveProperty('grant');
});

it('requires an explicit Compass preview and expires it on layout or plan replacement', async () => {
  const preview = { record: 'b', version: 2 };
  const viewer = 'compass' as const;
  const requested = { ...selection, viewer, preview: 'b' as const };
  expect(reviewSelection.safeParse(requested).success).toBe(true);
  for (const bad of [
    { viewer: 'atlas' },
    { viewer: 'oscar' },
    { dialogue: true },
    { design: true },
    { preview: 'c' },
  ]) {
    expect(reviewSelection.safeParse({ ...requested, ...bad }).success).toBe(false);
  }

  for (const changed of [
    { scope: 'One', preview: { ...preview, version: 3 } },
    { scope: 'Two', preview },
  ]) {
    const previewDesign = jest
      .fn()
      .mockResolvedValueOnce({ scope: 'One', preview })
      .mockResolvedValueOnce(changed);
    const reviews = new SpatialReviews({
      designScopes: jest.fn(),
      compare: jest.fn().mockResolvedValue(pair),
      previewDesign,
    });
    expect(await reviews.open(owner, { ...selection, viewer })).not.toHaveProperty('preview');
    expect(previewDesign).not.toHaveBeenCalled();
    const opened = await reviews.open(owner, requested);
    expect(opened.preview).toEqual(preview);
    expect(opened).not.toHaveProperty('scope');
    const handle = { grant: opened.grant, viewer };
    await expect(reviews.check({ userId: 'other' }, handle)).rejects.toThrow(NotFoundException);
    expect(() =>
      reviews.dialogueAccess(owner, { ...selection, grant: opened.grant, record: 'b' }, 'design'),
    ).toThrow(NotFoundException);
    await expect(reviews.check(owner, handle)).rejects.toThrow(NotFoundException);
    await expect(reviews.check(owner, handle)).rejects.toThrow(NotFoundException);
    expect(previewDesign).toHaveBeenCalledTimes(2);
  }
});
