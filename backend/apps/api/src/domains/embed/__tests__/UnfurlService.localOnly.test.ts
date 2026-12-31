jest.mock('undici', () => ({ __esModule: true, ...jest.requireActual('undici'), fetch: jest.fn() }));

import { type DataSource } from 'typeorm';
import { fetch as undiciFetch } from 'undici';

import { type UserServiceContext } from '@ci/common/context';
import { type LoggerService } from '@ci/common/logging';
import { type FileService } from '@ci/domains/files';

import { resolveTargetFor } from '../resolveKey';
import { UnfurlFetcher } from '../services/UnfurlFetcher';
import { UnfurlService } from '../services/UnfurlService';

/**
 * `CI_LOCAL_ONLY=true` (Memory Desktop always sets it) means link previews are
 * off. `fetch` is stubbed: each test asserts that nothing would have been sent.
 */

const fetchMock = undiciFetch as unknown as jest.Mock;
const logger = { setContext: jest.fn(), warn: jest.fn() } as unknown as LoggerService;
const ctx = { userId: 'user-1' } as UserServiceContext;
const target = resolveTargetFor({ url: 'https://news.example/article' })!;
const original = process.env.CI_LOCAL_ONLY;

/** The service over a store holding `cached`; `query` records every write. */
function makeService(cached: object[] = []) {
  const query = jest.fn(async (_sql: string, params: unknown[]) => [
    { id: 'row-1', resolveKey: params[1], status: params[3], title: params[4] },
  ]);
  const queryBuilder = {
    where: () => queryBuilder,
    andWhere: () => queryBuilder,
    getMany: async () => cached,
  };
  const dataSource = {
    getRepository: () => ({ createQueryBuilder: () => queryBuilder }),
    query,
  } as unknown as DataSource;
  const service = new UnfurlService(dataSource, new UnfurlFetcher(logger), {} as FileService, logger);

  return { service, query };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    async () =>
      new Response('<html><head><meta property="og:title" content="News"></head></html>', {
        headers: { 'content-type': 'text/html' },
      }),
  );
  process.env.CI_LOCAL_ONLY = 'true';
});

afterEach(() => {
  if (original === undefined) {
    delete process.env.CI_LOCAL_ONLY;
  } else {
    process.env.CI_LOCAL_ONLY = original;
  }
});

describe('link previews in local-only mode', () => {
  it('opens no link and records no verdict, so nothing has to be repaired if the mode is lifted', async () => {
    const { service, query } = makeService();

    const held = await service.resolveMany(ctx, [target]);

    expect(held.get(target.key)).toMatchObject({ kind: 'held' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();

    delete process.env.CI_LOCAL_ONLY;
    const resolved = await service.resolveMany(ctx, [target]);

    expect(resolved.get(target.key)).toMatchObject({ kind: 'row', row: { status: 'ok', title: 'News' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still answers a preview saved earlier, without asking for its missing picture', async () => {
    const saved = {
      id: 'row-1',
      resolveKey: target.key,
      status: 'ok',
      thumbnailUrl: 'https://img.example/a.jpg',
      posterFileId: null,
    };
    const { service } = makeService([saved]);

    const result = await service.resolveMany(ctx, [target]);

    expect(result.get(target.key)).toEqual({ kind: 'row', row: saved, fresh: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
