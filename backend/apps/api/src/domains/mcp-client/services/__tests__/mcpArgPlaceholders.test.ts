import { getMcpSuggestedCatalog } from '../../catalog/mcpSuggestedCatalog';
import type { McpSecretEntry } from '../../types';
import {
  argPlaceholderNames,
  resolveArgPlaceholders,
  unfilledArgPlaceholderMessage,
  unfilledArgPlaceholders,
} from '../mcpArgPlaceholders';

const FS_ARGS = ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '${ALLOWED_PATH}'];

function variable(key: string, value: string | null, extra: Partial<McpSecretEntry> = {}): McpSecretEntry {
  return { key, value, secret: false, ...extra };
}

describe('resolveArgPlaceholders', () => {
  it('starts Filesystem on the folder given as ALLOWED_PATH', () => {
    expect(resolveArgPlaceholders(FS_ARGS, [variable('ALLOWED_PATH', '/srv/files')])).toEqual([
      '-y',
      '@modelcontextprotocol/server-filesystem@2.4.0',
      '/srv/files',
    ]);
  });

  it('fills a placeholder inside a longer argument and each one of several', () => {
    expect(
      resolveArgPlaceholders(
        ['--db=${DB_PATH}', '${A}:${B}'],
        [variable('DB_PATH', '/data/x.db'), variable('A', 'one'), variable('B', 'two')],
      ),
    ).toEqual(['--db=/data/x.db', 'one:two']);
  });

  it('takes a secret value too: the process gets the decrypted draft', () => {
    expect(resolveArgPlaceholders(['--token=${TOKEN}'], [variable('TOKEN', 's3cret', { secret: true })])).toEqual(
      ['--token=s3cret'],
    );
  });

  it('passes a name the server has no variable for as written', () => {
    expect(resolveArgPlaceholders(['${NOT_MINE}', '$HOME', '${lower_ok}'], [])).toEqual([
      '${NOT_MINE}',
      '$HOME',
      '${lower_ok}',
    ]);
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['null', null],
  ])('refuses to start when the variable an argument names is %s', (_what, value) => {
    expect(() =>
      resolveArgPlaceholders(FS_ARGS, [variable('ALLOWED_PATH', value, { label: 'Allowed path' })]),
    ).toThrow(
      "Fill in Allowed path (ALLOWED_PATH) under Environment variables. The server's arguments use ${ALLOWED_PATH}, so it can't start without it.",
    );
  });

  it('does not read a value as a pattern', () => {
    expect(resolveArgPlaceholders(['${P}'], [variable('P', '/a/$&/$1')])).toEqual(['/a/$&/$1']);
  });
});

describe('unfilledArgPlaceholders', () => {
  it('counts a missing variable only when asked to (catalog servers)', () => {
    expect(unfilledArgPlaceholders(FS_ARGS, [], { declaredOnly: true })).toEqual([]);
    expect(unfilledArgPlaceholders(FS_ARGS, [], { declaredOnly: false })).toEqual([
      { key: 'ALLOWED_PATH', label: undefined },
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
});
