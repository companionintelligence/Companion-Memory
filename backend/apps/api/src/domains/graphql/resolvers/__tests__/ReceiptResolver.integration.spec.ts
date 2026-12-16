import { randomUUID } from 'node:crypto';

import { DataSource, type QueryRunner } from 'typeorm';

import { SYSTEM_USER } from '@ci/common/context';
import { ReceiptEntity, ReceiptService } from '@ci/domains/memory';

import { createSyntheticTestUser } from '../../../__tests__/support/applianceUser';
import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { acquireSchemaWriteLock, type SchemaLock } from '../../../__tests__/support/schemaLock';
import { ReceiptResolver } from '../ReceiptResolver';

const database = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(database);
const describeWithDb = availability.available ? describe : describe.skip;

if (!availability.available) {
  console.warn(`[graphql/ReceiptResolver.integration] SKIPPED — ${availability.reason}`);
}

jest.setTimeout(60_000);

describeWithDb('Receipts connection totals', () => {
  let source: DataSource;
  let lock: SchemaLock | undefined;
  let runner: QueryRunner;
  let service: ReceiptService;
  let resolver: ReceiptResolver;
  const owner = { userId: randomUUID() };
  const other = { userId: randomUUID() };
  const token = randomUUID();
  const merchantName = `Shop_% ${token}`;
  const from = new Date('2026-02-01T12:00:00Z');
  const to = new Date('2026-02-03T12:00:00Z');
  const middle = new Date('2026-02-02T12:00:00Z');

  beforeAll(async () => {
    source = new DataSource({
      type: 'postgres',
      ...dataSourceConnection(database),
      entities: [ReceiptEntity],
    });
    await source.initialize();
    lock = await acquireSchemaWriteLock(source, 'graphql/ReceiptResolver.integration');
    runner = source.createQueryRunner();
    await runner.startTransaction();
    const query = (sql: string, params?: unknown[]) => runner.query(sql, params);
    await createSyntheticTestUser(query, 'ReceiptTotals', owner.userId);
    await createSyntheticTestUser(query, 'ReceiptTotalsForeign', other.userId);

    const receipts = runner.manager.getRepository(ReceiptEntity);
    const row = (purchasedAt: Date | null, userId = owner.userId) => ({
      id: randomUUID(),
      userId,
      ownerUserId: userId,
      merchantName,
      purchasedAt,
      extractionState: 'manual' as const,
    });

    await receipts.insert([
      row(from),
      row(to),
      { ...row(middle), extractionState: 'pending' },
      { ...row(middle), merchantName: `ShopXX ${token}` },
      row(new Date(from.getTime() - 1)),
      row(new Date(to.getTime() + 1)),
      ...Array.from({ length: 23 }, () => ({ ...row(middle), merchantName: 'Other' })),
      row(null),
      row(null),
      row(null),
      row(middle, other.userId),
    ]);

    service = new ReceiptService(
      receipts,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
      { setContext: jest.fn() } as never,
    );
    resolver = new ReceiptResolver(service, undefined as never, undefined as never);
  });

  afterAll(async () => {
    if (runner?.isTransactionActive) {
      await runner.rollbackTransaction();
    }

    await runner?.release();
    await lock?.release();
    if (source?.isInitialized) {
      await source.destroy();
    }
  });

  it('keeps an owner total across the 30-row page, undated tail and empty last page', async () => {
    const page = await resolver.receipts(owner, 30);
    expect(page.edges).toHaveLength(30);
    expect(page.totalCount).toBe(32);
    expect(page.pageInfo.hasNextPage).toBe(true);
    expect(page.edges.at(-1)?.node.purchasedAt).toBeNull();

    const tail = await resolver.receipts(owner, 30, page.pageInfo.endCursor!);
    expect(tail.edges).toHaveLength(2);
    expect(tail.totalCount).toBe(32);
    expect(tail.pageInfo).toMatchObject({ hasNextPage: false, hasPreviousPage: true });
    expect(new Set([...page.edges, ...tail.edges].map((edge) => edge.node.id)).size).toBe(32);

    const empty = await resolver.receipts(owner, 30, tail.pageInfo.endCursor!);
    expect(empty.edges).toHaveLength(0);
    expect(empty.totalCount).toBe(32);
    expect((await resolver.receipts(other, 30)).totalCount).toBe(1);
  });

  it('matches the same literal merchant, state and inclusive dates before and after a dated cursor', async () => {
    const read = (after?: string) =>
      resolver.receipts(owner, 1, after, `  SHOP_% ${token}  `, 'manual', from, to);

    const page = await read();
    expect(page.totalCount).toBe(2);
    expect(page.edges[0].node.purchasedAt).toEqual(to);
    expect(page.pageInfo.hasNextPage).toBe(true);
    const tail = await read(page.pageInfo.endCursor!);
    expect(tail.totalCount).toBe(2);
    expect(tail.edges[0].node.purchasedAt).toEqual(from);
    expect(tail.pageInfo.hasNextPage).toBe(false);

    const criteria = {
      merchantName,
      extractionState: 'manual' as const,
      purchasedFrom: from,
      purchasedTo: to,
    };
    expect(await service.countMatching({ userId: SYSTEM_USER }, criteria)).toBe(3);
    expect((await resolver.receipts(owner, 1, undefined, 'Absent')).totalCount).toBe(0);
  });
});
