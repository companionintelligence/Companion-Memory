import { randomUUID } from 'node:crypto';

import { DataSource, EntitySchema } from 'typeorm';

import type { ServiceContext } from '@ci/common/context';

import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import type { ItemPosition } from '../../types';
import { ItemService } from '../ItemService';

const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;
if (!availability.available) {
  console.warn(`[ItemService.recent.integration] SKIPPED — ${availability.reason}`);
}

const item = new EntitySchema({
  name: 'recent_items',
  columns: {
    id: { name: 'object_id', type: 'uuid', primary: true },
    userId: { name: 'user_id', type: 'uuid' },
    mergedIntoObjectId: { name: 'merged_into_object_id', type: 'uuid', nullable: true },
    createdAt: { name: 'created_at', type: 'timestamptz' },
    lastSeenAt: { name: 'last_seen_at', type: 'timestamptz', nullable: true },
    category: { type: 'text' },
  },
});

describeWithDb(`Recently seen keyset (${availability.target})`, () => {
  it('reaches the full library across the null boundary with exact microsecond ties', async () => {
    const db = new DataSource({ type: 'postgres', ...dataSourceConnection(ENV), entities: [item] });
    await db.initialize();

    try {
      await db.transaction(async (tx) => {
        const owner = randomUUID();
        const other = randomUUID();
        const context = { userId: owner } as ServiceContext;
        await tx.query(`CREATE TEMP TABLE recent_items(
          object_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id uuid NOT NULL, merged_into_object_id uuid, created_at timestamptz NOT NULL,
          last_seen_at timestamptz, category text) ON COMMIT DROP`);
        await tx.query(
          `INSERT INTO recent_items(user_id,merged_into_object_id,created_at,last_seen_at,category)
          SELECT CASE WHEN i=2008 THEN $2::uuid ELSE $1::uuid END,
            CASE WHEN i=2007 THEN gen_random_uuid() END,
            now() + (i%7)*interval '1 microsecond',
            CASE WHEN i<=213 THEN now() + (i%5)*interval '1 microsecond' END,
            CASE WHEN i%2=0 THEN 'even' ELSE 'odd' END
          FROM generate_series(1,2008) AS i`,
          [owner, other],
        );
        const service = new ItemService(
          tx.getRepository(item) as never,
          { find: jest.fn(async () => []), metadata: { columns: { length: 2 } } } as never,
          { setContext: jest.fn() } as never,
          {} as never,
          {} as never,
        );

        const expected: { object_id: string }[] = await tx.query(
          `SELECT object_id FROM recent_items
          WHERE user_id=$1 AND merged_into_object_id IS NULL
          ORDER BY last_seen_at DESC NULLS LAST,created_at DESC, object_id DESC`,
          [owner],
        );
        const ids: string[] = [];
        let after: ItemPosition | null = null;

        for (let attempt = 0; attempt < 30; attempt++) {
          const page = await service.findPage(
            context,
            {},
            {
              recentlySeen: true,
              limit: 97,
              afterCreatedAt: after?.createdAt,
              afterId: after?.id,
              afterLastSeenAt: after?.lastSeenAt,
            },
          );
          expect(page.matchingCount).toBe(2006);
          ids.push(...page.items.map((row) => row.id));
          after = page.nextCursor;
          if (!after) {
            break;
          }
        }

        expect(ids).toEqual(expected.map((row) => row.object_id));
        expect(
          (await service.findPage(context, { category: 'even' }, { recentlySeen: true, limit: 1 }))
            .matchingCount,
        ).toBe(1003);
      });
    } finally {
      await db.destroy();
    }
  }, 30000);
});
