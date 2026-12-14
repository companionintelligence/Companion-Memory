import { getMcpSuggestedCatalog } from '../../catalog/mcpSuggestedCatalog';
import type { McpSecretEntry } from '../../types';
import {
  argPlaceholderNames,
  CatalogArgumentsError,
  catalogArgumentsProblem,
  resolveCatalogArgs,
  unfilledArgPlaceholderMessage,
  unfilledArgPlaceholders,
} from '../mcpArgPlaceholders';

const FS = 'filesystem-mcp';
const FS_ARGS = ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '${ALLOWED_PATH}'];

function variable(key: string, value: string | null, extra: Partial<McpSecretEntry> = {}): McpSecretEntry {
  return { key, value, secret: false, ...extra };
}

const ASK =
  "Fill in Allowed path (ALLOWED_PATH) under Environment variables. The server's arguments use ${ALLOWED_PATH}, so it can't start without it.";

describe('resolveCatalogArgs', () => {
  it('starts Filesystem on the folder given as ALLOWED_PATH', () => {
    expect(resolveCatalogArgs(FS, FS_ARGS, [variable('ALLOWED_PATH', '/srv/files')])).toEqual([
      '-y',
      '@modelcontextprotocol/server-filesystem@2.4.0',
      '/srv/files',
    ]);
  });

  it('fills a placeholder inside a longer argument and each one of several', () => {
    expect(
      resolveCatalogArgs(
        'sqlite-mcp',
        ['--db=${DB_PATH}', '${A}:${B}'],
        [variable('DB_PATH', '/data/x.db'), variable('A', 'one'), variable('B', 'two')],
      ),
    ).toEqual(['--db=/data/x.db', 'one:two']);
  });

  it('gives Postgres its connection string, a secret, as its last argument', () => {
    const postgres = getMcpSuggestedCatalog().normal.find((entry) => entry.slug === 'postgres-mcp')!;

    expect(
      resolveCatalogArgs('postgres-mcp', postgres.args ?? [], [
        variable('DATABASE_URL', 'postgresql://reader:pw@db/app', { secret: true }),
      ]),
    ).toEqual(['-y', '@modelcontextprotocol/server-postgres@0.6.2', 'postgresql://reader:pw@db/app']);
  });

  it('puts a value in as written: not read as a pattern and not searched again', () => {
    expect(
      resolveCatalogArgs('sqlite-mcp', ['${P}', '${Q}'], [variable('P', '/a/$&/$1'), variable('Q', '${P}')]),
    ).toEqual(['/a/$&/$1', '${P}']);
  });

  it.each([
    ['empty', [variable('ALLOWED_PATH', '', { label: 'Allowed path' })]],
    ['blank', [variable('ALLOWED_PATH', '   ', { label: 'Allowed path' })]],
    ['null', [variable('ALLOWED_PATH', null, { label: 'Allowed path' })]],
    ['missing, named as the catalog names it', []],
  ])('refuses to start Filesystem when ALLOWED_PATH is %s', (_what, env) => {
    expect(() => resolveCatalogArgs(FS, FS_ARGS, env)).toThrow(ASK);
    expect(() => resolveCatalogArgs(FS, FS_ARGS, env)).toThrow(CatalogArgumentsError);
  });

  it('refuses a folder Filesystem may not have, whether it came from ALLOWED_PATH or was typed in', () => {
    expect(() => resolveCatalogArgs(FS, FS_ARGS, [variable('ALLOWED_PATH', '/')])).toThrow(
      CatalogArgumentsError,
    );
    expect(() =>
      resolveCatalogArgs(
        FS,
        [...FS_ARGS, '--read-only-dir', '/proc/1'],
        [variable('ALLOWED_PATH', '/srv/files')],
      ),
    ).toThrow('it is inside /proc');
  });

  it('does not take the package name or an option for a folder', () => {
    expect(
      resolveCatalogArgs(FS, [...FS_ARGS, '--read-only'], [variable('ALLOWED_PATH', '/srv/files')]),
    ).toContain('--read-only');
  });
});

describe('catalogArgumentsProblem', () => {
  it('has nothing to say about filled arguments', () => {
    expect(catalogArgumentsProblem(FS, FS_ARGS, [variable('ALLOWED_PATH', '/srv/files')])).toBeNull();
  });

  it('says what to fill in before it looks at the folder', () => {
    expect(catalogArgumentsProblem(FS, [...FS_ARGS, '/'], [])).toBe(ASK);
  });
});

describe('unfilledArgPlaceholders', () => {
  it('counts a variable whose row was removed, with the label from the catalog', () => {
    expect(unfilledArgPlaceholders(FS, FS_ARGS, [])).toEqual([
      { key: 'ALLOWED_PATH', label: 'Allowed path' },
    ]);
  });

  it('lists each name once', () => {
    expect(argPlaceholderNames(['${A}', '${A}/${B}'])).toEqual(['A', 'B']);
  });
});

describe('unfilledArgPlaceholderMessage', () => {
  it('names several variables with their labels', () => {
    expect(
      unfilledArgPlaceholderMessage([
        { key: 'ALLOWED_PATH', label: 'Allowed path' },
        { key: 'DB_PATH', label: 'Database file path' },
        { key: 'EXTRA' },
      ]),
    ).toBe(
      "Fill in Allowed path (ALLOWED_PATH), Database file path (DB_PATH) and EXTRA under Environment variables. The server's arguments use ${ALLOWED_PATH}, ${DB_PATH} and ${EXTRA}, so it can't start without them.",
    );
  });
});

describe('the suggested catalog', () => {
  const { normal, highRisk } = getMcpSuggestedCatalog();

  it.each([...normal, ...highRisk].map((entry) => [entry.slug, entry] as const))(
    '%s declares every variable its arguments use',
    (_slug, entry) => {
      const declared = new Set((entry.env ?? []).map((spec) => spec.key));

      for (const name of argPlaceholderNames(entry.args ?? [])) {
        expect(declared).toContain(name);
      }
    },
  );

  it('asks for the variable names the servers read', () => {
    const byslug = new Map([...normal, ...highRisk].map((entry) => [entry.slug, entry]));

    // server-github@2025.4.8 reads GITHUB_PERSONAL_ACCESS_TOKEN and nothing else.
    expect(byslug.get('github-mcp')?.env?.map((spec) => spec.key)).toEqual(['GITHUB_PERSONAL_ACCESS_TOKEN']);
    // server-postgres@0.6.2 takes its connection string only as its first argument.
    expect(byslug.get('postgres-mcp')?.args?.at(-1)).toBe('${DATABASE_URL}');
  });
});
