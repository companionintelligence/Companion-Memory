import { randomUUID } from 'node:crypto';

import { DataSource } from 'typeorm';

import { databaseAvailability, dataSourceConnection } from '../../../__tests__/support/databaseConnection';
import { FILE_TEXT_COVERAGE_SQL, toFileTextCoverage } from '../fileTextCoverage';

const ENV = { urlEnvVar: 'MEMORY_TEST_DATABASE_URL' };
const availability = databaseAvailability(ENV);
const describeWithDb = availability.available ? describe : describe.skip;
if (!availability.available) {
  console.warn(`[fileTextCoverage.integration] SKIPPED — ${availability.reason}`);
}

describeWithDb(`Owner-scoped file coverage (${availability.target})`, () => {
  it('counts only matching, live passages and index rows without reading any document text', async () => {
    const db = new DataSource({ type: 'postgres', ...dataSourceConnection(ENV) });
    await db.initialize();

    try {
      await db.transaction(async (tx) => {
        // Isolate this query from concurrent suites and omit the text columns entirely.
        await tx.query(`
          CREATE TEMP TABLE files(id uuid primary key, user_id uuid, parse_status text, parse_error text,
            chunker_version text, key uuid, bucket text, deleted_at timestamptz) ON COMMIT DROP;
          CREATE TEMP TABLE file_chunks(id uuid primary key, file_id uuid, user_id uuid) ON COMMIT DROP;
          CREATE TEMP TABLE vectors(id uuid default gen_random_uuid(), user_id uuid,
            entity_id uuid, entity_type text, vector tsvector) ON COMMIT DROP;
          CREATE TEMP TABLE embeddings(id uuid default gen_random_uuid(), user_id uuid,
            entity_id uuid, entity_type text, embedding text) ON COMMIT DROP;
          CREATE TEMP TABLE mobile_search_documents(id uuid default gen_random_uuid(), user_id uuid,
            entity_id uuid, entity_type text) ON COMMIT DROP;
        `);
        const [owner, other, first, second, empty, deleted, one, two, foreign] = Array.from(
          { length: 9 },
          () => randomUUID(),
        );
        await tx.query(
          `INSERT INTO files(id,user_id,parse_status,deleted_at) VALUES
          ($1,$5,'completed',null),($2,$6,'completed',null),($3,$5,'completed',null),($4,$5,'completed',now())`,
          [first, second, empty, deleted, owner, other],
        );
        await tx.query('INSERT INTO file_chunks VALUES ($1,$4,$5), ($2,$4,$5), ($3,$4,$6)', [
          one,
          two,
          foreign,
          first,
          owner,
          other,
        ]);
        await tx.query(
          `INSERT INTO vectors(user_id,entity_id,entity_type,vector) VALUES
          ($1,$3,'file-chunk','a'), ($2,$4,'file-chunk','b'), ($1,$4,'file-chunk',to_tsvector('english','the and of')), ($1,$5,'file-chunk','c')`,
          [owner, other, one, two, foreign],
        );
        await tx.query(
          `INSERT INTO embeddings(user_id,entity_id,entity_type,embedding) VALUES
          ($1,$2,'file-chunk',null), ($1,$3,'file','unrelated')`,
          [owner, one, two],
        );
        await tx.query(
          `INSERT INTO mobile_search_documents(user_id,entity_id,entity_type)
            VALUES ($1,$2,'file-chunk'), ($1,$3,'file-chunk')`,
          [owner, one, two],
        );

        const query = FILE_TEXT_COVERAGE_SQL.replaceAll(/\bci(?:_search)?\./g, 'pg_temp.');
        const rows: Parameters<typeof toFileTextCoverage>[0][] = await tx.query(query, [
          owner,
          [first, empty, second, deleted],
        ]);

        expect(rows.map(toFileTextCoverage)).toEqual(
          expect.arrayContaining([
            {
              fileId: first,
              status: 'completed',
              reason: null,
              chunks: 2,
              textIndexed: 1,
              withoutTerms: 1,
              embedded: 0,
              mobileIndexed: 2,
            },
            {
              fileId: empty,
              status: 'completed',
              reason: 'no_text',
              chunks: 0,
              textIndexed: 0,
              withoutTerms: 0,
              embedded: 0,
              mobileIndexed: 0,
            },
          ]),
        );
        expect(rows).toHaveLength(2);
        expect(await tx.query(query, [other, [first, deleted]])).toEqual([]);
      });
    } finally {
      await db.destroy();
    }
  });
});
