import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

// Never run migrations against an existing database. Optional PostgreSQL coverage
// requires an explicit local socket and permission to create a temporary database.
export async function scratch() {
  const host = process.env.SPACES_TEST_SOCKET;
  if (!host) {
    return new PGlite();
  }

  if (!isAbsolute(host)) {
    throw new Error('Expected an absolute PostgreSQL socket directory');
  }

  const { default: pg } = await import('pg');
  const database = 'test_spaces_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ host, database: 'postgres' });
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + database);
  } catch (e) {
    await admin.end();
    throw e;
  }

  const client = new pg.Client({ host, database });
  const close = async () => {
    try {
      await client.end();
      await admin.query('DROP DATABASE ' + database);
    } finally {
      await admin.end();
    }
  };

  try {
    await client.connect();
  } catch (e) {
    await close();
    throw e;
  }

  const db = {
    close,
    query: (sql, params) => client.query(sql, params),
    exec: (sql) => client.query(sql),
    async transaction(work) {
      await client.query('BEGIN');
      try {
        const result = await work(db);
        await client.query('COMMIT');

        return result;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    },
  };
  console.log('Scratch server', (await client.query('SHOW server_version')).rows[0].server_version);

  return db;
}

export async function restoreCheck(db, migration) {
  const tables = ['scan_spaces', 'scan_space_versions', 'scan_space_grants'];
  async function snapshot() {
    return db.transaction(async (tx) => {
      await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const image = [];
      for (const table of tables) {
        const { rows } = await tx.query(
          'SELECT to_jsonb(t)::text AS record FROM ci.' + table + ' t ORDER BY 1',
        );
        image.push(rows.map((row) => row.record));
      }

      return image;
    });
  }

  const before = await snapshot();
  await db.exec(migration[1]);
  await db.exec(migration[0]);
  await db.transaction(async (tx) => {
    for (const [i, table] of tables.entries()) {
      const type = 'ci.' + table;
      await tx.query(
        'INSERT INTO ' + type + ' SELECT * FROM jsonb_populate_recordset(NULL::' + type + ',$1::jsonb)',
        ['[' + before[i].join(',') + ']'],
      );
    }
  });
  const after = await snapshot();
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error('Restore changed Place data');
  }

  console.log('Restored identical rows', Object.fromEntries(tables.map((t, i) => [t, after[i].length])));
}
